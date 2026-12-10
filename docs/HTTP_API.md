# HTTP API

## Mac app API

When `adapters.intercom.enabled` is true, the bus also serves the Intercom web app at `/intercom/` (static, no auth) and `POST /api/v1/intercom/pair` (one-time pairing code), `GET /api/v1/intercom/health`, `GET /api/v1/intercom/today` (Bearer surface token) and `GET /api/v1/intercom/ws` (hello-token WebSocket). See [INTERCOM.md](INTERCOM.md). It also serves the Surface API v2 under `/api/v1/surface/*` (E96, device credentials; [below](#surface-api-e96)). With `notifications.enabled` it also serves `/api/v1/notifications` (below).

When `adapters.app.enabled` is true, `/api/v1/app/*` uses `Authorization: Bearer <contacts.*.platforms.app.token>` and also `X-Bus-Token` when `bus.auth_token` is set. `GET /api/v1/app/ws` upgrades to the durable JSON WebSocket protocol. `GET /api/v1/app/sessions` lists the routed agent's visible sessions; `GET /api/v1/app/sessions/:id/messages` pages transcript history; `POST /api/v1/app/attachments` uploads one multipart file; `GET /api/v1/app/commands` returns the command manifest; `GET /api/v1/app/health` reports routing and capacity. Main is listed once, aggregated over its rotating session rows, and its history pages across them with `boundaries` (E69). See [APP_ADAPTER.md](APP_ADAPTER.md) for frame shapes and cursor semantics.

bus-core serves a JSON API on `bus.host:bus.http_port` (default `127.0.0.1:3000`). The MCP tools and agent connectors use it; in-process adapters call the pipeline directly. It is not designed for the public internet.

## Conventions

- Request and response bodies are JSON. Success responses include `"ok": true`; error responses include `"ok": false` and an `"error"` string.
- A message that is valid but not queued (duplicate, paused adapter, slash command handled inline) returns `200` with `"queued": false` and a `"reason"`, not a 4xx.
- Every request except `GET /api/v1/health` and `GET /api/v1/messages/pending` is logged to stdout as `[http] METHOD /path from ip`.

### Authentication

If `bus.auth_token` is set, every request except `GET /api/v1/health`, the Intercom routes (`/intercom`, `/api/v1/intercom/*`, which carry their own surface-token auth; E90), the Surface API (`/api/v1/surface/*`, device credentials; E96) and, when `notifications.enabled`, `/api/v1/notifications*` (own Bearer tokens; E89) must send a matching `X-Bus-Token` header or it receives `401`. The Pebble webhook additionally requires its own per-contact bearer token; the two checks are layered. The comparison is not constant time; the token is a shared secret between local processes, not a user password.

AgentBus's own clients send the header automatically when a token is configured: the `claude-code` MCP server (`src/adapters/cc.ts`: polling loop and every MCP tool), `cc-headless`, the `cc-pool` manager and pane readiness poll, and the pool hook scripts in `scripts/hooks/`. They share `src/core/bus-auth.ts`, which only attaches the header to requests for the bus's own base URL. The token comes from the loaded config's `bus.auth_token`, falling back to the `AGENTBUS_BUS_TOKEN` environment variable. `cc-headless` passes `AGENTBUS_BUS_TOKEN` to its `claude -p` children, and `cc-pool` sets it in every pane window it creates, so the pane's MCP server and hook scripts inherit it. The hooks read `AGENTBUS_BUS_TOKEN` (else the older `AGENTBUS_TOKEN` or `AGENTBUS_TOKEN_FILE`; the bus address from `AGENTBUS_URL`) and hand the header to `curl` on stdin (`-K -`), keeping it out of the process list. With no token configured, none of these requests change.

### Binding to the LAN

Set `bus.host: 0.0.0.0` to accept connections from other hosts, for example a reverse proxy on another machine. This exposes every route. For Intercom devices on the LAN, prefer the separate TLS surface listener (`surface_api`, E96): it serves only the surface paths and refuses everything else with `404`, while bus-core stays on `127.0.0.1`. See [SURFACE_API.md](SURFACE_API.md#the-surface-listener). Set `bus.auth_token` and restrict the proxy to the paths you intend to expose. See [DEPLOYMENT.md](DEPLOYMENT.md#exposing-bus-core-to-a-reverse-proxy).

## Route index

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/health` | Liveness, adapter health, agent runtimes, queue counts |
| GET | `/api/v1/surface/health`, `/state`, `/conversations/:id`, `/assets/:hash` | Surface API v2 reads (E96; Bearer device credential) |
| POST | `/api/v1/surface/actions` | Fire an Event, notice or approval action from a device (E96) |
| POST | `/api/v1/surface/pair` | Redeem a one-time pairing code into a device credential (E96; no auth) |
| GET | `/api/v1/surface/ws` | WebSocket, protocol v2 (E96) |
| POST, PATCH, GET | `/api/v1/notifications` | Raise, update and list Intercom notifications (E89; Bearer token from `notifications.api_tokens_env`) |
| GET | `/api/v1/pool` | cc-pool pane leases and parked-queue depth (when configured) |
| POST | `/api/v1/pool/:agentId/turn-ended` | Real-time pane activity signal, fed by a `Stop` hook (superseded by `/api/v1/journal/events`) |
| POST | `/api/v1/journal/events` | Harness hook events for journaling (`turn-ended`, `pre-compact`, `session-end`, `clear`) |
| POST | `/api/v1/journal/complete` | Finish a System Message journal run (the `journal_complete` tool) |
| GET | `/api/v1/journal/runs` | Journal run attempts, by agent, conversation or session |
| GET | `/api/v1/memory/recent` | The agent's `recent.md` for a live Claude session, only when it changed since that session saw it (E67 freshness hook) |
| POST | `/api/v1/approvals` | Raise an interactive-approval request for a blocked pane |
| GET | `/api/v1/approvals` | List approval requests, optionally by status |
| GET | `/api/v1/approvals/:id` | Fetch one approval request |
| POST | `/api/v1/approvals/:id/resolve` | Answer an approval request |
| POST | `/api/v1/proposals` | Propose a change to a protected file (the `propose_change` tool) |
| GET | `/api/v1/proposals` | List self-edit proposals, by agent and status |
| GET | `/api/v1/proposals/:id` | Fetch one proposal, with its content |
| GET | `/api/v1/advisories` | List bus advisories, by agent and state |
| GET | `/api/v1/advisories/:id` | Fetch one advisory |
| POST | `/api/v1/advisories/:id/ack` | Acknowledge a bus advisory (the `advisory_ack` tool) |
| POST | `/api/v1/context` | Hand a hidden context note to Main or a primary Telegram DM (the `share_context` tool, E82, E83) |
| POST | `/api/v1/inbound` | Submit an inbound message to the pipeline |
| POST | `/api/v1/webhooks/pebble` | Pebble Ring voice-memo ingress (when configured) |
| POST | `/api/v1/bluebubbles/webhook?token=` | BlueBubbles iMessage webhook (when `adapters.bluebubbles.enabled`); authenticates by its own query token and source IP, exempt from `X-Bus-Token`; see [BLUEBUBBLES_ADAPTER.md](BLUEBUBBLES_ADAPTER.md) |
| POST | `/api/v1/siri/ask` | Siri ask: submit a question and wait for the agent's reply (when configured) |
| GET | `/api/v1/siri/health` | Siri channel reachability and routing check (when configured) |
| GET | `/api/v1/messages/pending` | Dequeue messages for a recipient |
| POST | `/api/v1/messages/:id/ack` | Acknowledge or dead-letter a dequeued message |
| POST | `/api/v1/messages` | Enqueue an outbound message |
| GET | `/api/v1/messages/:id` | Fetch a message by ID |
| POST | `/api/v1/messages/:id/react` | React to a message on its platform |
| POST | `/api/v1/messages/:id/edit`, `/pin`, `/unpin` | Edit, pin or unpin a delivered Telegram message (E81) |
| GET | `/api/v1/adapters` | List adapters and capabilities |
| GET | `/api/v1/adapters/resolve` | Check whether a channel has an adapter |
| POST | `/api/v1/adapters/:channel/typing` | Start a typing indicator |
| POST | `/api/v1/adapters/:channel/tool-status` | Append a live tool-call status line |
| POST | `/api/v1/adapters/:channel/topics` | Create a Telegram forum topic |
| GET | `/api/v1/sessions` | List sessions |
| GET | `/api/v1/sessions/:id` | Fetch a session |
| GET | `/api/v1/sessions/:id/transcript` | Ordered transcript for a session |
| GET | `/api/v1/transcripts/search` | Full-text search across transcripts |
| GET | `/api/v1/attachments/:id` | Resolve a stored attachment |
| POST | `/api/v1/knowledge` | Write a knowledge row |
| GET | `/api/v1/knowledge/search` | Search knowledge rows |
| GET | `/api/v1/knowledge/:id` | Fetch one knowledge row |
| POST | `/api/v1/knowledge/:id/forget` | Supersede, expire, or delete a knowledge row |
| POST | `/api/v1/schedules` | Create a schedule |
| GET | `/api/v1/schedules` | List schedules |
| GET | `/api/v1/schedules/:id` | Fetch a schedule |
| PATCH | `/api/v1/schedules/:id` | Update label, max fires, or pause state |
| DELETE | `/api/v1/schedules/:id` | Cancel a schedule |
| POST | `/api/v1/model-overrides` | Set an agent or global model override |
| GET | `/api/v1/model-overrides` | List model overrides |
| DELETE | `/api/v1/model-overrides` | Delete model overrides |

## Health

### `GET /api/v1/health`

Always returns `200`. `status` is `healthy` when every adapter reports `online` and journaling isn't `critical`, otherwise `degraded` (post-E66: a `critical` `journaling.status` degrades the bus; `warning` doesn't). Each adapter entry carries a `status` of `online`, `degraded`, or `unhealthy`, its capabilities, and any `lastActivity`, `latencyMs`, or `details` fields the adapter reports.

```json
{
  "ok": true,
  "status": "healthy",
  "version": "0.11.0",
  "adapters": {
    "telegram:peggy": {
      "status": "online",
      "capabilities": { "send": true, "react": true, "typing": true, "toolStatus": true, "registerCommands": true, "channels": ["telegram:peggy"] },
      "lastActivity": "2026-09-14T10:00:00.000Z"
    }
  },
  "queue": { "pending": 0, "processing": 1, "delivered": 142, "dead_letter": 0 }
}
```

`runtimes` lists each configured agent's runtime and static capabilities, keyed by agent id, for example `"agent:baxter": { "runtime": "cc-headless", "capabilities": { "systemMessages": true, …, "hookEvents": ["pre-compact"] } }`. See [RUNTIME_CAPABILITIES.md](RUNTIME_CAPABILITIES.md).

`journaling` (E66) summarizes journaling per agent: `status` is `critical` when an enabled agent has 3 or more consecutive exhausted runs or a backlog at least 24 h old, `warning` when one has an exhausted run, else `ok`. Each entry under `agents` has `enabled`, `chain`, `backlog_age_ms` (age of the oldest unjournaled eligible content, or null), `backlog_sessions`, `consecutive_exhaustions`, `last_success_at`, `last_failure_at`, `last_failure` and `in_flight`. A `critical` journaling status makes the top-level `status` `degraded`. See [JOURNALING.md](JOURNALING.md#observability).

`queue` counts rows in `message_queue` by status. Dead-lettered messages are moved to a separate `dead_letter` table, so `dead_letter` is always `0` here; query the table directly to inspect them.

## Pool

### `GET /api/v1/pool`

Pane leases and parked-queue depth for each configured `cc-pool` instance — the same data the [`/pool` command](SLASH_COMMANDS.md#pool-pool-agent-id) renders as text.

| Param | Notes |
|---|---|
| `pool` | Optional. A `poolManagers` key, e.g. `agent:peggy` — narrows the result to one pool |

When no `cc-pool` instances are configured at all, always returns `200 { "ok": true, "pools": [] }` — this is distinct from an unmatched `?pool=` filter (below), which is a `404`.

```json
{
  "ok": true,
  "pools": [
    {
      "pool_id": "peggy",
      "agent_id": "agent:peggy",
      "panes": [
        {
          "pane_id": "peggy-pool:1",
          "agent_id": "agent:peggy-pool-1",
          "state": "leased",
          "conversation_id": "a3f9c21e...",
          "claude_session_id": "b7e1...",
          "model": "claude-sonnet-5",
          "leased_at": "2026-09-17T10:00:00.000Z",
          "last_activity_at": "2026-09-17T10:05:00.000Z"
        },
        {
          "pane_id": "peggy-pool:2",
          "agent_id": "agent:peggy-pool-2",
          "state": "free",
          "conversation_id": null,
          "claude_session_id": null,
          "model": null,
          "leased_at": null,
          "last_activity_at": null
        }
      ],
      "parked": { "count": 1, "oldest_parked_at": "2026-09-17T10:04:00.000Z" }
    }
  ]
}
```

`conversation_id` is the raw sha256 hex — resolving it to a human-readable contact/channel/topic would require an extra join against `sessions`/`transcripts` per pane, which this route deliberately skips (see the `/pool` command for where that lookup is cheap to add per-row). `?pool=<key>` for a pool that isn't in `poolManagers` returns `404 { "ok": false, "error": "No cc-pool instance for \"<key>\"" }`.

`model` (E53) is the model this pane's current Claude session was launched with — `null` for a free pane, or a leased pane launched with no `--model` flag (CLI default via `~/.claude/settings.json`). See [CC_POOL_ADAPTER.md#model-selection](CC_POOL_ADAPTER.md#model-selection).

### `POST /api/v1/pool/:agentId/turn-ended`

Real-time correction to a pane's `last_activity_at`, which also records `last_turn_ended_at`, meant to be called from a Claude Code `Stop` hook (fires after every assistant turn) on the pane's own `claude` process — `last_activity_at` is otherwise only bumped when a message is routed in, so a long turn looks idle before it actually is. `:agentId` is the pool's bare agent id (e.g. `peggy`).

| Field | Required | Notes |
|---|---|---|
| `session_id` | Yes (to have any effect) | The pane's `claude_session_id`; matched against `pool_leases` |

Fire-and-forget, like `/typing` and `/tool-status`: always `200 { "ok": true }`, silently a no-op if the pool or a matching pane isn't found. The pane stall watchdog compares `last_turn_ended_at` against message acks to detect a pane that received a message but never finished a turn; the timestamp is cleared when the pane is leased to a new conversation or released. Does not decide journal-worthiness or run any journaling turn. Since E66 the bundled `Stop` hook posts `turn-ended` to [`POST /api/v1/journal/events`](#post-apiv1journalevents) instead, which marks the same pane and needs no agent id in the URL.

## Journaling

See [JOURNALING.md](JOURNALING.md).

### `POST /api/v1/journal/events`

Posted by `scripts/hooks/agentbus_journal_hook.sh` (and the cc-pool `Stop` hook). The bus resolves the agent and conversation from the harness session id.

| Field | Required | Notes |
|---|---|---|
| `harness_session_id` | Yes | The harness's session id (Claude Code's `session_id`), matched against `sessions.claude_session_id`, open sessions first |
| `event` | Yes | `turn-ended`, `pre-compact`, `session-end` or `clear` |
| `snapshot_path` | No | Absolute path of a transcript snapshot the hook saved. Must be a file under the agent's working directory or `~/.agentbus/journal-snapshots`. |
| `transcript_path` | No | The harness's own transcript file, recorded for journalers |

`turn-ended` re-anchors the journaling pause timer (and marks a cc-pool pane's turn ended) and never journals. The other events register the snapshot, if any, and fire the journaling trigger of the same name, which bypasses `min_human_messages`.

Returns `200 { ok: true, session_id, agent_id, action: "turn-ended" | "triggered", trigger?, snapshot_id?, snapshot_error? }`. `trigger` is the engine's answer (`queued`, `merged`, `not-configured`, `disabled`). A rejected snapshot path is reported in `snapshot_error` while the event still counts. `400` for a malformed body, `404` when no bus session matches the harness session id. Subject to `bus.auth_token` (`X-Bus-Token`) like every route.

### `GET /api/v1/journal/runs`

`?agent=<id>` (bare or prefixed; a pool pane maps to its pool), `?conversation=<conversation id>`, `?session=<session id>`, `?limit=` (1 to 500, default 50). Returns `{ ok, count, runs }`, newest first, one row per journaler attempt: `run_id`, `agent_id`, `session_id`, `conversation_id`, `kind`, `trigger`, `journaler`, `chain_position`, `fallback_from`, `outcome`, `error`, `fidelity`, `window_from`, `window_to`, `message_count`, `started_at`, `duration_ms`, `files_changed` (array), `notes`, `cost_usd`, `input_tokens`, `output_tokens`. Rows are kept 90 days.

### `GET /api/v1/memory/recent`

Called by `scripts/hooks/agentbus_recent_memory_hook.sh` (`UserPromptSubmit`, `SessionStart`). Query: `harness_session_id` (required, the Claude Code session id), `event` (`prompt`, the default, or `session-start`), `agent` (optional fallback agent id, used only when the session id resolves to no agent and the id names a configured agent). The agent is resolved from the session id: the bus session with that `claude_session_id` (or `journal_state.harness_session_id`), else a cc-pool pane whose lease has it. The bus regenerates the agent's `recent.md`, then compares its sha256 with what that harness session last saw (`memory_recent_seen`, migration 027).

Returns `200 { ok: true, agent_id, changed, hash, reason?, context? }`. `changed: true` carries `context`: a one-line note followed by the full current `recent.md`, for the hook to print. `reason` is `baseline` (`session-start`, or the session's first check: the hash is recorded and nothing returned), `unchanged`, or `no-recent` (no memory dir or no `recent.md`). `400` for a missing `harness_session_id` or a bad `event`, `404` when no agent resolves. Subject to `bus.auth_token`. See [AGENT_MEMORY.md](AGENT_MEMORY.md#freshness-hook).

### `POST /api/v1/journal/complete`

The `journal_complete` MCP tool. Body `{ "run_id", "agent_id", "files_changed"?, "notes"?, "nothing_new"? }`; `agent_id` is the caller, bare or prefixed (a pool pane id). Returns `200 { ok: true, run_id }`. `400` for a malformed body, `404` (`unknown_run`) when the bus has no record of the run, `409` (`stale_run`) when the run already ended (timed out, or the bus restarted) and `409` (`already_completed`) for a repeat, `403` (`wrong_agent`) when the caller is not the run's agent.

## Approvals

Human-in-the-loop answers for blocked agents. See [APPROVALS.md](APPROVALS.md) for the flow.

### `POST /api/v1/approvals`

Raises a request and notifies the addressed contact before returning. Called by the `PermissionRequest` hook.

| Field | Required | Notes |
|---|---|---|
| `adapterId` | Yes | The backend raising it. Only `cc-pool` is supported. |
| `sessionId` | One of `sessionId`/`agentId` | The pane's `claude_session_id`. The pane is recovered from `pool_leases`. |
| `agentId` | One of `sessionId`/`agentId` | The pane's bare agent id, e.g. `peggy-pool-1`. |
| `conversationId` | No | Used only if the pane has no live lease. |
| `toolName` | Yes | e.g. `Bash`. |
| `summary` | Yes | One line, up to 1000 characters. |
| `context` | No | Any JSON. Stored as `raw_context`. |

Returns `200 { ok, id, status }`. `status` is `stale` if no adapter could notify. A repeat of a still-pending request for the same pane, tool, and summary returns the existing `id` with `duplicate: true`. Returns `400` for a malformed body and `422` when the pane or contact can't be determined.

### `GET /api/v1/approvals`

`?status=` filters by `pending`, `approved`, `denied`, `expired`, or `stale`. Returns `{ ok, approvals }`, newest first.

### `GET /api/v1/approvals/:id`

Returns `{ ok, approval }`, or `404`.

### `POST /api/v1/approvals/:id/resolve`

Body: `{ "decision": "approve" | "deny", "resolvedBy": "<who>" }`. Sends the key into the pane if the request is still answerable (for a `self-edit` request: applies or rejects the proposal). A denial is recorded as a `denied-approval` feedback event (E68). Returns `{ ok, outcome, approval }` where `outcome` is `approved`, `denied`, `stale`, `expired`, or `already_resolved`. `404` for an unknown id, `400` for a bad `decision`.

## Proposals

Self-edit proposals (E68): an agent proposes a change to a protected file and its owners approve it. See [AGENT_LEARNING.md](AGENT_LEARNING.md#self-edit-proposals).

### `POST /api/v1/proposals`

The `propose_change` MCP tool. Body `{ "agent_id", "path", "new_content"? | "diff"?, "rationale", "evidence"?: string | string[], "run_id"? }`; `agent_id` is the caller (bare, prefixed or a pool pane id). Returns `200 { ok: true, id, status: "pending", path, notified, expires_at }` (`duplicate: true` for an identical pending proposal, which notifies no one again). Errors are `{ ok: false, error, message }`: `400` `invalid` / `not_protected` / `no_change`, `409` `diff_failed`, `413` `too_large` (over 256 KB), `429` `rate_limited` (3 per agent per 24 h), `422` `no_owners` / `no_protected_paths` / `not_delivered`.

### `GET /api/v1/proposals`

`?agent=<id>`, `?status=` one of `pending`, `applied`, `denied`, `stale`, `expired`, `failed`, `?limit=` (default 50, max 200). Returns `{ ok, count, proposals }`, newest first, without `new_content`. `400` for an unknown status.

### `GET /api/v1/proposals/:id`

Returns `{ ok, proposal }` with `new_content`, `diff`, `base_hash`, `evidence`, `approval_ids` and the status, or `404`.

## Advisories

Bus advisories for agent owners. See [ADVISORIES.md](ADVISORIES.md). There is no route to raise one: advisory text becomes a bus-originated system block, so only in-process bus code produces advisories.

### `GET /api/v1/advisories`

`?agent=<id>` (bare or prefixed; a pool pane maps to its pool) and `?state=` one of `active` (default: everything not resolved), `all`, `open`, `delivered`, `acknowledged`, `resolved`. Returns `{ ok, count, advisories }`, most severe first, then newest. Each row has `id`, `agent_id`, `condition_key`, `severity`, `title`, `body`, `remediation`, `source`, `state`, timestamps, `raise_count`, `delivered_via`, `delivery_attempts` and `last_error`. `400` for an unknown state.

### `GET /api/v1/advisories/:id`

Returns `{ ok, advisory }`, or `404`.

### `POST /api/v1/advisories/:id/ack`

Body: `{ "agent_id": "<calling agent, bare or prefixed>" }`. A pool pane id maps to its pool. Returns `200 { ok, already_acknowledged, advisory: { id, state, condition_key } }`; `400` without `agent_id`, `404` for an unknown id, `403` when the advisory belongs to another agent, `409` when it is already resolved.

## Inbound

### `POST /api/v1/inbound`

Runs a raw inbound message through the pipeline and enqueues one copy per route target. In-process adapters call the same `processInbound()` function directly.

| Field | Required | Notes |
|---|---|---|
| `channel` | yes | Adapter channel, for example `telegram:peggy` |
| `sender` | yes | Platform sender ID. The contact-resolve stage rewrites a known sender to `contact:<id>` |
| `payload` | yes | `{ "type": "text", "body": "..." }` or `{ "type": "reaction", "emoji": "👍", "removed": false, "target_message_id": "..." }` |
| `attachments` | no | Array of `{ type: "image" \| "file", local_path, mime_type?, original_filename? }`. Allows an empty `body` |
| `topic`, `priority`, `recipient`, `reply_to`, `metadata`, `id`, `timestamp` | no | Defaults come from the normalize stage |

`topic` is kept when it is a configured topic, a `thread:` topic, or a `sched:<slug>` topic on a system channel (`system` or `system:*`), which lets a local script post into a job's own conversation. Otherwise topic rules apply and the result is `general` if none matches. A `sched:` topic on any other channel is ignored: only bus code (the scheduler, a reply into a conversation the bus already knows) may name one there.

`payload.type` cannot be `slash_command`; the slash-command stage derives that from a leading `/` in the body.

Responses (both `200`):

```json
{ "ok": true, "queued": true, "id": "<message-uuid>", "enqueued_count": 1 }
```

```json
{ "ok": true, "queued": false, "reason": "command_handled" }
```

`reason` is one of `invalid_payload`, `command_handled`, `adapter_paused`, `no_matching_route` (an in-process system turn whose route filter matched nothing), `Aborted at stage "<name>"` (for example `dedup`), or `Stage "<name>" error: ...`. A body that fails validation returns `400`.

`metadata.system_blocks`, `metadata.system_only`, `metadata.journal_run_id`, `metadata.context_only`, `metadata.pending_context`, `metadata.guest_sender` and `metadata.reply_recipient` are reserved for the bus and are dropped from the request (E65, E82, E21 reply-all; see [ADVISORIES.md](ADVISORIES.md) and [EMAIL_ADAPTER.md](EMAIL_ADAPTER.md#guests-and-reply-all-e21)). The same applies to `POST /api/v1/messages`.

### `POST /api/v1/webhooks/pebble`

Registered only when `adapters.pebble.enabled` is true. See [PEBBLE_ADAPTER.md](PEBBLE_ADAPTER.md) for the contract and error table.

### `POST /api/v1/siri/ask` and `GET /api/v1/siri/health`

Registered only when `adapters.siri.enabled` is true. The ask route submits a question through the pipeline and holds the request open until the agent's reply is delivered to the `siri` adapter, or the wait elapses. Both routes authenticate with a per-contact bearer token. See [SIRI_ADAPTER.md](SIRI_ADAPTER.md) for the contract and error table.

## Messages

### `GET /api/v1/messages/pending`

Dequeues up to `limit` pending messages for one recipient and marks them `processing`. The caller must acknowledge each one. Messages left in `processing` for more than 5 minutes are reset to `pending` by the maintenance sweep.

| Param | Notes |
|---|---|
| `agent` or `recipient` | One is required. `agent=peggy` is shorthand for `recipient=agent:peggy` |
| `limit` | 1 to 100, default 10 |
| `topic` | Optional topic filter |

Returns `{ "ok": true, "messages": [<MessageEnvelope>], "count": n }`, ordered urgent, high, normal, then oldest first.

While a System Message journal run is open for a conversation (E66), messages for it addressed to the journaled agent stay `pending` and are skipped, except the run's own instruction. They are returned once the run ends.

### `POST /api/v1/messages/:id/ack`

Body `{ "status": "delivered" }` marks the message delivered. Body `{ "status": "failed", "error": "..." }` moves it to the dead-letter table. Returns `404` if the message is not in `processing` state (for `delivered`) or does not exist (for `failed`).

### `POST /api/v1/messages`

Enqueues an outbound message for the delivery worker. The `reply`, `send_message`, and `send_email` tools call this route.

| Field | Required | Notes |
|---|---|---|
| `channel`, `sender`, `recipient` | yes | `recipient` must be `contact:<id>` for the delivery worker to pick it up |
| `payload` | yes | `{ "type": "text", "body": "..." }` with a non-empty body |
| `topic` | no | Default `general`. Use a `thread:<hash>` value to target a thread |
| `reply_to` | no | Bus message ID. Resolved to the platform message ID so Telegram can quote it, unless it is the latest inbound message in the conversation |
| `priority` | no | `normal` (default), `high`, or `urgent` |
| `metadata` | no | Free-form object. The reserved keys `system_blocks`, `system_only`, `journal_run_id`, `context_only`, `pending_context`, `guest_sender` and `reply_recipient` are dropped (only `POST /api/v1/context` can write `context_only`). `origin` is stamped by the MCP tools and cc-headless's fallback delivery ([MCP_TOOLS.md → Origin metadata](MCP_TOOLS.md#origin-metadata)); the route stores it on the outbound transcript row as given |
| `expires_at` | no | ISO 8601, in the future. Expired pending messages are dead-lettered by the sweep |

E83: when the sender is a cc-pool pane with a `leased` lease, the route replaces `metadata.origin` with `{ kind: 'turn', agent_id, conversation_id: <lease conversation>, label? }` (an explicit label is kept), so a pane's reply to its own conversation is its own and a send into another conversation is foreign to it. The conversation is the send's own `metadata.conversation_id` when it has one (a `reply` does), in any lease state, so a reply that outlived its pane's lease is still its conversation's own turn; otherwise the lease's conversation, only while `leased`. With no conversation id on the send, a `free`, `dead`, `launching` or `draining` lease or a sender with no lease row leaves the origin as sent. The label is the caller's `source` if given, else the name of the schedule that fired the conversation's newest inbound message. The stale-pane `409` for a reply whose pane is now leased to another conversation is unchanged. The reserved key `pending_context` is dropped too. `POST /api/v1/messages/:id/ack` with `delivered` also advances the pending-context watermark carried by a pane's message ([CC_POOL_ADAPTER.md](CC_POOL_ADAPTER.md#primary-conversations-pending-context-and-shared-context-e83)).

On the `app` channel, a `reply_to` that names an earlier message rather than the operator's latest one makes the stored message carry a quote ([APP_ADAPTER.md](APP_ADAPTER.md#replying-to-a-message-reply_to)).

Returns `201 { "ok": true, "id": "<uuid>", "queued": true }`. While a System Message journal run is open for the sending agent (E66), returns `409 { ok: false, error: "journal_run_in_progress", reason }` and enqueues nothing.

### `POST /api/v1/context`

E82, E83. Hands a note to a contact's primary conversation (Main, or with `channel` the DM of an agent that lists it in `pending_context.channels`) without sending a message. The `share_context` tool calls this route. It writes one outbound transcript row with `metadata = { origin, context_only: true }` directly: no `message_queue` row, no delivery worker, no adapter. The row changes neither `sessions.last_activity` nor `message_count` and records no `session` event, so the Mac app shows nothing: no message, no unread badge, no sidebar move. Main reads the note on its next turn as [pending context](CC_HEADLESS_ADAPTER.md#shared-context-share_context), and journaling windows keep it ([JOURNALING.md](JOURNALING.md#shared-context)). The row joins the conversation's newest session row, open or ended, and changes nothing on it, so a note written after an idle rotation doesn't create a row or move Main in the sidebar. Only a conversation that has never had a session row gets one created: for Main (as for any proactive app send) which emits the usual `session` event once; for a Telegram DM a message-less placeholder (no `claude_session_id`) that the first real message reuses and that the session tracker leaves open ([CC_POOL_ADAPTER.md](CC_POOL_ADAPTER.md#primary-conversations-pending-context-and-shared-context-e83)).

| Field | Required | Notes |
|---|---|---|
| `to` | yes | `contact:<id>`. The contact must exist, and the route that serves `channel` for them (`app` for Main, else that channel's route) must target a `cc-headless` or `cc-pool` agent, the runtimes that read pending context. For a Telegram channel the bot must be configured and the contact must have `platforms.telegram` |
| `body` | yes | Non-blank. The note as Main will read it, rendered with its timestamp and label, must fit `adapters.app.pending_context.max_chars` (default 4000); otherwise the call fails with `413` rather than truncating |
| `source` | yes | Up to 120 characters, whitespace collapsed to one line. Becomes `origin.label`, the label the agent sees (for example `Claude Code: baxter`) |
| `channel` | no | `app` (default, Main) or a primary channel such as `telegram:peggy` (exact; not a group or thread). Unlisted or unrouted channels are `400` |
| `topic` | no | A Telegram forum topic of `channel`'s bot: `thread:<hash>` or its captured name. The note is stored in that topic's conversation (group channel from the `threads` store, so the key matches inbound messages). Only with a Telegram channel (`app` is `400`); unknown, malformed or ambiguous is `400`; a call from a turn in that topic is `409`. The `201` response then also carries `topic` |
| `sender` | no | The calling agent's id. Used for the journal-run gate below, and (E83) to stamp the origin from the sender's pane lease: a pane leased to the target conversation is rejected with `409` |
| `origin` | no | What the caller's MCP server stamped (`kind: 'turn'` with `agent_id` and `conversation_id`, or `kind: 'external'`). Its label is replaced by `source`; without it the origin is `{ kind: 'external', label: source }` |

Returns `201 { "ok": true, "id": "<uuid>", "conversation_id": "…", "session_id": "…" }`. Errors are `{ ok: false, error }`:

| Status | When |
|---|---|
| `400` | Invalid body, a blank `source` or `body`, an unknown contact, no `app` route for the contact, or a route whose target is not `cc-headless` or `cc-pool` (`Main is served by <adapter>, which does not read shared context`; `<channel>` for a Telegram DM). The route refuses rather than store a note nobody will read |
| `409` | `origin` is a turn in this contact's Main (an agent should not hand itself context), or a System Message journal run is open for `sender` (`error: "journal_run_in_progress"`, with a `reason`) |
| `413` | The note does not fit the `max_chars` budget |

`POST /api/v1/messages` and `POST /api/v1/inbound` drop `context_only` from caller metadata, so this is the only way to create such a row. App history, replay, unread counts, `GET /api/v1/sessions/:id/transcript`, `GET /api/v1/transcripts/search` and quote resolution all hide context-only rows ([APP_ADAPTER.md → Hidden context](APP_ADAPTER.md#hidden-context-share_context)).

### `GET /api/v1/messages/:id`

Returns `{ "ok": true, "message": <MessageEnvelope> }` from the queue, falling back to the dead-letter table. `404` if unknown.

### `POST /api/v1/messages/:id/react`

Body `{ "emoji": "👍" }`. `:id` is a bus message ID. The route finds its transcript, resolves the adapter by channel, and calls `adapter.react()` with `transcripts.metadata.platform_message_id`.

| Status | Body |
|---|---|
| 200 | `{ "ok": true, "success": true, "emoji", "message_id" }` |
| 400 | `{ "ok": false, "success": false, "reason": "Reactions not supported on channel: ..." }` |
| 404 | Message not in transcripts, or no adapter for its channel |
| 502 | `adapter.react()` threw; `error` holds the message |

### `POST /api/v1/messages/:id/edit`, `/pin`, `/unpin`

E81, used by the `edit_message`, `pin_message` and `unpin_message` tools. `:id` is the bus message ID `reply`/`send_message` returned. The route looks it up in the `outbound_messages` registry (Telegram deliveries from the last 30 days, migration 040) and calls the channel adapter's `editMessage`, `pinMessage` or `unpinMessage`. See [TELEGRAM_ADAPTER.md](TELEGRAM_ADAPTER.md#e81-additions).

| Route | Body |
|---|---|
| `/edit` | `{ "body": "...", "choices"?: [...] }`. `choices` is validated like the tools' `choices`; omitting it removes the keyboard |
| `/pin` | `{ "silent"?: boolean }`, default `true` |
| `/unpin` | `{ "all"?: boolean }`: `true` unpins everything in the message's forum topic, or the whole chat outside a topic |

| Status | Body |
|---|---|
| 200 | `{ "ok": true, "note"?: "..." }` (an edit to identical text succeeds) |
| 400 | `{ "ok": false, "error" }`: missing `body`, invalid `choices`, a channel without the action, or the adapter refused (multi-part message, wrong kind, too long, missing Pin Messages right) |
| 404 | No registry row for the id |
| 502 | The adapter threw |

## Surface API (E96)

Registered when `adapters.intercom.enabled`, on the main port and (with `surface_api.enabled`) on the separate TLS listener. Every route except `pair` takes `Authorization: Bearer <device credential>` and answers `401 {"ok":false,"error":"unauthorized"}` without a valid, non-revoked one. Full contract, frames and object shapes: [SURFACE_API.md](SURFACE_API.md).

| Method | Path | Answer |
|---|---|---|
| GET | `/api/v1/surface/health` | `{ok, surface_id, follow, version, connected_clients, device_id, scope, protocol: 2}` |
| GET | `/api/v1/surface/state` | `{surface_id, device_id, server_time, revs, resources}`, every resource with its rev; `Cache-Control: no-store` |
| GET | `/api/v1/surface/conversations/:id?before=&limit=` | A transcript page `{conversation_id, title, messages, next_before}` (limit 1-100, default 30). `400 invalid_query`; `404 not_found` for a conversation the surface may not read or that does not exist |
| GET | `/api/v1/surface/assets/:hash` | A file from `<db dir>/surface-assets/` named by its sha256; `404 not_found` otherwise. Uploaded with `POST /api/v1/surface-publish/assets` (publishers only, main port, bus token; see SURFACE_API.md) |
| POST | `/api/v1/surface/actions` | `{object, action_id, idempotency_key, draft?, message_id?}` (`object`: `events:`, `notices:`, `slots:` or `conversations:`) to an `action_result`. `400` invalid, `403` read-only device, `429` rate limited, else `200` |
| POST | `/api/v1/surface/pair` | `{code}` to `{surface_id, device_id, credential, token, scope, profile, cert_fingerprint}`. `400`, `404` unknown, `409` `device_limit`, `410` expired or used, `429`, `503` surface gone. `POST /api/v1/intercom/pair` is the same handler |
| GET | `/api/v1/surface/ws` | WebSocket; `hello` with `protocol: 2` and `revs` |

## Notifications (E89)

Registered when `notifications.enabled` and `adapters.intercom.enabled`. Semantics, limits and the surface protocol: [NOTIFICATIONS.md](NOTIFICATIONS.md). Keep these off `tailscale serve`.

| Method | Path | Body or query | Answer |
|---|---|---|---|
| POST | `/api/v1/notifications` | `{title, source, body?, level?, key?, targets?, expires_in_s?, actions?, contact_id?, reply?, conversation_id?, channel?, topic?, contact?}` (E105: see [NOTIFICATIONS.md](NOTIFICATIONS.md#replies-e105); 400 `binding_required` / `unknown_conversation`) | `201 {ok, id, key, state, created: true}`; `200 ... created: false` when `key` matched an open item |
| PATCH | `/api/v1/notifications/:id` or `/api/v1/notifications?key=…` | `{title?, body?, level?, state?: resolved\|acknowledged\|active, expires_in_s?, resolution?}` | `200 {ok, id, key, state}`; `404` unknown; `409` already resolved or expired |
| GET | `/api/v1/notifications?state=active\|open\|all&limit=N` | default `open` (active plus acknowledged), limit 50 (max 200) | `{ok, notifications: [...]}` |

`Authorization: Bearer <token>` where the token equals the value of an env var named in `notifications.api_tokens_env` (else 401). `source` is required (a free label; the rate limit is per source). Errors: 400 `{ok:false, error:"invalid_body", detail}`, 413 over 8 KB, 429 over 30 writes per minute per source with `Retry-After: 60`. The MCP tools use the identical handlers at `/api/v1/internal/notifications*` under the shared `X-Bus-Token` auth instead of Bearer tokens.

## Adapters

### `GET /api/v1/adapters`

Returns `{ "ok": true, "adapters": [ { "id", "name", "channels", "capabilities" } ] }`.

### `GET /api/v1/adapters/resolve?channel=<channel>`

Returns `{ "ok": true, "exists": boolean }` using the same lookup the delivery worker uses, so a dynamically derived channel such as `telegram:peggy:group:-100123` resolves correctly. `400` without `channel`.

### `POST /api/v1/adapters/:channel/typing`

Body `{ "contact_id"?: string, "topic"?: string }`. Starts the adapter's typing indicator for that contact's chat, and for the forum topic if `topic` is a thread topic. Always returns `{ "ok": true }`, including when the channel has no adapter or no typing support.

### `POST /api/v1/adapters/:channel/tool-status`

Body `{ "contact_id"?: string, "text": string, "topic"?: string, "placeholder"?: boolean }`. Appends a line to the live tool-call status message on adapters that declare `toolStatus`. Always returns `{ "ok": true }`. See [TELEGRAM_ADAPTER.md](TELEGRAM_ADAPTER.md#live-tool-call-status-stream). `placeholder: true` marks the line as a cold-start stand-in — cc-pool posts one ("One moment…") right before a cold-starting pane launch begins, and the implementing adapter replaces rather than appends to it on the next call for the same contact/channel/topic. See [CC_POOL_ADAPTER.md#cold-start-placeholder](CC_POOL_ADAPTER.md#cold-start-placeholder). Since E79 the same flag marks every phrase-mode status line ("Checking the calendar"), so each replaces the previous instead of appending.

### `POST /api/v1/adapters/:channel/topics`

Body `{ "name": string, "context"?: string }`. Creates a Telegram forum topic in the group identified by `:channel` and returns `{ "ok": true, "topic": "thread:<hash>", "message_thread_id": n, "name" }`, or `{ "ok": false, "error" }` when the adapter refuses (for example, missing admin rights). `400` without `name` or on a channel that cannot create topics; `404` when no adapter owns the channel. See [TELEGRAM_ADAPTER.md](TELEGRAM_ADAPTER.md#group-topics-and-replies).

## Sessions and transcripts

Session objects have this shape. `contact_id` is the bare contact ID (`chris`, not `contact:chris`). `topic` comes from `conversation_registry`; `title` is the app topic title (`Main` or the named topic), `null` on other channels. The `summary` field was removed with the legacy memory store.

```json
{
  "id": "sess-uuid",
  "conversation_id": "sha256-hex",
  "channel": "telegram:peggy",
  "contact_id": "chris",
  "started_at": "2026-09-14T10:00:00.000Z",
  "last_activity": "2026-09-14T10:30:00.000Z",
  "ended_at": null,
  "message_count": 15,
  "topic": "general",
  "title": null
}
```

### `GET /api/v1/sessions`

| Param | Notes |
|---|---|
| `channel` | Exact channel match |
| `contact_id` | Bare contact ID |
| `since` | ISO 8601; sessions started after this time |
| `limit` | 1 to 100, default 20 |

Returns `{ "ok": true, "sessions": [...], "count": n }`, newest first.

### `GET /api/v1/sessions/:id`

Returns `{ "ok": true, "session": {...} }` or `404`.

### `GET /api/v1/sessions/:id/transcript`

Every transcript row for the session, oldest first: `{ message_id, session_id, channel, contact_id, direction, body, created_at }`. `direction` is `inbound` or `outbound`.

| Param | Notes |
|---|---|
| `limit` | 1 to 1000, default 200 |
| `since`, `before` | ISO 8601 cursors on `created_at` |

Returns `{ "ok": true, "transcript": [...], "count": n }`, or `404` for an unknown session.

Bus-originated system-only turns (advisory turns, journal instructions) and E82 context-only handoffs are left out here and in `GET /api/v1/transcripts/search`; they stay in the database.

### `GET /api/v1/transcripts/search`

FTS5 search over transcript bodies.

| Param | Notes |
|---|---|
| `q` | Required. FTS5 `MATCH` syntax |
| `channel` | Exact channel match |
| `since` | ISO 8601 |
| `limit` | 1 to 100, default 10 |

Returns `{ "ok": true, "results": [<same row shape as a transcript>], "count": n }`, newest first. A malformed FTS query returns `400`.

## Attachments

### `GET /api/v1/attachments/:id`

Returns `{ "ok": true, "attachment": { "id", "local_path", "mime_type", "original_filename" } }`. `404` if the ID is unknown or the attachment has expired. See [ATTACHMENTS.md](ATTACHMENTS.md).

## Knowledge

Agent-managed structured knowledge (Phase 1). New and always-on — no config flag, no `available: false` degradation. See [KNOWLEDGE_STORE.md](KNOWLEDGE_STORE.md).

### `POST /api/v1/knowledge`

Body `{ "agent_id", "kind", "title", "payload", "index_note"?, "tags"?, "facets"?, "event_at"?, "valid_from"?, "relevant_until"?, "expires_at"?, "importance"?, "confidence"?, "source"?, "session_id"?, "contact_id"?, "channel"?, "supersedes"? }`. `payload` is a JSON-encoded string in the agent's own schema; `400` if it does not parse as JSON. When `supersedes` is given, that row's `superseded_by` is set to the new row's id in the same transaction. Returns `201 { "ok": true, "id", "content_hash", "superseded_id": "<old-id>" | null }`.

### `GET /api/v1/knowledge/search`

| Param | Notes |
|---|---|
| `agent_id` | Required |
| `q` | Optional FTS5 match string. Omit to filter/browse, ordered by `updated_at DESC` |
| `kind` | Optional exact filter |
| `tags` | Optional, comma-separated; row must contain all |
| `facets` | Optional JSON object string; row must exact-match every given key |
| `event_from`, `event_to` | Optional ISO 8601 bounds on `event_at`; a row with no `event_at` is never excluded by these |
| `limit` | 1 to 50, default 10 |

Always excludes superseded and expired rows. Returns `{ "ok": true, "results": [...], "count": n }`.

### `GET /api/v1/knowledge/:id`

Returns `{ "ok": true, "knowledge": {...} }`. Bumps `recall_count` / `last_recalled_at`. `404` if unknown.

### `POST /api/v1/knowledge/:id/forget`

Body `{ "mode": "supersede" | "expire" | "delete", "superseded_by"? }`. `superseded_by` is required when `mode` is `"supersede"`. Returns `{ "ok": true }`.

## Schedules

See [SCHEDULING.md](SCHEDULING.md) for semantics.

### `POST /api/v1/schedules`

| Field | Required | Notes |
|---|---|---|
| `type` | yes | `once` or `cron` |
| `fire_at` | if `once` | ISO 8601, in the future |
| `cron_expr` | if `cron` | 5-part cron. `400` if invalid or with no future occurrence |
| `channel`, `sender`, `payload_body` | yes | Where the message appears to come from, and its text |
| `timezone` | no | IANA name, default `UTC` |
| `topic` | no | Omitted: `general` for `once`; `sched:<label-slug>` (or `sched:<id8>`) for `cron` — see [SCHEDULING.md](SCHEDULING.md#topic-and-model) |
| `priority`, `label`, `max_fires` | no | |
| `model` | no | Non-empty string, ≤100 chars. Pane model for this job's fires; unset falls back to an override, then the pool's model |
| `stale_after_ms` | no | `once` only; `400` on `cron` |
| `created_by` | no | Default `http` |

Returns `201 { "ok": true, "id", "fire_at", "topic" }` — `topic` is the resolved value, including the D1 default when none was given.

### `GET /api/v1/schedules`

Filters: `status`, `channel`, `created_by`, `limit` (1 to 200, default 50). Returns `{ "ok": true, "schedules": [<scheduled_items row>], "count": n }` ordered by `fire_at`.

### `GET /api/v1/schedules/:id`

Returns `{ "ok": true, "schedule": {...} }` or `404`.

### `PATCH /api/v1/schedules/:id`

Body may include `label`, `max_fires` (integer or `null`), `status` (`active` or `paused`), `topic` (non-empty string), and `model` (non-empty string ≤100 chars, or `null` to clear it). Setting `max_fires` at or below the current `fire_count` completes the schedule. `400` for a completed or cancelled schedule or an empty body. Returns the updated row.

### `DELETE /api/v1/schedules/:id`

Marks the schedule `cancelled`. `404` if unknown, completed, or already cancelled.

## Model overrides

Agent-wide and global runtime model overrides, shared by `cc-headless` and `cc-pool`. See [CC_HEADLESS_ADAPTER.md](CC_HEADLESS_ADAPTER.md#runtime-model-overrides) for resolution order. `agent_id` values are the full recipient ID, for example `agent:claude`. A job's own model lives on its schedule (`model` field) instead — see [SCHEDULING.md](SCHEDULING.md).

### `POST /api/v1/model-overrides`

Body `{ "model": string, "agent_id"?: string }`. Omit `agent_id` for a global override. Upserts on the agent (or global) scope. Returns `201 { "ok": true, "id", "override": {...} }`; `400` without `model`; `400` if `schedule_id` is given, pointing at the schedule's `model` field instead.

### `GET /api/v1/model-overrides`

Returns `{ "ok": true, "overrides": [...], "count": n }`, agent-scoped rows first (newest `updated_at` first), then the global row.

### `DELETE /api/v1/model-overrides`

Query `agent_id` deletes that agent's override; `scope=global` deletes the global override; `all=true` deletes everything. `400` when none of these is given. Returns `{ "ok": true, "deleted_count": n, "message" }`.
