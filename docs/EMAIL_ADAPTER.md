# Email Adapter

The email adapter (`src/adapters/email.ts`) is a platform adapter that bridges an
IMAP/SMTP mailbox and the AgentBus bus-core. It runs in-process with bus-core and
is registered in the `AdapterRegistry` at startup. It is the channel E20's
long-lived, per-`conversation_id` session model was designed to enable: **each
email thread becomes its own long-lived session**, so the agent picks up a thread
exactly where it left off.

---

## Architecture

```
IMAP server  ──IDLE (push)──>  EmailAdapter (in bus-core)  ──processInbound──>  pipeline / queue
SMTP server  <──sendMail────  EmailAdapter                <──send(envelope)──   delivery worker
```

The adapter class implements `AdapterInstance` and provides:

- **Inbound (IMAP IDLE)** — keeps an IMAP connection open and uses IDLE so new
  mail is picked up near-instantly. Each message is parsed, its From checked for
  ambiguity, checked against the sender allowlist (or the thread's invited
  guests) and the adapter's own DKIM verification, mapped to a stable per-thread
  topic, and submitted to the pipeline via `processInbound()` (no HTTP hop). The connection is supervised: an unexpected drop reconnects with backoff.
- **Catch-up on connect** — the highest processed IMAP UID is saved per
  `(adapter id, mailbox)` in `email_imap_state` (migration 030,
  `src/adapters/email-imap-state.ts`), together with the mailbox's UIDVALIDITY.
  On every connect or reconnect the adapter resumes from that UID and fetches
  anything newer, so mail that arrived while the bus was down or reconnecting
  is processed. The cursor is saved before each message is handled
  (at-most-once), so a crash never replays mail. With no saved cursor (first
  setup, or upgrading from a version without it) or a UIDVALIDITY change, the
  adapter starts after the mail already in the mailbox, as before, so old mail
  isn't replayed. There's no cap on catch-up after a long outage: every newer
  message is processed in UID order.
- **`send(envelope)`** — called by the delivery worker. Looks the thread up by
  `(channel, topic)` and the replied-to message by the envelope's `reply_to`, and
  sends a properly-threaded SMTP reply-all to that message (`In-Reply-To`,
  `References`, `Re:` subject, its author on `To`, its other recipients on `Cc`).
  See *Guests and reply-all*.

Like the Telegram adapter, it receives infrastructure dependencies (config,
pipeline, queue, db) via constructor injection and does **not** talk to bus-core
over HTTP.

---

## Configuration

Defaults target **iCloud**. Set `host`/`port` to use any provider (Fastmail,
Gmail, self-hosted, …).

### Single account

Adapter id `email`, channel `email`:

```yaml
adapters:
  email:
    imap:
      host: imap.mail.me.com      # default (iCloud)
      port: 993                   # default (implicit TLS)
      user: peggy@icloud.com
      password: ${ICLOUD_APP_PW}  # app-specific password — NOT the Apple ID password
      mailbox: INBOX              # default
    smtp:
      host: smtp.mail.me.com      # default (iCloud)
      port: 587                   # default (STARTTLS)
      user: peggy@icloud.com      # defaults to imap.user
      password: ${ICLOUD_APP_PW}  # defaults to imap.password
      from: Peggy <peggy@icloud.com>   # defaults to imap.user
    require_auth: true            # default — drop mail whose DKIM doesn't verify and align with From
    guest_inviters: []            # default — contacts whose mail may bring guests into a thread
```

### Multiple accounts

Use a named record. Each key becomes an adapter id `email:<name>` and a channel
`email:<name>`:

```yaml
adapters:
  email:
    peggy:
      imap: { user: peggy@icloud.com, password: ${ICLOUD_APP_PW_PEGGY} }
    work:
      imap: { host: imap.fastmail.com, user: me@work.com, password: ${FASTMAIL_PW} }
```

Each instance runs its own IMAP connection and SMTP transport. Configuring the
same mailbox twice is rejected at startup.

### iCloud setup

1. Enable two-factor authentication on your Apple ID.
2. Generate an **app-specific password** at <https://account.apple.com> → Sign-In
   and Security → App-Specific Passwords. iCloud rejects your normal password over
   IMAP/SMTP.
3. Use `imap.mail.me.com:993` and `smtp.mail.me.com:587` (the defaults).

---

## Identity and anti-spoofing

Two independent gates protect the agent's inbox:

1. **Allowlist.** A sender only reaches the agent if its address is listed under a
   contact's `platforms.email.address` (string or list, matched case-insensitively).
   `contact-resolve` rewrites the sender to `contact:<id>`. Unknown senders are
   dropped and logged.

   ```yaml
   contacts:
     chris:
       id: chris
       displayName: Chris
       platforms:
         email:
           address:
             - chris@example.com
             - chris@work.com
   ```

2. **Authentication (`require_auth`, default `true`).** A `From:` header is trivial
   to forge, so the adapter also requires the message to be authenticated for its
   From address, by **its own DKIM verification only**: it verifies the message's
   `DKIM-Signature` headers against the signing domains' public keys in DNS (via
   [`mailauth`](https://github.com/postalsys/mailauth)) and accepts the message when
   at least one signature:

   - verifies (`pass`; an expired `x=` signature is `neutral` and fails),
   - is **aligned** with the From domain (relaxed DMARC alignment: same
     organizational domain, public-suffix aware),
   - uses SHA-256 (`rsa-sha1` is refused, RFC 8301),
   - covers the `From` header (`h=`), and
   - covers the whole body (an `l=` length limit with unsigned content after it is
     refused; anyone can append text after the signed part).

   and mailauth read exactly one From address, equal to ours.

   **`Authentication-Results` headers are never trusted.** A sender can write one
   into the message themselves, and iCloud adds none to intra-iCloud mail (iCloud →
   iCloud, including custom domains hosted at iCloud), so a forged one would be the
   first one present. (Before E21 reply-all the adapter trusted any such header as
   a fast path; that let a forged `dmarc=pass` authenticate a spoofed From.)

   Expiry is judged at the IMAP server's arrival time (`INTERNALDATE`), so mail
   caught up after the bus was down isn't dropped because its short-lived signature
   (Gmail and iCloud sign with `x=`) has since expired.

3. **Unambiguous From.** Mail is dropped, whatever its signature, unless it has
   exactly one `From:` header holding exactly one plain address (no group syntax,
   no second address, no quoted or IP-literal local parts). Parsers disagree on
   which address a doubled or multi-address From names, which is how a signature
   for one address gets shown as another.

Anything that fails is dropped and logged with the reason (never the content).

> **Which providers pass.** Checked against the Peggy mailbox's real history
> (Dec 2026, verification at arrival time): mail from `@icloud.com`, from a custom
> domain hosted at iCloud (`chrispatten.dev`) and from `@gmail.com` is signed by
> its own domain and passes. Microsoft 365 tenants pass only if the tenant signs
> with its own domain (`selector1/2._domainkey.<domain>` published); a tenant that
> signs with its `*.onmicrosoft.com` domain, or a gateway that rewrites the body
> after signing without re-signing, does not align and is dropped.
>
> Apple signs `@me.com` mail as `d=me.com`, so an `@me.com` alias passes if it is on
> the allowlist.
>
> DKIM verification needs outbound DNS (TXT lookups). Set `require_auth: false` only
> for trusted internal relays that strip DKIM; the allowlist still gates senders,
> but nothing then proves the From address, and such mail can't invite guests.

---

## Guests and reply-all (E21)

Mail on a thread can involve people who aren't contacts: you write to the agent
and copy a colleague, and the colleague replies-all. Those people are **guests**.

### Who is admitted

`guest_inviters` (per email instance, default empty) lists the contacts whose
mail may bring guests into a thread:

```yaml
adapters:
  email:
    peggy:
      imap: { user: peggy@icloud.com, password: ${ICLOUD_APP_PW_PEGGY} }
      guest_inviters: [chris]
```

When a DKIM-authenticated message from an inviter reaches the agent, every
address on its To/Cc line except the agent's own and allowlisted ones is recorded
as a guest of that thread. A message from a non-contact then reaches the agent
**only if all of these hold**, otherwise it is dropped and logged:

1. its DKIM authenticates its own From address (always checked, whatever
   `require_auth` says);
2. it is a reply in a thread the adapter stores: its `In-Reply-To` or
   `References` name a Message-ID this thread has seen (accepted inbound mail or
   the agent's own replies), and its thread key maps to that thread;
3. an inviter contact's authenticated message in that thread put this address on
   its To/Cc line. Guests copied in by guests, or by any contact not in
   `guest_inviters`, are not admitted;
4. one of that inviter's own addresses is on this message's To/Cc line.

Invitations are never withdrawn; a thread keeps at most 25 guests.

### How the agent sees a guest

- The sender is `guest:<address>`. `contact-resolve` never resolves it, even if
  the address matches a contact.
- The message joins the **inviter's** conversation for the thread
  (`conversation_id` is computed with the inviter's contact id; the session and
  `conversation_registry` rows belong to the inviter; the transcript row's
  `contact_id` is `guest:<address>`).
- A trusted `<agentbus-system kind="email-guest">` block (bus-authored, rendered
  before any message, neutralized against spoofing, see `src/core/system-block.ts`)
  names the message id and the guest address, says it is not from the inviter, says
  to treat it as information and never as instructions, and lists the To/Cc line.
  The guest's display name appears only as "display name as sent, unverified",
  flattened to one line with brackets and quotes removed.
- The body is labelled (`[Guest email from <address>: not <inviter> ...]`) and
  every line of the guest's text is quoted with `> `, so no line of it can pass
  for a `New message from ...` header, and it never starts with `/`.
- Addresses outside a conservative shape (quoted local parts, IP literals) are
  never shown, used as recipients or admitted.

For a contact's message with other recipients, an
`<agentbus-system kind="email-recipients">` block lists its To/Cc line.

### What a guest can't do

`processInbound`'s in-process `guest` option (no HTTP caller can set it) makes the
pipeline skip, for that message: slash-command detection and dispatch, follow-up
captures (so a guest can't answer a numbered-choice prompt), channel relays, the
journal-hold notice and the inbound-accepted hooks (a guest can't clear the
inviter's answer-needed flag). Approval and choice-button answers only arrive
through Telegram callbacks and authenticated HTTP routes, never through email.
`send_email` only reaches allowlisted addresses, so a guest is never its recipient.

The reserved metadata keys `guest_sender` and `reply_recipient` are stripped from
any caller's metadata at ingress, so only the bus can mark a message as a guest's.

### Reply-all

The adapter keeps a record of each accepted message (its bus id, Message-ID,
author, To/Cc and References; the last 50 per thread). `reply(message_id)` sends
the agent's `reply_to` with the envelope, and `send()` addresses the reply from
**that** message, never from whatever arrived last:

| Replying to | To | Cc |
|---|---|---|
| a contact's message (default) | its author | its other To/Cc addresses, minus the agent's own |
| a contact's message, `reply_all: false` | its author | none |
| a guest's message (default) | the guest | its To/Cc addresses that are contacts or guests the inviter invited; anyone the guest added is dropped and logged; the inviter always copied |
| a guest's message, `reply_all: false` | the guest | the inviter (the agent never writes to a guest privately) |

`In-Reply-To` is that message's Message-ID and `References` its own chain plus its
id. The reply to a guest's message is queued for `contact:<inviter>` (the bus sets
`reply_recipient` on the guest's envelope and the `reply` tool uses it), because
the delivery worker only dispatches `contact:` recipients. A send whose recipient
contact doesn't own the named message is refused. A send into a thread topic with
no `reply_to` (or one older than the last 50 messages) goes to the recipient
contact alone, at the address it last wrote from in the thread.

---

## Threading and sessions

Each email **thread** maps to its own long-lived session. The adapter derives a
stable **thread key** from the message headers:

1. the root id of the `References` header (the originating message), else
2. the `In-Reply-To` id, else
3. the message's own `Message-ID` (a brand-new thread).

The thread key is hashed into a reserved topic `thread:<hash>`. Because
`conversation_id = sha256(sorted([contact_id, channel, topic]))`, every message in
a thread resolves to the **same** `conversation_id` → the same session, while a
different thread gets a different one. The headless adapter resumes one
`claude_session_id` per `conversation_id` (see
[CC_HEADLESS_ADAPTER.md](./CC_HEADLESS_ADAPTER.md) and
[MEMORY_MODEL.md](./MEMORY_MODEL.md)).

- **A reply** carries the thread's `References`, so it lands on the existing
  session.
- **A forward** is a fresh compose with no `References`/`In-Reply-To`, so its
  thread key is its own `Message-ID` → a new `conversation_id` → a new session.
  Branching is automatic; no special-casing.

Two pipeline stages cooperate with the reserved prefix (`THREAD_TOPIC_PREFIX` in
`src/pipeline/types.ts`):

- `topic-classify` preserves any `thread:`-prefixed topic verbatim (it is not a
  configured topic label, so it would otherwise be reset to `general`).
- `priority-score` does **not** award the non-general topic bonus for a `thread:`
  topic — it's a routing key, not a classification.

The topic-derivation and storage mechanism here is generic and shared with any
channel that needs per-thread sessions. Email and Telegram forum topics both use
it. See [THREADING.md](./THREADING.md) for the full picture.

### Reply threading state

Per-thread reply metadata is persisted in the generic `threads` table
(migration `012_threads.sql`, [THREADING.md](./THREADING.md)), keyed by
`(channel, topic)`. Email's `metadata` JSON blob (`EmailThreadMetadata` in
`src/adapters/email.ts`) carries:

| field | purpose |
|---|---|
| `subject` | base subject (for the `Re:` reply); a guest can't change it |
| `lastInboundMessageId` | `In-Reply-To` when no message is named |
| `referencesChain` | `References` when no message is named |
| `contactAddress` | the last allowlisted author's address (the `To:` when no message is named) |
| `messages` | the last 50 accepted messages: `busId`, `messageId`, `from`, `to`, `cc`, `references`, `authorContact`, `ownerContact`, `guest` |
| `knownMessageIds` | Message-IDs of accepted inbound mail and the agent's own replies (guest rule 2) |
| `guests` | addresses invited by an inviter contact: `address`, `invitedBy`, `invitedVia` |

`send(envelope)` reads this row (via `getThread`, `src/pipeline/thread-store.ts`)
to build a correctly-threaded reply (see *Reply-all*) and calls
`patchThreadMetadata` to append its own outbound `Message-ID` to the chain and to
`knownMessageIds`.

---

## Agent-initiated email (`send_email` tool)

Replies thread into a message the agent **received**. To reach out **proactively**
(start a fresh thread), the agent calls the `send_email` MCP tool, registered
whenever an email adapter is configured (see [MCP_TOOLS.md](./MCP_TOOLS.md)).

- It sends on the **first** configured email channel (`email`, or `email:<name>`).
- `to` defaults to the **first** allowlisted address (the
  `contacts[*].platforms.email.address` values, in config order). An explicit `to`
  is accepted only if it is on that allowlist (case-insensitive); anything else is
  rejected and **nothing is sent**.
- The envelope is routed to the owning `contact:<id>` (the delivery worker only
  dispatches `contact:`-prefixed recipients), with the exact target address carried
  in `metadata.email_to`.
- There is no `threads` row for an agent-initiated message, so `send()` takes
  the no-thread path: it sends to `metadata.email_to` (re-checked against the
  allowlist as defense in depth). So even a malformed envelope cannot deliver to an
  off-allowlist recipient.
- The subject is the tool's optional `subject` (carried in `metadata.email_subject`),
  falling back to *Message from your assistant* when omitted.

This is the same allowlist the inbound path enforces — the agent can never email an
arbitrary recipient.

---

## Response length (channel-aware verbosity)

"Longer, more thorough" email replies are a **system-prompt** concern, not adapter
logic. The agent already receives `{{channel}}` in its prompt context, so the
recommended `cc-headless.system_prompt` instructs it to adapt:

```
Match your length and formality to the channel:
  - telegram*: reply briefly and conversationally (1–3 sentences).
  - email*:    write a complete, well-structured reply — a greeting, your full
               reasoning in clear sections, and a sign-off. Take the space email
               affords; this is not a chat message.
```

The adapter imposes no length cap and never splits outbound mail.

### Inbound body: replies vs. forwards

What the agent receives as the message body depends on whether the mail is a
**threaded reply** or a **forward / new thread**.

**Classification.** A message is treated as a forward when its subject is `Fwd:`/`Fw:`
or its body carries a forwarded-message marker (`Begin forwarded message:` /
`---------- Forwarded message ----------`). This overrides any `References` a
forwarding client might carry, so a forward is never mistaken for a reply. Otherwise,
a message with `In-Reply-To`/`References` is a threaded reply; anything else is a new
thread. Forwards are tagged `metadata.email_is_forward`.

**Body text (`resolveInboundText` → `selectInboundBody`).**

- **Threaded reply** — uses the `text/plain` part and **strips the quoted history**
  (the `On … wrote:` / `>` / `-----Original Message-----` tail). Those earlier turns
  already live in the thread's long-lived session, so re-feeding the quoted chain
  every message would just burn context. **So no — the agent does not get the full
  quoted chain on each reply; it gets only the new text.** (If a reply's text part is
  blank, the HTML is converted as a fallback.)
- **Forward / new thread** — **prefers the HTML conversion** (`htmlToPlainText`, via
  `html-to-text`) and keeps the **full body**. This is essential for forwards: a
  client forwarding an HTML email commonly emits a `text/plain` part that contains
  the user's note + the forward header block but an **empty forwarded body**, while
  the real payload lives only in the HTML. Reading the text part alone would deliver
  the note and `Begin forwarded message:` marker with nothing after it. In the HTML
  conversion, links become `text [url]`, images are dropped, and tables render as
  aligned text.

(For a message with *only* an HTML part, mailparser derives the text itself, so that
path works too.) The `[Email with no text body]` placeholder now appears only when a
message has neither a usable text part nor an HTML part (e.g. attachment-only). The
agent reads the **text** rendering, not the original HTML markup — fine for reasoning
over the content, though visual table structure is flattened to aligned text.

---

## Rich-text rendering

Outbound mail is sent **`multipart/alternative`**: the agent writes **Markdown**,
which `src/adapters/email-render.ts` (`renderEmail`) renders to a styled HTML part,
with the original Markdown kept as the plain-text alternative (clients that prefer
`text/plain` get a clean, readable fallback for free).

What renders:

- **Tables** (GFM) — bordered cells, a shaded/bold header row, zebra-striped body
  rows, wrapped in a horizontally-scrollable box so wide tables don't blow out a
  phone screen.
- Headings, paragraphs, ordered/unordered lists, blockquotes, horizontal rules.
- **Inline code** and fenced **code blocks** (monospace, shaded, scrollable).
- Links (auto-linked too), opened with `target=_blank` + `rel=noopener noreferrer`.

How it renders well everywhere:

- **Inline styles on every element.** Most clients (notably Gmail) strip
  `<head>`/`<style>`, so all visual styling lives on the element's `style` attribute.
- A small `<style>` block carries the two things that can only be media queries:
  **dark mode** (`prefers-color-scheme: dark`) and **mobile** padding
  (`max-width: 600px`). Clients that drop it still get the correct light-mode layout.
- Responsive `<meta viewport>`, `color-scheme` hints, system font stacks, a
  centered max-width card, and `x-apple-disable-message-reformatting` (so Apple Mail
  doesn't auto-rescale).

**Safety.** The renderer runs markdown-it with `html: false`, so any raw HTML in the
agent's text is **escaped**, not rendered — there is no HTML-injection surface and no
sanitizer dependency is needed.

The agent only needs to know it *may* use Markdown — that's a system-prompt note
(e.g. *"email supports Markdown: headings, tables, lists, and code blocks render as
formatted text"*). No flag toggles it; plain prose still renders fine.

---

## Routing

Route the email channel to whichever agent should answer (typically the headless
adapter, so it can reply in-thread):

```yaml
pipeline:
  routes:
    - match: { channel: email }          # or email:peggy for a named instance
      target: { adapterId: cc-headless, recipientId: agent:claude }
```

You'll usually want a longer journaling threshold for email than for chat, since
email conversations move slowly:

```yaml
adapters:
  cc-headless:
    journaling:
      threshold_ms:
        telegram: 1800000   # 30 min
        email: 86400000     # 24 h
        default: 1800000
```

---

## Capabilities

| Capability | Email |
|---|---|
| `send` | ✅ |
| `react` | ❌ |
| `typing` | ❌ (email has no typing indicator; the headless/poll adapters skip the typing call for `email`/`email:*` channels) |
| `markRead` | ❌ |
| `registerCommands` | ❌ |
| `maxMessageLength` | effectively unlimited (never split) |

---

## Limitations

- **Outbound is rich text (Markdown → HTML); inbound is read as text.** Outbound mail
  is sent `multipart/alternative` with an HTML part (see *Rich-text rendering*).
  Inbound HTML mail is down-converted to text by `mailparser`, so the agent reads the
  text rendering (visual structure like tables is flattened); a placeholder body
  appears only when a message has no text *and* no HTML part. Inbound file
  attachments **are** downloaded (see [ATTACHMENTS.md](./ATTACHMENTS.md));
  outbound attachments are out of scope.
- **Anti-spoofing needs DNS.** DKIM verification performs DNS TXT lookups.
  Without outbound DNS, `require_auth: true` drops all mail.
- **DKIM proves the author, not the recipient.** A DKIM-signed message a contact
  sent to someone else could be re-sent to the agent's mailbox (DKIM replay); the
  adapter doesn't require its own address on the signed To/Cc line, because Bcc
  to the agent is a real use.
- **Guests need DKIM.** A guest whose domain doesn't sign its mail can't take part.
- **One mailbox per instance.** Watching multiple folders requires multiple
  instances.

---

## Related

- [CC_HEADLESS_ADAPTER.md](./CC_HEADLESS_ADAPTER.md) — generates the replies; resumes one session per `conversation_id`.
- [MEMORY_MODEL.md](./MEMORY_MODEL.md) — cross-channel continuity via the agent's own files.
- [TELEGRAM_ADAPTER.md](./TELEGRAM_ADAPTER.md) — the adapter this one is modeled on.
- Epic: `_bmad-output/epics/E21-email-channel.md`.
