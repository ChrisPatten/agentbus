# BlueBubbles iMessage adapter (E106)

The `bluebubbles` adapter gives an agent its own iMessage. A [BlueBubbles](https://bluebubbles.app) server runs in a macOS VM signed in to the agent's own Apple ID (Peggy: `peggy.pattenbot@icloud.com`). The server POSTs webhooks to bus-core; bus-core calls the BlueBubbles REST API to send. Known contacts can message the agent directly, and the agent answers on the same thread with `reply`, `send_message`, `send_document`, `react_to_message` (tapbacks), typing indicators and read receipts.

It is an in-process adapter modelled on the [email adapter](EMAIL_ADAPTER.md): no separate process, no polling. It supersedes E4, which assumed a separate adapter process and an outbound polling loop that no longer exist.

Code: `src/adapters/bluebubbles.ts` (adapter), `bluebubbles-client.ts` (REST client), `bluebubbles-util.ts` (pure helpers), `bluebubbles-register.ts` (webhook registration), `src/http/bluebubbles-webhook.ts` (route), `scripts/bluebubbles_register_webhook.ts` (CLI). Migration 49 adds `bluebubbles_messages` and `bluebubbles_chats`.

## API version followed

- **BlueBubbles Server v1.9.x.** Route shapes and validators were read from the server source on GitHub (`BlueBubblesApp/bluebubbles-server`, `packages/server/src/server/api/http/api/v1/`: `httpRoutes.ts`, `routers/messageRouter.ts`, `routers/chatRouter.ts`, `routers/webhookRouter.ts`, `validators/messageValidator.ts`, `validators/webhookValidator.ts`, `services/webhookService/`), master as of 2026-12-10, and checked against the live server (1.9.9, macOS 26.3.0, private API connected) with read-only calls.
- docs.bluebubbles.app ("REST API & Webhooks") is a JavaScript-rendered page that could not be read by the build tooling; the source above was used instead. Where the docs and the server disagree, the server wins.
- Every REST call carries `?password=<server password>` (the server also accepts the legacy `guid` parameter). Responses are `{status, message, data?, error?: {message}}`.

### Endpoints used

| Use | Call |
|---|---|
| Liveness | `GET /api/v1/ping` |
| Version, private API | `GET /api/v1/server/info` (`server_version`, `os_version`, `private_api`, `helper_connected`, `proxy_service`) |
| Send text | `POST /api/v1/message/text` `{chatGuid, tempGuid, message, method: "private-api"\|"apple-script"}` |
| Send file | `POST /api/v1/message/attachment` multipart `chatGuid, tempGuid, name, method, attachment` |
| Tapback | `POST /api/v1/message/react` `{chatGuid, selectedMessageGuid, reaction, partIndex}`; reactions `love like dislike laugh emphasize question` (a `-` prefix removes) |
| Find a message's chat, check a send | `GET /api/v1/message/:guid?with=chats` |
| Does a chat exist | `GET /api/v1/chat/:guid` (404 "Chat does not exist!") |
| Typing | `POST` / `DELETE /api/v1/chat/:guid/typing` (private API) |
| Mark read | `POST /api/v1/chat/:guid/read` (private API) |
| Inbound attachment | `GET /api/v1/attachment/:guid/download` (raw bytes) |
| Webhooks | `GET /api/v1/webhook`, `POST /api/v1/webhook` `{url, events, blockPrivateAddresses}`, `DELETE /api/v1/webhook/:id` |

Webhook bodies are `{type, data}`. Event names: `new-message`, `updated-message`, `message-send-error` (used); `chat-read-status-changed`, `typing-indicator`, `group-name-change`, `participant-added` and others exist and are ignored.

### What was verified live (read-only, 2026-12-10)

- `GET /ping` answers `{status:200, message:"Ping received!", data:"pong"}`.
- `GET /server/info` has the fields above (server 1.9.9, macOS 26.3.0, `private_api: true`, `helper_connected: true`, `proxy_service: "lan-url"`).
- `GET /webhook` answers `data: []` on the fresh server.
- `POST /message/query` (`with: chats, handle, attachment`) returns message objects with `guid`, `text`, `isFromMe`, `dateCreated` (ms), `error`, `isDelivered`, `associatedMessageGuid`, `associatedMessageType`, `handle.address`, `attachments[]`, `chats[{guid, style, chatIdentifier}]`. The fixtures in `src/adapters/fixtures/bluebubbles/` have this shape, with all personal data replaced.
- **Chat guids on macOS 26 use the prefix `any;`**: a DM is `any;-;<handle>` (chat `style` 45), a group `any;+;<id>` (style 43). `GET /chat/any;-;<handle>` is 200 for an existing DM and `GET /chat/iMessage;-;<handle>` is 404 on the same server. The adapter tells DM from group by `;-;` / `;+;` and style, whatever the prefix.
- Reported by the operator from live sends: `POST /message/text` to `iMessage;-;<handle>` was accepted and landed in the `any;-;` chat.
- Reported by the operator: a send answered 200 "Message sent!" with `data.error` 0, then the message row showed error 22 and `isDelivered: false`, and stayed failed until retried by hand in Messages; the next send delivered. See "A 200 is provisional".

### Still needs a live check

- A real webhook delivery: payload fields of `new-message` / `updated-message` / `message-send-error` from the running server (the fixtures are shaped from the query API and the source, not recorded from a delivery), including the IP the VM's webhook calls come from.
- `scripts/bluebubbles_register_webhook.ts` against the live server, including the "Allow API webhooks to reach local network addresses" setting (see Setup).
- Attachment download (`GET /attachment/:guid/download`) and send (`POST /message/attachment`), tapbacks, typing, mark read: none were called live (they send or change state).
- Whether `message-send-error` carries `tempGuid` or only `guid` for text sends (the adapter correlates by either).
- How `updated-message` reports a delivered message (`isDelivered`, `dateDelivered`).

## Setup

1. **VM.** A macOS VM (UTM, "macOS") on the bus host's shared network: guest `192.168.65.2`, host `192.168.65.1` on `bridge100`. Sign in to Messages with the agent's Apple ID, disable SIP in the guest (the private API needs it), and install BlueBubbles Server 1.9.x with the Private API enabled (`private_api_mode: process-dylib`).
2. **Server settings.** Proxy service `lan-url` (LAN only: no Cloudflare, ngrok, zrok or dynamic DNS, and no Firebase). Set an API password. In the API settings enable "Allow API webhooks to reach local network addresses"; without it the server refuses to register a webhook for `192.168.65.1`.
3. **Secrets in bus-core's environment** (never in config or git):
   ```
   BLUEBUBBLES_PASSWORD=<server API password>
   BLUEBUBBLES_WEBHOOK_TOKEN=<openssl rand -hex 24>
   ```
4. **Config.**
   ```yaml
   adapters:
     bluebubbles:
       enabled: true
       server_url: http://192.168.65.2:1234
       password_env: BLUEBUBBLES_PASSWORD
       webhook_token_env: BLUEBUBBLES_WEBHOOK_TOKEN
       private_api: true
       allowed_source_cidrs: ["192.168.65.0/24", "127.0.0.1/32"]
       agent: peggy                 # channel imessage:peggy

   contacts:
     chris:
       id: chris
       displayName: Chris
       platforms:
         bluebubbles:
           handle: ["+15555550100", "chris@example.com"]   # a string or a list; phone or email

   pipeline:
     routes:
       - match: { channel: imessage:peggy }
         target: { adapterId: cc-pool, recipientId: agent:peggy }
   ```
   `bus.host` must let the VM reach bus-core (`0.0.0.0`; the VM reaches it at `http://192.168.65.1:3000`). Give the target agent a `media` block if inbound attachments should be kept.
5. **Register the webhook** once, after bus-core is running with both secrets:
   ```
   npx tsx scripts/bluebubbles_register_webhook.ts [--config config.yaml] [--bus-url http://192.168.65.1:3000]
   ```
   It lists the server's webhooks, deletes any that point at a bus-core webhook URL (path `/api/v1/bluebubbles/webhook`) other than the configured one, registers `<bus-url>/api/v1/bluebubbles/webhook?token=...` for `new-message`, `updated-message` and `message-send-error`, and prints a one-line result. It is idempotent, leaves webhooks for other receivers alone and never prints the token or password.

## Channel and identity

- Adapter id `bluebubbles`; channel `imessage:<agent>` (`imessage:peggy`), like `email:peggy`. Topic is always `general`: each 1:1 chat is one conversation.
- Group chats are out of scope: logged and dropped.
- A sender is resolved by `contacts.*.platforms.bluebubbles.handle` (string or list). Phone numbers are normalised to E.164 (a bare 10-digit number is taken as +1) and emails lowercased before comparing; the raw handle is kept in `metadata.raw_handle`. The adapter sets `sender: contact:<id>` itself; the contact-resolve stage also understands the channel.
- **Unknown senders are dropped** with an info log line (the handle masked to its last 4 digits) and never wake the agent, with no auto-reply. The Apple ID is reachable by anyone, so this allow-list is the main safety boundary.

## Inbound: `POST /api/v1/bluebubbles/webhook?token=<secret>`

BlueBubbles webhooks cannot carry headers, so the secret is in the query string. In order:

1. Source IP must be in `allowed_source_cidrs` (default `192.168.65.0/24`, `127.0.0.1/32`; IPv4 only) or the answer is 403.
2. `token` is compared in constant time with `$BLUEBUBBLES_WEBHOOK_TOKEN`: 401 on a mismatch or missing token; **503 when the variable is unset**, so an unconfigured bus accepts nothing.
3. 200 `{ok:true}` straight away; the event is processed after responding, so a slow pipeline never makes BlueBubbles retry.

The route is exempt from `bus.auth_token` (`X-Bus-Token`), like the other routes that carry their own authentication. **The token never appears in logs:** the `[http]` request log prints `/api/v1/bluebubbles/webhook?[redacted]`, the route logs only the source IP and a reason, and the REST client's errors name the method and path, never the URL (it carries the server password).

Only `new-message` becomes an envelope. Ignored (200, nothing queued):

| Case | Why |
|---|---|
| `isFromMe: true` | the agent's own sends come back as events |
| a guid already seen | BlueBubbles can redeliver; guids are kept in `bluebubbles_messages` for 14 days |
| `associatedMessageGuid` set | tapbacks and other associations (debug log) |
| a `;+;` chat or style 43 | group chat |
| a handle that is not a contact | info log, masked |
| no text and no attachments | nothing to deliver |
| other event types | `updated-message` and `message-send-error` feed send tracking (below) |

The envelope's metadata has `chat_guid`, `bb_message_guid`, `raw_handle` and `platform_message_id` (the message guid, which `react_to_message` uses). Attachments are downloaded to the media store (`docs/ATTACHMENTS.md`) when the target agent has a `media` block; a failed download adds a line to the body. If the pipeline throws, the guid is released so a redelivery can try again.

## Outbound

The delivery handler sends with `POST /message/text`:

- `chatGuid`: the chat the contact last wrote from (`bluebubbles_chats`); else an existing DM for their first handle found on the server (`any;-;<handle>`, then `iMessage;-;<handle>`); else `any;-;<handle>`. So `send_message(to="contact:chris", channel="imessage:peggy")` with no prior conversation works.
- `tempGuid` is the bus message id, so a retry cannot double-send; a server answer "already queued" counts as sent.
- `method` is `private-api` when `private_api` is true (default), else `apple-script`. A private-API failure that names the Private API falls back once to `apple-script` and is reported as `private_api_fallback_at` in the status.
- **Markdown is flattened** (emphasis, code, headings, links, tables become plain text) with the same flattener as Telegram's plain fallback (`src/outbound/rich.ts`): iMessage shows plain text.
- **`choices`** have no buttons: the adapter appends a numbered list, remembers the prompt (the `choice_prompts` table) and maps a typed "2" or the label text back to `[tapped] <label>` while the prompt is open. A newer prompt supersedes an older one.
- **Retries:** network errors, timeouts and 5xx are retried twice with backoff (0.5 s, 2 s) with the same `tempGuid`, then reported as a retryable failure to the delivery worker, which dead-letters it. 4xx errors are not retried.
- **`send_document`** (MCP tool, now also on `imessage:*`): the file goes through `POST /message/attachment`, the caption follows as text. The path rules are the Telegram ones (`src/outbound/documents.ts`): absolute, real path inside `adapters.bluebubbles.send_paths` (default: each agent's `data/` and scratchpad), no symlink escapes, at most 50 MB. The path is checked in the MCP tool and again in the adapter. `as: "photo"` is ignored.
- **`react_to_message`** maps ❤️ love, 👍 like, 👎 dislike, 😂 laugh, ‼️ emphasize, ❓ question. Any other emoji fails with a clear error naming the supported set. It needs the private API. The chat is found from the stored inbound message, else from the server.
- **Typing** (private API): the indicator starts when the bus tells the adapter the turn began (`startTyping`, only for a chat the contact has already written in) and stops when the reply goes out or after 2 minutes. **Read receipt:** the chat is marked read after the agent's reply is sent. Both are best effort.

### A 200 is provisional

`POST /message/text` can answer 200 "Message sent!" with `error: 0` and the message still fails in Messages (row `error` 22, `isDelivered` false); a failed message stays failed until someone retries it in the Messages app. So the adapter records each send (by `tempGuid` and guid) as provisional and:

- follows `updated-message` and `message-send-error` webhooks for it (matched by guid or `tempGuid`), and re-reads the message row 5 s and 30 s after the send;
- on a failure logs a warning, sets `last_send_failure` and `last_send_error` in the status, and calls the bus's delivery-failure feedback (`recordDeliveryFailure`), the same record an agent sees for any failed send;
- marks a send delivered on `isDelivered` / `dateDelivered`, and as recovered if a failed one is later delivered (retried by hand).

**There is no automatic resend in E106**: Messages keeps the failed row, so a resend risks a duplicate. A guarded resend (once, only for an error code known to be transient) is a follow-up option.

## Health

The adapter pings the server at start and every 60 s and never crashes bus-core: with the server down (or the password unset) it registers, answers `unhealthy` and sends fail with a clear error. `GET /api/v1/health` shows under `adapters.bluebubbles`: `status` (`online`, `degraded` when the private API is not connected, `unhealthy` when unreachable) and `details`: `reachable`, `server_version`, `private_api_connected`, `last_inbound_at`, `last_outbound_at`, `last_checked_at`, `last_error`, `last_send_error`, `last_send_failure`, `private_api_fallback_at`, `failed_sends`, and `sends` (`provisional`, `delivered`, `failed`, `recovered`, `failures_seen`).

## Limits

- Group chats, FaceTime, Find My, edits and unsends (`updated-message` only feeds send tracking) are not supported. No Firebase or Cloudflare relay.
- `allowed_source_cidrs` is IPv4 only.
- A reply goes to the contact's last-used chat, not to the specific chat of the message replied to.
- Replies and typing are per contact, not per thread.
- Choice prompts for a slash-command follow-up use the generic numbered-list path, not this adapter's typed-answer mapping.

## Risks

- **Private API after macOS updates:** plain sends fall back to AppleScript and the status says so.
- **Strangers messaging the Apple ID:** allow-list, drop, log; no auto-reply.
- **Secret in the query string:** redacted in logs; LAN-only plus the CIDR check limit exposure.
- **Server webhook options:** a server that blocks private addresses for API webhooks rejects the registration of the LAN URL; the script surfaces the server's message.
