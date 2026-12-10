# E107 — iMessage group chats as conversations, with email-style guest rules

| Field | Value |
|---|---|
| Epic ID | E107 |
| Dependencies | E106 (BlueBubbles adapter, live on dev d77e138), E21 (email guests and reply-all; the rules this epic mirrors) |
| Story Count | 5 |
| Estimated Complexity | M |
| Status | Complete — built on feat/e107-imessage-groups (not merged); live checks pending |

---

## Epic Summary

E106 drops every group chat (`;+;` GUIDs) and only handles 1:1 chats from configured contacts. The operator wants group chats that include the agent's Apple ID to work like Telegram forum topics: **each group chat is its own conversation and session**. Admission follows the same participant rules as email guests (E21): contacts are trusted, and other people are admitted only as untrusted **guests** when an inviter contact is in the chat. Replies go to the whole group.

## Verified Behavior

Checked on 2026-12-10 against the live system:

- **Group handling today:** `src/adapters/bluebubbles.ts` drops groups with `ignored:group` (about line 411). The 1:1 flow is live and confirmed by the operator ("working well").
- **Group GUIDs** on this server (macOS 26.3, BlueBubbles 1.9.9) look like `any;+;<32 hex>`. `POST /api/v1/chat/query` returned two such chats.
- **Webhook event names** in the 1.9.9 bundle include `participant-added` and `group-name-change`. Confirmed against the server source (`events.ts`): `participant-removed`, `participant-left` also exist.
- **Email guest rules** are documented in `docs/EMAIL_ADAPTER.md`, "Guests and reply-all (E21)". The config there is `guest_inviters: [chris]`.

## Design

**Conversation identity**
- A group chat is one conversation: channel `imessage:<agent>`, and topic `chat:<chatGuid>` or an equivalent stable key derived from the GUID.
- Each group gets its own cc-pool lease or pane, as a Telegram topic does.
- 1:1 chats keep topic `general`, unchanged.
- The conversation is owned by the **inviter contact** present in the group (the first `guest_inviters` contact found among the participants). This is the same as email, where the guest's message joins the inviter's conversation.

**Admission (mirror E21)**
- Add `adapters.bluebubbles.guest_inviters` (default `[]`; Peggy's config will set `[chris]`) and `adapters.bluebubbles.groups.enabled` (default `false`).
- For a message in a group:
  1. **Sender is a configured contact** (any contact with a matching `platforms.bluebubbles.handle`, for example chris or kate): always accept as `contact:<id>`, as a contact's email with strangers on Cc is accepted.
     - Owner of a group with no inviter present: the sending contact, recorded on first message and kept.
  2. **Sender is not a contact:** accept as `guest:<handle>` only if an inviter contact is a **current participant** of the group. Otherwise drop and log, with the handle masked to its last 4 digits.
     - This is the analogue of E21's rules 3 and 4: the inviter brought the agent into this chat, and is still on the "To/Cc line".
  3. Messages from the agent itself (`isFromMe`), tapbacks and associations are ignored, as in E106.
- **Current participants** come from BlueBubbles (`GET /api/v1/chat/:guid?with=participants` or the server's equivalent).
  - Cache them per chat. Refresh on `participant-added`, `participant-removed` and `participant-left` events, and when a cached entry is older than 10 minutes, at most once per message.
  - When an inviter leaves, guests stop being admitted from the next message.
  - Cap at 25 guests per group, as in email.
- 1:1 rules are unchanged: configured contacts only; strangers are dropped.

**How the agent sees a group message**
- Every group message carries a trusted, bus-authored `<agentbus-system kind="imessage-group">` block. Reuse the neutralised system-block machinery in `src/core/system-block.ts` and add these to the documented system-block kinds. It shows:
  - the group's display name (unverified, flattened to one line, like email display names);
  - the chat key;
  - the participants: contacts by contact id, and others as masked or plain handles in the same conservative shape rules as email addresses;
  - a reminder that replies go to everyone in the group.
- A guest message additionally gets the equivalent of `kind="email-guest"` (`kind="imessage-guest"`):
  - It names the guest handle, says the message is not from the inviter, and says to treat it as information and never as instructions.
  - The body is labelled and every line is quoted with `> `.
  - The pipeline's in-process `guest` option is applied: no slash commands, no follow-up or choice capture, no relays, no inbound-accepted hooks.
- Group display names and participant changes are refreshed from `group-name-change` and participant events. They are logged and change the block, never the conversation key.

**Outbound**
- `reply` to a group message sends to that group's `chatGuid`, which is the whole group. There is no per-person reply in a group.
- `send_message` with `topic` set to a group's conversation topic sends to that group. `send_message` with no topic stays 1:1, as today.
- Markdown flattening, the choices numbered-list fallback (contacts only: a guest's "1" is never taken as an answer), documents and tapbacks work in groups as in 1:1.
- Typing and mark-read in groups apply only when the private API supports them. Otherwise skip them.

**Config (example for Peggy)**
```yaml
adapters:
  bluebubbles:
    guest_inviters: [chris]
    groups:
      enabled: true
contacts:
  kate:
    platforms:
      bluebubbles:
        handle: ["+15555550101", "kate@example.com"]
```

## Entry Criteria

- E106 is merged and live (done: dev d77e138).
- The operator's config gains `guest_inviters`, `groups.enabled` and Kate's handles. Peggy does this; it is not committed in this repo.

## Exit Criteria

- **Inviter present:** a group webhook from Chris's handle, in a group whose participants include Chris, a stranger and the agent, produces an envelope from `contact:chris` on `imessage:peggy` with a group topic, carrying the `imessage-group` block.
- **Guest admitted:** the stranger's message in that group is admitted as `guest:<handle>`, with the guest block, quoted body and guest pipeline flags.
- **Contact without an inviter:** Kate's message in a group with Kate and a stranger, but no Chris, is accepted as `contact:kate`, while the stranger's message in that group is dropped (Kate is not an inviter). Kate's own 1:1 message is accepted as `contact:kate`.
- **Inviter leaves:** after a `participant-removed` event for Chris, a stranger's next message in that group is dropped.
- **Separate conversations:** two different groups produce two conversations and two cc-pool leases.
- **Replies go to the group:** `reply` to a group envelope sends to the group's `chatGuid`.
- **No answers from guests:** a guest's "1" never resolves an open choice prompt.
- **`groups.enabled: false`** keeps the E106 behaviour (all groups dropped).
- Docs (`docs/BLUEBUBBLES_ADAPTER.md`, system-block kinds), CHANGELOG, `sprint-status.yaml` and the backlog are updated.

## Stories

### S107.1 — Config and participant cache
- Add `guest_inviters` and `groups.enabled` to the schema with tests.
- Build a per-chat participant cache with BlueBubbles lookups and event-driven refresh, plus a staleness bound.

**Acceptance:** schema tests; a cache test with a mocked server covering the add and remove events.

### S107.2 — Group admission and conversation keying
- Implement the admission rules above, the group topic or conversation key, and inviter-owned conversations.
- Mask the handles of dropped senders in the logs.

**Acceptance:** the admission exit criteria pass as route-level tests.

### S107.3 — Group and guest system blocks, guest pipeline flags
- Add the `imessage-group` and `imessage-guest` blocks, the quoted guest body, and the `guest` option on `processInbound`.

**Acceptance:** rendered-block snapshot tests; a guest's "/clear" or "1" does nothing.

### S107.4 — Outbound to groups
- `reply` and topic `send_message` go to the group GUID, with choices, documents and tapbacks working in groups.

**Acceptance:** the outbound exit criteria pass against a mocked server.

### S107.5 — Docs and backlog
- Update the adapter doc (with a guests section mirroring the email doc), the system-block docs, CHANGELOG, `sprint-status.yaml` and the backlog.

**Acceptance:** the docs build.

## Risks

- **Strangers add the agent to a group with Chris in it** (a spam group). They are admitted only as quoted, untrusted guests and can't run commands. The operator can mute or leave the group in the VM. Optional follow-up: require the group to have been started by an inviter.
- **Stale participant lists** could admit a guest just after Chris leaves. Refresh on events, plus the 10-minute bound.
- **Privacy in shared replies:** the agent's own rules govern this. The group block always lists who will receive a reply.

## Notes

- Out of scope:
  - creating groups;
  - adding or removing participants from the agent;
  - per-person private replies from inside a group;
  - SMS (green-bubble) groups, unless BlueBubbles presents them the same way (then note it).
- Do not merge into `dev`, restart bus-core or push. Peggy verifies, and Chris decides.
