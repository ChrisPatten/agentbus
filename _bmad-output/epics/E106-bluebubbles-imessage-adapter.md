# E106 — BlueBubbles iMessage Adapter (Peggy's own iMessage)

| Field | Value |
|---|---|
| Epic ID | E106 |
| Dependencies | Inbound pipeline, outbound delivery, contacts config, attachments/media store (docs/ATTACHMENTS.md). Supersedes E4 (never built). |
| Story Count | 6 |
| Estimated Complexity | M |
| Status | Built on `feat/e106-bluebubbles-adapter` (S106.1–S106.6 complete against mocks and read-only live checks; not merged). Live checks of webhook delivery, registration, file send, tapbacks, typing and read receipts remain: see `docs/BLUEBUBBLES_ADAPTER.md` |

---

## Epic Summary

AgentBus has no iMessage channel. The `adapters.bluebubbles` config block (`server_url`, `webhook_port`) validates but nothing reads it (maintenance-backlog P2 "Config fields that nothing reads"), and E4 was written against an architecture that no longer exists (separate adapter process, outbound polling loop).

This epic adds an in-process `bluebubbles` adapter to bus-core, modelled on the email adapter. A BlueBubbles server runs in a dedicated macOS VM signed in to the agent's own Apple ID (Peggy: `peggy.pattenbot@icloud.com`). The server POSTs webhooks to bus-core, and bus-core calls the BlueBubbles REST API to send. Known contacts can then iMessage the agent directly, and the agent replies on the same thread with `reply`, `send_message`, `send_document`, reactions and typing indicators.

## Verified Behavior

Checked live on 2026-12-10 by Peggy:

- **VM:** a UTM VM "macOS" on bobafett, on UTM's shared network. The guest is at `192.168.65.2` and the host is `192.168.65.1` on `bridge100`. It reaches the host over SSH.
- **bus-core is reachable from the guest:** bus-core listens on `*:3000` (`lsof`), so the VM can reach it at `http://192.168.65.1:3000`. `config.yaml` has `host: 0.0.0.0`.
- **BlueBubbles Server 1.9.9** is installed in the VM. Its `config.db` settings:
  - `socket_port` 1234, a server `password` (8 chars), `enable_private_api` 1, and `private_api_mode` `process-dylib`. SIP is disabled in the guest.
  - `proxy_service` `cloudflare`; the valid values in the app bundle are `cloudflare`, `ngrok`, `zrok`, `dynamic-dns` and `lan-url`.
  - One stale webhook row with events `["*"]` pointing at an old Tailscale URL.
  - Peggy is reconfiguring it to LAN only and a new password as part of setup (outside this epic).
- **Webhook event names** present in the 1.9.9 bundle: `new-message`, `updated-message`, `message-send-error`, `chat-read-status-changed`, `typing-indicator`, `group-name-change`, `participant-added`.
- **Contacts:** `contacts.chris.platforms.bluebubbles.handle: "+15555550100"` already exists in config. Kate has no iMessage handle configured yet.

**Not verified** (the server was not running during scoping): exact REST route shapes, the auth parameter and the webhook payload fields. Verify them against the official docs (https://docs.bluebubbles.app — "REST API & Webhooks") and against the live server once Peggy starts it. Where the docs and the server disagree, the server wins. Record what you verified in the adapter doc.

## Design

**Channel and identity**
- Adapter id is `bluebubbles` and the channel is `imessage:<agent>` (Peggy: `imessage:peggy`), following `email:peggy` and `telegram:peggy`.
- Each 1:1 BlueBubbles chat (`chatGuid` such as `iMessage;-;+15555550100`) is one conversation.
- Group chats (`;+;` GUIDs) are out of scope. Log them and drop them.

**Inbound**
1. BlueBubbles POSTs a webhook to a new bus-core route, `POST /api/v1/bluebubbles/webhook?token=<secret>`.
   - BlueBubbles webhooks cannot set headers, so the shared secret travels in the query string.
   - The route compares the token in constant time against `BLUEBUBBLES_WEBHOOK_TOKEN` (env).
   - It optionally restricts source IPs to `adapters.bluebubbles.allowed_source_cidrs` (default `["192.168.65.0/24", "127.0.0.1/32"]`).
   - Never log the token, including through Fastify's request URL logging.
2. Only `new-message` events become envelopes. Ignore:
   - messages with `isFromMe: true` (the agent's own sends come back as events);
   - duplicate message `guid`s (keep a dedupe table or LRU of recent guids; BlueBubbles can redeliver);
   - empty tapback or association messages (`associatedMessageGuid` set). Log these at debug level.
   - Other event types are acknowledged with 200 and ignored. `message-send-error` is the exception: it is logged at warn level and correlated to the outbound message by `tempGuid`.
3. Resolve the sender with `contacts.*.platforms.bluebubbles.handle`, which may be a string or an array of phone numbers and emails.
   - Normalise phone numbers to E.164 and lowercase emails before comparing. Keep the raw handle in metadata.
   - Unknown senders are dropped and logged at info level, with no agent wake. The agent's Apple ID is reachable by anyone, so this allow-list is the main safety boundary.
4. The envelope keeps `chat_guid`, `bb_message_guid` and `raw_handle` in metadata, as the email adapter keeps thread ids. It is posted to the inbound pipeline the same way the other in-process adapters do it.
5. Attachments are downloaded with the BlueBubbles attachment download endpoint into the media store, as Telegram media is (docs/ATTACHMENTS.md).
6. Always answer the webhook with 200 quickly. Do the pipeline post after responding, or make it non-blocking, so that BlueBubbles never retries because of a slow pipeline.

**Outbound**
- The adapter's delivery handler (the same contract as email and telegram) sends text with BlueBubbles' send-text endpoint.
  - `chatGuid` comes from the conversation, or for a first contact it is built from the contact's handle as `iMessage;-;<handle>`.
  - `tempGuid` is the bus message id, so a retry cannot double-send.
  - `method` is `private-api` when `adapters.bluebubbles.private_api` is true (the default), otherwise `apple-script`.
- **Markdown:** iMessage shows plain text. Strip or flatten Markdown with the existing `message-format.ts` helpers, as the email or Siri renderers do. Never send raw pipes, asterisks or backticks as decoration.
- **`choices`:** no buttons on iMessage. Append them as a numbered list, which is the documented fallback for channels without buttons. A reply of "1", "2", or the label text maps back to `[tapped] <label>` when a choice prompt is open in that conversation.
- **`send_document`:** the BlueBubbles attachment send endpoint (multipart), honouring the same `send_paths` checks as Telegram (E81).
- **`react_to_message`:** tapbacks through the private API. Map:
  - ❤️ love, 👍 like, 👎 dislike, 😂 laugh, ‼️ emphasize, ❓ question;
  - any other emoji is a validation error.
- **Typing indicator:** the private API's chat typing start and stop while a turn runs, if the Telegram typing hook makes this cheap; otherwise leave it out and note it.
- **Mark read** after the agent replies, when the private API is on.
- **Failures:** retry with backoff, then dead-letter, the same as other adapters. Surface failures in `get_adapter_status`.

**Health and status**
- On start and every 60 s, call the server info or ping endpoint.
- `get_adapter_status` reports the following, and an unreachable server never crashes bus-core:
  - reachable or not;
  - the server version;
  - whether the private API is connected;
  - the last inbound and last outbound times.

**Config** (replaces the dead block in `src/config/schema.ts`)
```yaml
adapters:
  bluebubbles:
    enabled: true
    server_url: http://192.168.65.2:1234
    password_env: BLUEBUBBLES_PASSWORD           # server API password
    webhook_token_env: BLUEBUBBLES_WEBHOOK_TOKEN # shared secret in the webhook URL
    private_api: true
    allowed_source_cidrs: ["192.168.65.0/24", "127.0.0.1/32"]
    agent: peggy                                  # channel becomes imessage:peggy
```
Drop `webhook_port` and `plugin`, and update `.env.example`. Clear the maintenance-backlog P2 entry for the BlueBubbles block.

**Webhook registration**
- Add a one-shot CLI, `scripts/bluebubbles_register_webhook.ts` or a bus command.
- It lists the server's webhooks, removes any that point at a bus-core webhook URL other than the configured one, and registers `http://192.168.65.1:3000/api/v1/bluebubbles/webhook?token=…` with the events `new-message`, `updated-message` and `message-send-error`.
- It must be idempotent, and it must never print the token.

## Entry Criteria

- BlueBubbles Server running in the VM, signed in to Messages with the agent's Apple ID, and reachable from bobafett at `http://192.168.65.2:1234`. Peggy is doing this setup in parallel. Build and unit-test against mocks; the live check is Peggy's.
- `BLUEBUBBLES_PASSWORD` and `BLUEBUBBLES_WEBHOOK_TOKEN` are set in bus-core's environment by Peggy. Never commit them.

## Exit Criteria

- A webhook POST with the right token from an allowed IP, carrying a `new-message` from `+15555550100`, produces one inbound envelope on `imessage:peggy` from `contact:chris`.
  - The same POST with the wrong token gets a 401 and no envelope.
  - An unknown handle produces no envelope.
  - An `isFromMe` echo produces no envelope.
  - A repeat of the same guid produces no second envelope.
- `reply` to that envelope calls the send-text endpoint with the right `chatGuid` and a `tempGuid` equal to the bus message id. Markdown is flattened.
- `send_message(to="contact:chris", channel="imessage:peggy")` with no prior conversation builds `iMessage;-;+15555550100`.
- `send_document` and `react_to_message` work against a mocked server. An unmapped emoji is rejected.
- `get_adapter_status` shows the BlueBubbles health. With the server down, bus-core starts and the adapter shows as unreachable.
- The token never appears in logs (test this).
- `docs/BLUEBUBBLES_ADAPTER.md` describes the setup (VM, LAN-only proxy setting, password, webhook registration), the verified API shapes, and the limits. CHANGELOG is updated.
- E4 is marked "Superseded by E106".

## Stories

### S106.1 — Config, schema and adapter skeleton

- Replace `BlueBubblesAdapterSchema` with the config above, and update `.env.example`.
- Register an in-process `bluebubbles` adapter (use the email adapter's structure) with a BlueBubbles API client: auth, timeouts and JSON error handling.
- Add the health ping and the `get_adapter_status` fields.

**Acceptance:** bus-core starts with the block enabled and the server unreachable; the adapter status shows unreachable with no crash. Schema tests cover a valid and an invalid config.

### S106.2 — Webhook route and inbound envelopes

- Add the `POST /api/v1/bluebubbles/webhook` route with the token check, CIDR check and log redaction.
- Implement event filtering, dedupe, contact resolution with handle normalisation, and envelope creation on `imessage:<agent>`.
- Download attachments into the media store.

**Acceptance:** the inbound exit criteria above pass as route-level tests with recorded sample payloads, kept as fixtures in the test directory.

### S106.3 — Outbound text, Markdown flattening and choices fallback

- Add the delivery handler: send-text, `tempGuid` from the bus message id, the private-api or apple-script method, retry and dead-letter.
- Flatten Markdown, and add the numbered-list choices fallback with a typed answer mapped back to `[tapped] <label>`.
- Build `chatGuid` for first-contact sends.

**Acceptance:** the outbound exit criteria pass against a mocked server.

### S106.4 — Documents, tapbacks, typing and read receipts

- `send_document` through the attachment endpoint, with the `send_paths` guard.
- `react_to_message` tapback mapping.
- Typing start and stop around turns, if cheap.
- Mark read after a reply.

**Acceptance:** tests for each; an unmapped emoji is rejected with a clear error.

### S106.5 — Webhook registration CLI

- The idempotent register script or command described in Design.

**Acceptance:** run against a mocked server holding a stale webhook, it leaves exactly one correct webhook; a second run changes nothing. The token is never in stdout.

### S106.6 — Docs, CHANGELOG, MCP tool docs, backlog hygiene

- Write `docs/BLUEBUBBLES_ADAPTER.md`.
- Add the channel to `docs/MCP_TOOLS.md` where channels are listed, and add the CHANGELOG entry.
- Mark E4 superseded, remove the maintenance-backlog P2 BlueBubbles item, and add E106 to `sprint-status.yaml` and `_bmad-output/backlog.md`.

**Acceptance:** the docs build and lint (if any), and a reader can set up a fresh VM from the doc alone.

## Risks

- **API drift between docs and 1.9.9:** verify the payloads against the live server before calling it done, and keep the fixtures as recorded.
- **Private API fragility after macOS updates:** fall back to `apple-script` for plain text when a private-API send fails with a private-API error, and report it in the adapter status.
- **Strangers messaging the agent's Apple ID:** contact allow-list, drop and log. No auto-reply.
- **Secret in the query string:** redact URL logging on this route. LAN-only plus the CIDR check limit exposure.

## Notes

- Out of scope: group chats, FaceTime, Find My, Firebase or Cloudflare relays (deliberately unused), and edits or unsends (`updated-message` is logged only).
- Peggy-side work after the build: the `status.py` check, the runbook entry, and adding Kate's iMessage handle if Chris wants her on this channel.
- Do not merge into `dev`, do not restart bus-core, and do not push. Peggy verifies and Chris decides on the merge.

## Build notes (2026-12-10)

- Live findings folded in: chat guids on macOS 26 are `any;-;<handle>` / `any;+;<id>` (DM or group is decided by `;-;` / `;+;`, and a first contact looks the chat up on the server before falling back to `any;-;<handle>`, instead of building `iMessage;-;<handle>`); a 200 from `POST /message/text` is provisional, so sends are tracked through `updated-message`, `message-send-error` and a re-read of the message row, with failures in the adapter status and recorded as delivery failures. No automatic resend (follow-up option).
- Newer BlueBubbles servers refuse an API-registered webhook for a LAN address unless "Allow API webhooks to reach local network addresses" is on; the registration CLI sends `blockPrivateAddresses: false` and surfaces the server's refusal.
