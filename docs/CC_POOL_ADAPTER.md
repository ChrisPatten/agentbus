# cc-pool adapter

`cc-pool` runs a pool of tmux panes, each an interactive `claude` session paired with its own `cc.ts` MCP process, leased to a conversation on demand by `PoolManager` (`src/pool/`). It sits between the two other Claude Code adapters: [`claude-code`](CC_ADAPTER.md) gives you one persistent interactive session that every routed conversation shares, and [`cc-headless`](CC_HEADLESS_ADAPTER.md) gives every conversation its own Claude session but only as non-interactive `claude -p` batches. Reach for `cc-pool` when you want `cc-headless`'s per-conversation isolation — a separate session per contact, channel, or thread — but still need a real session you can attach to, watch, or type into by hand. See [Choosing an adapter](CC_ADAPTER.md#choosing-an-adapter) for the full comparison, and [RUNTIME_CAPABILITIES.md](RUNTIME_CAPABILITIES.md) for the capability matrix and the pane-lease live check.

## Architecture

Message delivery never goes through an adapter's `send()` method — `cc-pool` has no `AdapterInstance` and is not registered in the `AdapterRegistry`. Delivery is the same pending/ack polling convention every agent runtime in AgentBus already uses: `queue.enqueue()` with a `recipient` string, picked up by whichever process polls `GET /api/v1/messages/pending?agent=<that string>`. The only thing `cc-pool` adds is a pipeline stage, `pool-route-resolve` (slot 72, between `route-resolve` at 70 and `transcript-log` at 80), that decides which concrete pane's agent id that string should be, on every inbound message, before the existing enqueue path runs completely unchanged.

```
inbound message  (Telegram, email, ...)
        │
        ▼
Stage 70   route-resolve
        │    route = { adapterId: cc-pool, recipientId: agent:peggy }
        ▼
Stage 72   pool-route-resolve   ← pipeline stage, not an adapter — no send() anywhere in this path
        │    PoolManager.resolveRoute(conversationId):
        │      LeaseStore.acquire()  →  reuse | bound | grow | evict | exhausted
        │      bound/grow/evict      →  launch or --resume the pane's claude session
        │    rewrites route.recipientId  →  agent:peggy-pool-2
        ▼
Stage 80   transcript-log, then the normal fan-out loop
        │    queue.enqueue({ recipient: 'agent:peggy-pool-2', ... })
        ▼
pane 2's cc.ts polls  GET /api/v1/messages/pending?agent=peggy-pool-2
        │
        ▼
notifications/claude/channel  →  wakes the interactive session
        │
        ▼
agent calls reply()  →  normal outbound path  →  Telegram, email, ...
```

If a route's `recipientId` doesn't match any configured pool, `pool-route-resolve` logs an error and leaves the route untouched — the message is enqueued under an id nothing polls, rather than silently dropped or crashing the pipeline (the stage is registered with `critical: false` for the same reason: a bug here must not take down transcript logging or delivery to other route targets, such as an `also_notify` entry).

tmux `send-keys` is used only for pane lifecycle — the launch command, `/clear`, and `Ctrl-C` — never to deliver message text. No user-authored content is ever typed into a pane, so there's no shell-escaping or prompt-injection surface from a conversation's own messages.

## Configuration reference

Every field of `adapters.cc-pool`:

| Field | Type | Default | Description |
|---|---|---|---|
| `agent_id` | string | required | Logical agent id for the pool. Routes target `recipientId: agent:<agent_id>`. Each pane gets its own derived id, `<agent_id>-pool-<n>`. |
| `tmux_session` | string | required | tmux session name holding this pool's panes — one tmux window per pane. |
| `panes` | number | `2` | Number of panes created at startup. |
| `growth` | `fixed` \| `dynamic` | `fixed` | `fixed` keeps exactly `panes` panes for the pool's lifetime. `dynamic` starts at `panes` and grows on demand up to `max_panes`. |
| `max_panes` | number | = `panes` | Upper bound on pane count when `growth: dynamic`. Ignored when `growth: fixed` — setting it below `panes` there fails validation at startup. |
| `claude_bin` | string | required, absolute path | Absolute path to the `claude` CLI binary. Unlike `cc-headless`, there's no default: a bare `claude` typed into a tmux pane resolves through your shell profile, which commonly aliases `claude` to a tmux-wrapping function rather than the CLI itself. |
| `model` | string | unset | The pool's fallback `--model` — the last step of the resolution order in [Model selection](#model-selection) below, used only when no schedule model or override applies. Set it: when unset (and nothing else resolves a model either), the CLI falls back to the `model` in `~/.claude/settings.json`, which `/model` in any interactive session rewrites. bus-core logs a startup warning for a pool with no `model` configured. |
| `working_dir` | string | bus-core cwd | Working directory shared by every pane in the pool. Determines the auto-loaded `CLAUDE.md` hierarchy. |
| `launch_args` | list of strings | `[]` | Extra CLI args appended to every launch/resume invocation. `--dangerously-load-development-channels` (bare, followed by `server:agentbus`, or as `=server:agentbus`) is dropped, since the launcher always adds `--dangerously-load-development-channels server:agentbus` itself (`dedupeDevChannelsArgs` in `src/pool/pane.ts`). The flag with any other channel value is passed through. |
| `poll_interval_ms` | number | `1000` | Poll interval for each pane's `cc.ts` process, passed in the per-pane MCP config as `AGENTBUS_POLL_INTERVAL_MS` (which `cc.ts` prefers over `adapters.claude-code.poll_interval_ms`). Takes effect when a pane's `claude` next starts. |
| `system_prompt` | string | unset | Appended via `--append-system-prompt-file` — it adds to the CLI's default prompt rather than replacing it, unlike `cc-headless`'s required `system_prompt`. Supports the same `{{var}}` templates and `@path` expansion as `cc-headless`. |
| `conversation_models` | list | unset | Per-conversation model rules and `keep_warm` (E95); see [Per-conversation models](#per-conversation-models-and-keep_warm). Each entry: `match` (`channel`, optional `topic`, optional `contact`), `model`, `keep_warm` (default `false`). |
| `lease.idle_evict_ms` | number (ms) | `1800000` (30 min) | Idle time after which a leased pane becomes evictable by a new conversation. |
| `lease.hard_idle_ms` | number (ms) | `21600000` (6 h) | Time since a lease started after which it's proactively released, regardless of activity. |
| `lease.soft_cap_panes` | number | unset (off) | Soft cap on `leased` panes. While more are leased, each one ranked past this many by recent activity is released once idle for `lease.over_cap_idle_ms`. Must be at least 1 and at most the pool's capacity (`max_panes` for `growth: dynamic`, else `panes`); a larger value fails to load. See [Allocation and eviction](#allocation-and-eviction). |
| `lease.over_cap_idle_ms` | number (ms) | `900000` (15 min) | Idle time after which a pane ranked past `lease.soft_cap_panes` is released. Ignored when `soft_cap_panes` is unset. |
| `lease.park_timeout_ms` | number (ms) | `300000` (5 min) | How long a parked message waits for a free pane before it's dead-lettered. |
| `on_evict` | `clear` \| `kill` | `clear` | What happens to a pane on release: type `/clear` (drop context, leave the session running until the pane is next claimed) or send `Ctrl-C` and kill the window. Either way, the next launch starts from a fresh window: a launch reuses a live window only when it's at a shell prompt, and otherwise kills and recreates it. |
| `launch_ack_delay_ms` | number (ms) | `5000` | Deprecated and ignored; accepted so existing configs load. The pane now polls for the `--dangerously-load-development-channels` prompt until it appears, the pane starts polling the bus, or the 30-second launch deadline passes. |
| `launch_ack_max_attempts` | number | `3` | Maximum `Enter` presses to dismiss the ack prompt, once it's confirmed showing, before giving up. |
| `model_confirm_pattern` | string (regex) | `"switch model\?"` | Case-insensitive regex that, together with a numbered `1. Yes, switch to <model>` line, identifies Claude Code's "Switch model?" prompt (see [Model-confirmation prompt](#model-confirmation-prompt)). The pool answers it with the key `1` only. |
| `launch_ack_pattern` | string | `"loading development channels"` | Text matched (case-insensitively) in pane output to detect the ack prompt — the real prompt's header reads "WARNING: Loading development channels". Override if a CLI update rewords it. |
| `pane_env` | map of string to string | `{}` | Extra environment variables set at window-creation time (`tmux new-window -e`). `TERM` and `COLORTERM` are always added on top, unconditionally. |
| `watchdog.enabled` | boolean | `true` | Turns the stall watchdog on or off. |
| `watchdog.observe_only` | boolean | `true` | Reserved for the answer stories. The watchdog never sends keys today, whatever this says. It does not affect alerts. |
| `watchdog.sample_interval_ms` | number (ms) | `30000` | How often the watchdog samples leased panes. |
| `watchdog.stall_after_ms` | number (ms) | `300000` (5 min) | How long unhandled work and a lack of progress must both persist before a pane counts as stalled. |
| `watchdog.alert_contact` | string | unset | Contact a stall alert goes to (`contact:<id>`, or the bare id). Alerts need this and `alert_channel`. |
| `watchdog.alert_channel` | string | unset | Channel the alert is sent on, for example `telegram:<name>`. |
| `watchdog.alert_after_ms` | number (ms) | `900000` (15 min) | How long an unrecognized stall must persist before it is alerted. |
| `watchdog.pattern_alert_after_ms` | number (ms) | `60000` (1 min) | How long a recognized screen (the usage-limit menu) must show before it is recorded and alerted. |
| `watchdog.remind_after_ms` | number (ms) | `21600000` (6 h) | Least time between two alerts about the same stall. |

### Single instance vs. named instances

A single pool:

```yaml
adapters:
  cc-pool:
    agent_id: peggy
    tmux_session: peggy-pool
    panes: 4
    claude_bin: /usr/local/bin/claude
    working_dir: /home/peggy
```

Or a named record, one entry per pool:

```yaml
adapters:
  cc-pool:
    peggy-pool:
      agent_id: peggy
      tmux_session: peggy-pool
      panes: 4
      claude_bin: /usr/local/bin/claude
      working_dir: /home/peggy
    jarvis-pool:
      agent_id: jarvis
      tmux_session: jarvis-pool
      panes: 2
      claude_bin: /usr/local/bin/claude
      working_dir: /home/jarvis
```

`getCcPoolInstances()` (`src/config/schema.ts`) normalizes both forms into the same instance list, the same pattern `cc-headless` and Telegram already use. Validated at startup:

- Instance names must match `^[a-z0-9_-]+$`.
- `agent_id` must be unique across instances — it's the routing target.
- `tmux_session` must be unique across instances — two pools can't share one tmux session.
- `growth: fixed` with an explicit `max_panes` below `panes` fails to load — a fixed pool ignores `max_panes`, so a value below `panes` can only be a mistake.

### Routing

Routing is unchanged in shape — a pool is just another route target:

```yaml
pipeline:
  routes:
    - match: { channel: telegram:peggy }
      target: { adapterId: cc-pool, recipientId: agent:peggy }
```

`recipientId` always names the pool's logical `agent_id`, never a specific pane — `pool-route-resolve` rewrites it to the concrete pane per message.

## Pane lifecycle

Each pane's lease moves through a small state machine, stored per pane in the `pool_leases` table (one row per `pool_id`/`pane_id` pair):

| Transition | Trigger |
|---|---|
| `free` → `launching` | A conversation claims the pane: `LeaseStore.acquire()` bound a free pane, grew a new one, or evicted an idle occupant. The claim is atomic — two conversations can never claim the same pane. |
| `launching` → `leased` | The pane's `claude` session launched, acknowledged the MCP-channel prompt, and its `cc.ts` was confirmed polling. `PoolManager` calls `confirmReady()`. |
| `launching` → `dead` | Launch failed — the ack handshake exhausted `launch_ack_max_attempts`, or readiness wasn't confirmed within 30 seconds. The conversation's message is parked instead. |
| `leased` → `free` | The lease is released: the hard-idle sweep found it past `lease.hard_idle_ms`, or a new conversation's `acquire()` evicted it (least-recently-active, past `lease.idle_evict_ms`). Either way, `on_evict` runs against the pane. |
| `leased`/`draining` → `free` | `reconcileLiveness()` finds the pane's tmux window is gone (a crash) and releases the row. The conversation keeps its Claude session id on `sessions`, so it resumes correctly wherever it's next claimed. It also releases any `launching` row with no in-flight launch (orphaned by a bus-core restart mid-launch; killing its window first) so the conversation's next message launches fresh. Runs once at startup and again on every recurring sweep tick, so a mid-operation crash is caught within one sweep interval, not just at the next bus-core restart. |
| `dead` → `free` | `reconcileLiveness()` also revives every `dead` row it finds, on the same startup-and-recurring cadence: it best-effort kills any lingering window at that pane (a failed launch can leave one partially started) and releases the row back to `free`. A launch failure therefore costs the pool a pane for at most one sweep interval, not permanently. |

`draining` marks a pane that is being cleared and must not be reused yet; `reconcileLiveness()` treats it the same as `leased` for liveness-checking. Only `/clear` uses it (E66): the pane is detached from its conversation (`draining`, no `conversation_id`), cleared or killed per `on_evict`, then freed. Eviction is otherwise immediate. When `acquire()` evicts an idle occupant, the DB claim and the `on_evict` action (`/clear` or kill) both happen right away, not gated on the previous turn finishing. The [outbound lease guard](#allocation-and-eviction) is what actually protects against a reply from that superseded turn landing in the wrong conversation.

### Launch sequence

1. **Ensure the window exists, at a shell prompt.** If the pane's tmux window is already alive and its foreground process (`pane_current_command`) is a shell (a warm restart, or a pane whose `claude` has exited), this step is skipped. If something else is still running there, typically the previous occupant's `claude` after an `on_evict: clear` release (eviction or the hard-idle sweep) or a bus restart, it is stopped first (`C-c`, a short pause, kill the window, the same steps as a `kill` release) and the window is recreated. The shell check strips a login-shell `-` and any directory (`-zsh`, `/bin/zsh`). When tmux reports no foreground command, the window can't be confirmed as a shell either, so it is killed (without the `C-c`) and recreated; otherwise the launch line would be typed into that session as a prompt, and since its `cc.ts` still polls under the same pane agent id, readiness would pass with the wrong session serving the new conversation. Otherwise the tmux session is created if needed, and the window is created with `TERM`, `COLORTERM`, and any `pane_env` set at creation time — tmux can't add environment variables to a window after it exists, and the TUI depends on these being present from the start. After creating a window, the pane waits until the shell's startup output (direnv, rc files) stops changing, up to 10 seconds, before typing anything. The 30-second launch deadline starts after this wait.
2. **Write a per-pane MCP config.** A JSON file is generated — the project's own `.mcp.json` is never edited — that copies in any other MCP servers the project already configures, then overwrites the `agentbus` entry with this pane's own `AGENTBUS_AGENT_ID`. The pane launches with `--mcp-config <file> --strict-mcp-config`, so this generated file, not the project's `.mcp.json`, is authoritative for that pane. Without the copy step, `--strict-mcp-config` would silently drop the project's other servers. The `agentbus` entry starts one node process per pane (`resolveAdapterCommand`, `src/pool/mcp-config.ts`): when bus-core runs from source (tsx, the usual pm2 setup) it is `<bus-core's node> --import <this repo's tsx loader URL> src/adapters/cc.ts`, so the pane runs the same source as the bus with no build to go stale; when bus-core runs from `dist/` it is `<node> dist/adapters/cc.js`, built by the same `tsc` run. The node path is `process.execPath`, falling back to `node` on the pane's PATH if that binary has gone (a Homebrew upgrade under a running bus-core). It used to be `npx tsx`, three resident processes per pane (about 160 MB against about 100 MB now). The file is written at each launch, so a pane already running keeps its old command until its `claude` relaunches.
3. **Send the launch line.** The line first unsets `TMUX` and the per-session markers a parent Claude Code process exports (`CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID`, and others; see `INHERITED_CLAUDE_SESSION_VARS` in `src/pool/pane.ts`), then exports `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`. If bus-core was started from inside a Claude Code session, those markers reach every pane through the tmux server, and `CLAUDE_CODE_CHILD_SESSION` turns transcript saving off. Then comes `claude --session-id <uuid>` (fresh) or `claude --resume <uuid>` (returning), plus `--permission-mode auto`, the generated `--mcp-config`, an optional `--append-system-prompt-file`, `--model <resolved model>` when one resolved (see [Model selection](#model-selection) — never a direct read of the pool's own `model` config field; every launch's model is resolved by `PoolManager` first), and `--dangerously-load-development-channels server:agentbus` — the flag that makes this pane's `cc.ts` act as a channel source at all. With native memory (E67, the default) it also passes `--settings '{"autoMemoryDirectory":"<memory dir>"}'` and unsets `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, so the pane's auto memory loads the pool's memory dir ([AGENT_MEMORY.md](AGENT_MEMORY.md#loading)); when `launch_args` already contain `--settings`, the bus adds none and the operator's settings file must set `autoMemoryDirectory`. `launch_args` is appended last.
4. **Acknowledge the development-channels prompt.** A freshly started session, fresh or resumed, blocks on a confirmation prompt for `--dangerously-load-development-channels` (a real captured example, v2.1.274-276: `WARNING: Loading development channels ... ❯ 1. I am using this for local development / 2. Exit`). The pane polls `capture-pane` output for `launch_ack_pattern` until it appears. It stops waiting when the pane has already started polling the bus (no prompt is coming) or when the launch deadline passes. A slow start can render the prompt well after the launch line is sent, so there is no shorter cutoff. Never press `Enter` blindly: a guess that lands too early looks identical, from `capture-pane`'s point of view, to "already dismissed" (see Troubleshooting below for the bug this caused). Once the prompt is showing, the pane sends `Enter` and rechecks. If the prompt is still showing, it retries on a short backoff, up to `launch_ack_max_attempts` times, before giving up. This phase shares the 30-second launch deadline with step 5.
5. **Confirm readiness.** The pane isn't handed a message until its `cc.ts` has actually polled the bus: `PoolManager` checks `GET /api/v1/agents/<pane agent id>/last-poll` until it reports a poll at or after the launch started, or the 30-second launch timeout elapses. This bound is enforced by wall-clock deadline, not by counting polls — it holds even if an individual `/last-poll` request stalls.

### Session id: durable vs. transient

`--session-id <uuid>` starts a brand-new Claude session with a bus-chosen UUID; `--resume <uuid>` reopens an existing one. `PoolManager` decides which by looking up the conversation's session in the `sessions` table — the same table and the same `claude_session_id` column `cc-headless` already writes.

Two records track a Claude session id, at different lifetimes:

| Record | Column | Lifetime | Cleared |
|---|---|---|---|
| Pane cache | `pool_leases.claude_session_id` | Transient — scoped to the pane's current lease | On every `release()` |
| Conversation record | `sessions.claude_session_id` | Durable — scoped to the conversation | Never, by `cc-pool` |

`pool_leases.claude_session_id` only answers "what's loaded in this pane right now" — it says nothing about whether the conversation itself is new. When a lease resolves with no session id cached in the pane, `PoolManager` still checks `sessions` for that conversation before deciding `--session-id` (nothing found — a genuinely new conversation) versus `--resume` (found — a conversation returning to a pane, possibly a different one than it last used). Before choosing `--resume`, `PoolManager` also checks that Claude still has the transcript (`~/.claude/projects/<cwd-slug>/<id>.jsonl`). `claude --resume` exits immediately with "No conversation found" when it's missing, so the pane would never register and every retry would fail the same way. In that case it logs a warning and launches a fresh `--session-id` instead. Once launch succeeds, the id is written to both places: `pool_leases` for the pool's own hot-path reads, and `sessions.claude_session_id` so cross-cutting consumers (`SessionTracker`, `/clear`, `/cost`) see it too.

## Model selection

Every pane launch — a fresh `bound`/`grow`/`evict` claim, and every `reuse` of an already-leased pane, to detect a change — resolves the model to pass as `--model` from, in order:

1. **The scheduled job's own `model`.** A schedule fired with a `model` set stamps it onto the envelope as `metadata.schedule_model`; `pool-route-resolve` (Stage 72) carries it into `PoolManager.resolveRoute()`. See `docs/SCHEDULING.md`.
1a. **A matching `conversation_models` rule** (E95, logged `source=conversation-rule`). See [below](#per-conversation-models-and-keep_warm).
2. **An agent-scoped override** — `agent:<pool agent_id>` (the pool's logical id, e.g. `agent:peggy`, not a specific pane) in the override store.
3. **A global override.**
4. **The pool's own `model`** (`adapters.cc-pool.<name>.model`).
5. **Nothing** — no `--model` flag at all. The CLI falls back to whatever `model` is set in `~/.claude/settings.json`, and any interactive `/model` typed into ANY Claude session (this pool's or an entirely unrelated one) rewrites that file — so which model a pane actually runs can change for reasons that have nothing to do with this pool's own configuration. bus-core logs a startup warning (`[pool:<id>] No 'model' configured for this pool — ...`) for every configured pool whose `model` is unset, precisely because this fallback is a leak, not a feature.

To set the agent override (step 2) from chat, send `/model` in a chat routed to the pool — for example `/model opus` or `/model haiku 4.5` (see [SLASH_COMMANDS.md](SLASH_COMMANDS.md#model-query--reset--list)). It stores a concrete model ID and, if the chat holds a live pane between turns, switches that pane immediately (typing `/model` into it and answering the prompt, falling back to a relaunch); otherwise the change applies at the next message. New model IDs can be added to `/model`'s catalog under `models.catalog` in `config.yaml`. Overrides (steps 2–3) live in the same store `cc-headless` uses (`src/adapters/model-override-loader.ts`) — see `docs/MCP_TOOLS.md` and [HTTP_API.md](HTTP_API.md#model-overrides) for managing them. The resolved model, and which step produced it, is logged on every launch: `[pool:<id>] launching <pane> model=<m> (source=<s>)`.

### Per-conversation models and keep_warm

`conversation_models` pins one conversation (for example one Telegram forum topic) to its own model without touching anyone else:

```yaml
adapters:
  cc-pool:
    peggy:
      conversation_models:
        - match: { channel: "telegram:peggy:group:-1003977797157", topic: "thread:0a024ae00cb857bb" }  # contact optional
          model: haiku
          keep_warm: true
```

- **Matching.** `channel` is exact; `topic` is exact, and an absent topic equals `general`; `contact` (optional, with or without the `contact:` prefix) is exact. The first matching rule wins.
- **Model.** The string goes through the `/model` catalog (`haiku` becomes the newest non-deprecated Haiku id; a `claude-...` id is used as written). A string that doesn't resolve is logged and the rule is ignored.
- **Order.** The rule outranks agent and global overrides, `/model`, and the pool's `model`; only a schedule's own model beats it. A `/model` typed in a ruled conversation therefore has no lasting effect there. The rule depends only on the message's channel, topic and contact, so the conversation resolves to the same model on every message and a reuse never relaunches it back and forth.
- **keep_warm.** A conversation seated by a `keep_warm: true` rule is skipped when `acquire()` picks an idle pane to evict and when `sweepHardIdle()` releases idle panes, so its pane stays leased between turns. A dead pane is still released by `reconcileLiveness()` and relaunched with `--resume` on the next message; `/clear` and `/pool kill` work as usual.
- **Limits.** A warm pane permanently uses one slot. Warm conversations are capped at `capacity - 1` (`panes`, or `max_panes` for `growth: dynamic`), so at least one pane stays available to everyone else; a rule beyond the cap logs a warning and behaves as `keep_warm: false`. The warm set is held in memory: after a bus restart the conversation is warm again from its next message, and until then its pane is subject to the normal idle sweep. `keep_warm` keeps the lease, not a running turn, so the 30-minute `idle_evict_ms` and 6-hour `hard_idle_ms` timers simply don't apply to it.

**The model is fixed per Claude session, not per message.** `--model` only takes effect at process start (fresh `--session-id`) or resume (`--resume`) — there is no way to change a running session's model mid-turn. `pool_leases.model` (migration 023) records what the pane's *current* session was actually launched with, so a `reuse` can compare against it without re-deriving anything.

**Changing a job's model or an override takes effect on the next message**, even for a conversation whose pane is already leased — decision D2 ("apply at once"):

- If the newly-resolved model differs from `pool_leases.model` for that pane, and the pane is between turns (no unhandled work — the same signal the [stall watchdog](#stall-watchdog) uses, `src/pool/unhandled-work.ts`), the pane is relaunched in place before the message is handed off: released with kill semantics (`Ctrl-C` then kill the window — the same as `on_evict: kill`, regardless of the pool's own `on_evict` setting), then relaunched with `--resume <same session id>` and the new `--model`. This is the same E48 launch path (ack handshake, readiness poll, cold-start "One moment…" placeholder) a fresh `bound`/`grow`/`evict` claim uses — from the outside, a model-switch relaunch looks exactly like any other cold start. `pool_leases.model` is updated once the relaunch confirms ready. A `pool_leases.model` of `NULL` counts as "unknown", not "no model" — it always mismatches a newly-resolved, defined model (covers a lease from before migration 023, or a pane launched before this feature existed), and is relaunched as if switching. The session id to `--resume` is never trusted from `pool_leases.claude_session_id` alone — it falls back to the conversation's durable `sessions.claude_session_id` if that's missing, and only mints (and persists) a brand-new session id, launching fresh instead of resuming, if neither record has one; `--resume`-ing a made-up id fails outright, so this is never gambled on.
- If a turn is in flight (unhandled work exists for the pane), the switch is deferred — the current message is delivered on the current model, unchanged, and bus-core logs that the switch is deferred to the pane's next message. A running turn is never interrupted to change the model.
- Two messages for the same conversation arriving while a relaunch is in progress can't trigger two relaunches or get routed to a different pane: the relaunch first atomically claims the lease row (`leased` -> `launching`, scoped to that exact conversation), the same state a fresh claim already uses — a second concurrent call either loses that claim, or, if it arrives before the claim, matches the row as still-`launching` for this conversation and is treated as a `reuse` rather than being sent to a different free pane. Either way, that second call does **not** return immediately: it *waits* for the first call's release-and-launch (or release-and-relaunch) to actually finish before resolving. Tracking starts the instant the pane is claimed — before its `release()` call runs, not just around the `launch()` call after it — because the danger window is the release itself: the pane's prior occupant (the OLD Claude session being relaunched, or, on an `evict` claim, the displaced conversation's session) is still alive and polling for the entire duration of `release()`, including under `on_evict: clear`, which never kills the process at all. If a losing call returned the pane's id immediately during that window, the caller's very next step — enqueuing the inbound message — could hand it to a session that's either about to be killed (relaunch, or `on_evict: kill`) or about to be reassigned to a different conversation (`on_evict: clear`), acking and losing it either way. Once the wait ends, the row is re-read fresh: a pane that came up `dead` (the launch failed) or moved to a different conversation parks the message instead of addressing it to a pane that isn't ready or isn't this conversation's anymore. The same wait-then-reread also covers a brand-new conversation's very first message racing its own initial `bound`/`grow`/`evict` claim, not just a model-switch relaunch.
- If the relaunch itself fails, the pane is marked `dead` and the message is parked — the same failure path a fresh launch failure takes; `reconcileLiveness()` revives a `dead` pane back to `free` on the next sweep tick.

**Using `/model` inside a pane is not a supported way to switch.** It only rewrites `~/.claude/settings.json` — exactly the leak this feature exists to close — and has no effect on what `PoolManager` resolves or persists to `pool_leases.model` for the next relaunch; a later resolution can silently override it back.

### Model-confirmation prompt

Typing `/model <id>` into a live Claude Code session whose context is cached for the current model shows this prompt (real capture):

```
Switch model?
Your next response will be slower and use more tokens
This conversation is cached for the current model. Switching to Opus 5.5
means the full history gets re-read.
❯ 1. Yes, switch to Opus 5.5
  2. No, go back
```

`/model` in chat calls `PoolManager.applyModelNow()` for the chat's `leased` pane, which keeps the Claude session whenever it can (`PaneLifecycle.switchModelInPane()`):

1. **Only an idle pane.** If a turn is in flight (unhandled work, the same signal the stall watchdog uses) the result is `deferred`: nothing is typed, and the switch happens at the next message through the normal relaunch path. A pane at a shell, one already showing a prompt, or a model id with unexpected characters is never typed into.
2. **Type the command.** `tmux.sendCommand(pane, "/model <id>")`, the same literal-type-plus-Enter helper the pool uses for `/clear`.
3. **Wait, bounded, for the prompt** (10 s, polling `capture-pane`). It counts as present only when the capture matches `model_confirm_pattern` (default `switch model\?`, case-insensitive regex) **and** a numbered `1. Yes, switch to <model>` line is on screen.
4. **Answer it with the key `1`** via `tmux.sendKeys`, only while that match holds; it re-reads the pane and retries up to `launch_ack_max_attempts` presses. The pool never sends `2` or any other key.
5. **Verify** the prompt is gone and the idle composer is back (5 s bound). Then `pool_leases.model` is updated and `/model` replies that the pane was switched in place and the session kept.

If the prompt never appears, will not clear, or the composer does not return, the in-place attempt fails with a plain reason and `applyModelNow()` falls back to the relaunch (kill, then `--resume` on the same Claude session with the new `--model`; see "Model selection"). The reply then says `Relaunched ... (switching in place failed: <reason>)`. The override is saved either way. If the relaunch also fails, `/model` reports the launch error and the next message starts a fresh pane on the new model. A chat with no live pane just gets the new model on its next launch.

**Does a `--model` relaunch show this prompt?** Not expected, though no live capture shows either way. The prompt warns that the *current session's* cache is tied to the old model; a relaunch starts a new process (`--resume` with `--model` at startup), so there is no running session to switch. The launch sequence above documents only the development-channels prompt, and the E53 relaunch path has run with just that ack handler. The same detector therefore stays in the launch path purely as a safety net: any launch carrying `--model` checks the pane on each readiness poll and sends `1` only if the exact prompt (header plus numbered Yes option) is on screen; absent, no key. A prompt that will not clear fails the launch with `Pane launch failed: the model confirmation prompt in <pane> was still showing after N attempt(s) to answer it`.

If a CLI update rewords the prompt, set `model_confirm_pattern` (check with `/pane` or `tmux capture-pane -p`); a pattern that stops matching is safe, because no key is sent and the in-place attempt falls back to a relaunch. `cc-headless` has no pane and is unaffected.

## Allocation and eviction

`LeaseStore.acquire()` resolves every inbound message to a pane in one atomic step, trying each of the following in order:

| Outcome | Condition | What happens |
|---|---|---|
| `reuse` | This conversation already holds a `leased` pane. | The lease is touched (activity timestamp bumped); no launch needed. |
| `bound` | A `free` pane exists. | It's claimed for this conversation and launched. |
| `grow` | No free pane, but `growth: dynamic` and the pool is under `max_panes`. | A new pane row is created and launched — the tmux window itself is created lazily, on this first claim. |
| `evict` | No free or growable pane, but some `leased` pane has been idle past `lease.idle_evict_ms`. | The least-recently-active idle pane is reassigned: its prior occupant is released (`on_evict`), then the new conversation is launched into it. |
| `exhausted` | None of the above. | The message is parked (below) instead of delivered or dropped. |

Eviction always picks the least-recently-active idle pane, never a busy one — a pane with recent activity is not eviction-eligible no matter how long its conversation has existed.

A pool doesn't shrink while `max_panes` stays put. A grown pane that's later released — by the hard-idle sweep or by LRU eviction — becomes an ordinary free pane, indistinguishable from one seeded at startup: its tmux window may be torn down (`on_evict: kill`) and recreated later, but its `pool_leases` row persists, and `acquire()` claims any free row before it looks at the cap. Growth is a ratchet up to `max_panes`, not elastic capacity that gives room back when idle.

**Lowering `max_panes`** (`growth: dynamic` only) does give rows back. `PoolManager.shrinkToCap()` runs at startup (from `ensureStarted()`, right after seeding) and on every sweep tick after the hard-idle sweep: while the pool has more rows than `max_panes`, it removes `free` rows, highest `grow-N` first, then any seeded slot above a lowered `panes`; the seeded `1..panes` slots are never removed. Each chosen row is marked `draining` in one transaction (so nothing can claim it and `reconcileLiveness()` skips it), its tmux window is killed if it has one, and the row is deleted (`LeaseStore.beginPrune()` / `deletePruned()`). If a kill fails the row goes back to `free` and a later pass retries. `leased`, `launching`, `draining` and `dead` rows are never touched: if they alone exceed the cap the pool stays over it until they free up, and the next sweep tick prunes them. Every prune is logged: `[pool:<id>] max_panes=<n>: pruned <k> free pane(s) [<pane> (<agent>), …]; <rows> row(s) left`.

Growth naming survives rows deleted out of order: a new row's pane id is `<pool>:grow-<N>` with `N` one past the highest existing `grow-` suffix, and its agent id (`derivePaneAgentId`) uses an index one past both `panes` and the highest pane index any row's agent id already uses, so it can't collide with a surviving row.

**Hard-idle release** runs independently of new demand: on every sweep tick (60 seconds — a fixed interval, not currently configurable), any `leased` pane idle past `lease.hard_idle_ms` is released, `on_evict` applied, even when no other conversation is waiting for it — so a pool doesn't sit fully leased forever on conversations that trailed off.

**Soft cap** (`lease.soft_cap_panes`, off unless set). In the same sweep tick, right after the hard-idle releases (and before `shrinkToCap()`), `sweepOverSoftCap()` ranks the pool's `leased` panes by `last_activity_at`, most recent first. Each pane ranked past `soft_cap_panes` that has been idle for at least `lease.over_cap_idle_ms` (15 minutes by default) is released through the same path as a hard-idle release: the release hook and its journal wait, the revived-meanwhile check, then `on_evict`. Only `leased` rows are ranked (`launching`, `draining`, `dead` and `free` rows don't count). A `keep_warm` pane counts toward the ranking, since it holds a slot, but is never released. A pane with unhandled work (`getUnhandledSince`, `src/pool/unhandled-work.ts`: a message delivered to it with no turn end since) is mid-turn and is kept however old its `last_activity_at` is; the plain hard-idle release has no such check. Each release is logged with its rank and idle time: `[pool:<id>] soft cap <n>: released <pane> (rank <r> of <leased>, idle <m> min, conversation <id8>)`, and a kept mid-turn pane as `… keeping <pane> (rank <r> of <leased>) — mid-turn`. So with `max_panes: 10` and `soft_cap_panes: 5`, the pool can still grow to 10 under load, but beyond the five most recently active conversations a pane is given back after 15 idle minutes instead of 6 hours.

**The parked queue.** An `exhausted` result doesn't drop the message: it's enqueued to a synthetic per-pool recipient (`agent:<agent_id>__parked`) that nothing polls directly. The same sweep tick that runs hard-idle release also drains this queue — up to 20 messages per tick — retrying `resolveRoute()` for each, with the message's topic, schedule model and background flag, as on first delivery. A message that now resolves to a real pane is re-addressed and delivered there. One still exhausted is re-parked, carrying forward the timestamp of when it was first parked. Once that timestamp is older than `lease.park_timeout_ms`, the message is dead-lettered, and exactly one system notice per conversation — not per message — is sent; later timeouts for the same conversation, within the same process lifetime, don't repeat it.

**Outbound lease guard.** Because eviction reassigns a pane immediately rather than waiting for its current turn to finish, a slow reply from the just-evicted turn could otherwise land after the pane has moved on to a new conversation. `POST /api/v1/messages` guards against this for replies: when a send carries `reply_to` or `metadata.conversation_id` (the `reply` tool sets both), it looks up the sending pane's current lease by its agent id and rejects with `409` if that pane is `leased` to a different conversation. The log line is `[pool-guard] stale sender: sender=<pane> reply_conversation_id=<target> lease_conversation_id=<lease>`.

Proactive sends (`send_message`, `send_email`) carry neither field and are not guarded. A pane leased to one conversation may message another, for example a scheduled-topic pane alerting the user's DM.

## Primary conversations: pending context and shared context (E83)

Main in the Mac app gets two things a plain conversation doesn't: a message sent into it from elsewhere (a scheduled routine) reaches the agent as dated context on its next turn (E69), and an operator's Claude Code session can hand it a hidden note with `share_context` (E82). E83 gives a pool's Telegram DM both. Peggy's 1:1 DM is the Main analogue: one long conversation she comes back to all day.

**Opt in.** List the exact channel under the agent that serves it:

```yaml
agents:
  "agent:peggy":
    pending_context:
      channels: [telegram:peggy]      # her DM; not telegram:pokeclaude, not telegram:peggy:group:*
      # max_items: 10                 # each falls back to adapters.app.pending_context
      # max_chars: 4000
      # context_ttl_ms: 86400000
```

A **primary conversation** (`isPrimaryConversation`, `src/app/main.ts`) is Main plus the `general` conversation of each listed channel. The match is exact: `channelMatches` would let `telegram:peggy` also match `telegram:peggy:group:*` for routing, but a group chat or a `thread:` forum topic is never primary in itself (the one exception is below: a forum topic of a listed bot reads pending context once `share_context` with `topic` has put a note in it). It is not "every Telegram DM" because the same bus carries other bots and Peggy's `email:peggy`, `siri` and `system:peggy` conversations, none of which change unasked. The agent key matches as `agents.<id>.memory` does (bare or `agent:` prefixed). `pipeline.topic_rules` don't apply to a listed channel's DM (`createTopicClassify`): a rule that moved a message to another topic would put it in another conversation, which isn't primary. Idle rotation, the Main activity clock and the idle-teardown exemption stay Main-only; cc-pool already has leases, eviction and hard-idle release.

**`share_context` to a forum topic.** `share_context` with `topic` (a `thread:<hash>` id or captured name; Telegram channels only) writes the hidden note into that topic's conversation, keyed by the bot's derived group channel (`<bot>:group:<chatId>`) and the thread id, the same key inbound messages from the topic use. A forum topic of a listed bot's group reads pending context (`holdsSharedContext`, `src/app/main.ts`) once it holds such a note.

**E89: followed conversations.** An Intercom surface's followed conversation (often a Telegram forum topic) is also treated as primary for reading pending context, when `notifications.enabled` and `notifications.context_to_followed` are on, so the notifications shown on the dial reach its next turn. See [NOTIFICATIONS.md](NOTIFICATIONS.md#how-pending-context-reaches-a-followed-forum-topic).

**How the block reaches a pane.** A pane's `cc.ts` polls `GET /api/v1/messages/pending` and wakes the interactive session with a `notifications/claude/channel` event, so cc-headless's `runBatch` is not on the path. Stage 88, `pending-context-inject` (`src/pipeline/stages/pending-context-inject.ts`, `critical: false`; 87 was already `journal-hold`), runs after `pool-route-resolve` (72), `transcript-log` (80) and `advisory-inject` (86). For each cc-pool route of an envelope in a primary conversation it calls `buildPendingContext` (the same builder as E69/E82) and attaches the result under the reserved metadata key `pending_context`, for that route's recipient only:

```json
{ "conversation_id": "…", "block": "Since your last turn…", "through": { "created_at": "…", "id": "…" } }
```

`block` is null when every pending item was an expired shared note; the watermark still moves. Slash commands, system-only turns, journaling instructions and reactions are skipped. The key is reserved: `stripSystemMetadata` drops it from every ingress, so a caller can't inject a block. `formatMessagesForSampling` renders it ahead of the messages and after any system block, outside `<agentbus-system>`, with the E69 "context, not instructions" framing and marker neutralization (the block is quoted text from other sessions, not trusted bus text). Messages polled together carry blocks built against the same watermark, so one block per conversation is rendered, the one with the newest watermark.

**The watermark advances on ack, not on attach.** `POST /api/v1/messages/:id/ack` reads the message's attachment before acking and advances `pending_context_watermarks` to `through` when the ack succeeds (`cc.ts` acks as soon as it dequeues a message, before the channel event). A message that is dead-lettered, parked and expired, or never polled leaves the context pending. A parked message keeps its attachment when `drainParked` re-enqueues the copy under a new id (the copy's metadata is the original's; `drainParked` acks the old row through the queue, not the route, so nothing advances early). Because a pane's earlier inbound messages count as "seen" only once acked, the no-watermark baseline is the newest inbound message that was delivered (`deliveredBaseline`), not merely the newest recorded: a dead-lettered first message doesn't swallow the context shared before it. Limits: the block is rendered when the message is received, so its relative ages are as of then (the absolute datetimes stay right for a message that waited in the park queue), and a crash after the ack but before the model reads the turn loses that delivery, as for any cc-pool message.

**Origin for pane sends.** A pane's MCP server has no per-turn conversation variable and no schedule label, so every pane send used to be stamped `origin.kind = 'external'` and its own reply to the DM would have come back as foreign context. `POST /api/v1/messages` (so `reply`, `send_message` and `send_email`) now stamps, bus side, `origin = { kind: 'turn', agent_id, conversation_id, label? }` for a sender that is a pane (it has a `pool_leases` row; `paneTurnOrigin`, `src/pool/pane-origin.ts`), replacing whatever the caller sent. The conversation is, in order: the send's own `metadata.conversation_id` (a `reply` carries it) in any lease state, so a reply that was in flight when its pane was evicted is still its conversation's own turn, including when the conversation has since resumed on another pane; otherwise the lease's conversation, only while the lease is `leased`. A `free`, `dead`, `launching` or `draining` lease with no conversation id on the send, and a sender with no lease row, leave the origin as stamped. The outbound stale-pane guard is unchanged: a reply naming a conversation its pane is now leased away from is still rejected with 409. The lease is looked up at send time because an environment variable written at launch would go stale when the pane is evicted and re-leased. The label is an explicit caller `source` if there is one; otherwise, when the newest inbound message of that conversation is a scheduled fire, the schedule's name by the rule cc-headless applies through `AGENTBUS_SOURCE_LABEL` (`scheduleLabelFromMetadata`, `src/core/origin.ts`: `schedule_label`, else a config-style `schedule_id`, else `scheduled job <id8>`), so a routine's send into the DM reads "Morning scan". If a person wrote in that conversation after the schedule fired, the pane is no longer running the routine and no schedule label is used. So Peggy's replies and proactive sends from the DM pane are never injected back, while a send from a pane leased to another conversation (a scheduled-topic pane messaging the DM) is.

**Where a send into the DM is logged.** `DeliveryWorker` resolves the conversation of an outbound send from the newest `conversation_registry` row for the contact and channel (for the app, from the topic). For a channel listed in `pending_context.channels` it now resolves topic `general` when the send has no topic or `general` (`DeliveryWorkerDeps.primaryChannels`), so a forum-topic or other registry row seen more recently can't take the routine's message away from the DM. Other channels and thread topics behave as before. A send into a DM with no open session isn't logged (existing behavior of `resolveConversationForOutbound`), so it is not delivered as context later.

**`share_context` into the DM.** Pass `channel: "telegram:peggy"` ([MCP_TOOLS.md](MCP_TOOLS.md#share_context)). The bus resolves the owning agent through `pipeline.routes` for the contact and channel, and refuses a channel that is not listed in `pending_context.channels`, one with no route, one served by a runtime that doesn't read pending context (only cc-headless and cc-pool do), and for a Telegram channel a bot that isn't configured or a contact with no `contacts.<id>.platforms.telegram` identity (the rule the Telegram adapter uses to treat a contact as its own: every bot serves each contact that has a Telegram `userId`). The hidden row attaches to the DM's newest session row, open or ended. A DM with no session row gets a **placeholder**: the conversation registry row and an open session with no `claude_session_id`, no messages (`message_count` 0) and `agent_id` the pool's logical id (`ensurePrimarySession`). `PoolManager.resolveRoute` reads that open row as `priorRow` with no session id, so the first real message launches a fresh `--session-id` (not a resume) and stores it on the placeholder; `SessionTracker.closeIdleSessions` skips a message-less row in a listed channel, which it would otherwise close like any legacy session. A call from the pane leased to the target conversation is rejected (409), since `POST /api/v1/context` stamps the sender's pane origin the same way. The note is hidden from the transcript API, search and every other app-facing read, and journaling windows and prompts keep it ([JOURNALING.md](JOURNALING.md#shared-context)).

**Reaching a remote bus.** A tools-only `cc.ts` builds its base URL as `http://127.0.0.1:<http_port>`. `AGENTBUS_URL` (the variable the hook scripts already use) overrides it, so a Claude Code session on another machine can call `share_context` against Peggy's bus. With the override set the token comes only from the environment, by the hook scripts' convention: `AGENTBUS_BUS_TOKEN`, else `AGENTBUS_TOKEN`, else the first line of `AGENTBUS_TOKEN_FILE`. The loaded config's `bus.auth_token` belongs to the local bus and is never sent to the remote host, and the token is attached only to requests under the configured URL (`withBusToken`). Unset, behavior is unchanged: `bus.auth_token`, else `AGENTBUS_BUS_TOKEN`. The bus serves plain HTTP, so reach a remote bus through an SSH tunnel or an HTTPS proxy, not across an open network. A bus bound to the LAN with no `bus.auth_token` accepts anything that can reach it: set a token before pointing remote sessions at it.

**Config rollout (Peggy).** Her bus runs on BobaFett, separate from any local bus: deploy a build with E82 and E83 there, then add `agents."agent:peggy".pending_context.channels: [telegram:peggy]`. Routes on `telegram:peggy` already target her pool. The abandoned `context:user` route plays no part.

**Not verified live.** The attached block's rendering in a real pane (where the channel turn shows leading text and whether the model reads it), whether `UserPromptSubmit` fires on a channel-injected turn, and what `/clear` and resume do to context injected earlier all need the spike on a real pool; see `_bmad-output/epics/E83-telegram-dm-primary-conversation-cc-pool.md`.

## Session-tracker interaction

Writing `sessions.claude_session_id` for a pool-owned session — rather than leaving it `NULL` — is deliberate, not incidental. That column doubles as a flag `SessionTracker` reads two ways:

- It opts the session **out of** `SessionTracker.closeIdleSessions()`'s legacy idle-close path, which only ever considers sessions where `claude_session_id IS NULL` (E83: and also skips the message-less placeholder `share_context` creates for a listed primary channel). Idle handling for a pool session is `cc-pool`'s own job — the hard-idle sweep and LRU eviction above — not the generic session-closer's.
- Since E66 it is also how the journaling engine and the journal hook find a pool session: `POST /api/v1/journal/events` resolves the hook's Claude session id to the bus session through it.

**Journaling (E66).** Pool sessions journal through the shared journaling engine ([JOURNALING.md](JOURNALING.md)). A pane session belongs to the pool's logical agent, so configure `agents.<pool agent id>.journaling`; the default chain `[system-message, cc-headless, script]` fits a pool.

- **Journalers.** `system-message` asks the pane's live agent to journal (it must be idle, and its pane still leased to the conversation); while it runs the conversation's new messages wait and the pane can't send. `cc-headless` runs `claude -p --resume <claude_session_id> --fork-session` in the pool's `working_dir`, so it works after the pane is gone and never touches the pane's own transcript. `script` needs nothing from the pane.
- **Triggers.** Pause, ceiling, LRU eviction (`evict`), hard-idle release (`release`), `/clear`, and the harness hooks (`turn-ended`, `pre-compact`, `clear`, `session-end`).
- **Hard-idle release waits for the journal; eviction doesn't.** `PoolManager.setReleaseHook()` runs before a pane is cleared or killed, and the bus's hook waits for the conversation's journal run, bounded by the journaling timeout (the larger of `timeout_ms` and `system-message.timeout_ms`). On **hard-idle release** the pane is still leased to the conversation, so `system-message` can run; if the conversation comes back while the hook waits (a new human message, or messages queued for the pane), the pane is kept. On **LRU eviction** the lease has already moved to the incoming conversation, so `system-message` can't run anyway: the hook fires the `evict` trigger without waiting (post-E66 decision, 2026-10-06), the pane is released and relaunched for the incoming conversation at once, and the journal runs in the background from the transcript on disk (`cc-headless` with `--fork-session`, or `script`). Eviction no longer parks the incoming message.
- **`/clear`** closes the bus session, fires the `clear` trigger, then detaches the conversation's pane at once (the next message gets a fresh pane and a fresh Claude session) and clears or kills it per `on_evict` in the background. The journal run reads the closed session's transcript on disk, which `/clear` doesn't remove.

## Observability

### Live tool-call status stream

> **E79:** by default the line the hook posts is a short fixed phrase ("Checking the calendar"), not the tool name and arguments described below, and the agent can set its own with the `status` MCP tool. Phrases come from `scripts/hooks/tool-status-phrases.json` next to the hook (resolved through the symlink; override with `AGENTBUS_TOOL_STATUS_PHRASES`) and are read with jq; the hook's `PostToolUse` branch recognises `mcp__agentbus__status`, posts its sanitised text, and, via an `agent-status-<session>` flag in the hook's state dir, suppresses fixed phrases until the next `UserPromptSubmit` (turn-long stickiness). Set `AGENTBUS_TOOL_STATUS_MODE=raw` in the pane environment (`pane_env`) to restore the raw lines; keep it in step with `tool_status.mode` for cc-headless. The hook needs `jq` and `python3` on the pane's PATH, as before. Details: [TELEGRAM_ADAPTER.md](TELEGRAM_ADAPTER.md#live-tool-call-status-stream) item 11.

`cc-headless` gets the typing indicator and live tool-call status stream (E29) for free by parsing its spawned `claude -p` process's own stdout stream — see [TELEGRAM_ADAPTER.md#live-tool-call-status-stream](TELEGRAM_ADAPTER.md#live-tool-call-status-stream). A pool pane has no equivalent: it's a normal interactive `claude` process talking to bus-core over MCP, so bus-core only ever sees calls to the small set of MCP tools it itself exposes, not the pane's other tool calls.

[`scripts/hooks/agentbus_tool_status_hook.sh`](../scripts/hooks/agentbus_tool_status_hook.sh) closes that gap from the other side: it's a Claude Code hook, wired into the pane's *own* project as both a `UserPromptSubmit` and `PostToolUse` hook (same script, branches on `hook_event_name`), calling the same adapter-agnostic `POST /api/v1/adapters/:id/typing` and `/tool-status` endpoints `cc-headless` uses. `UserPromptSubmit` regex-parses the `sender`/`channel`/`topic` triple back out of the rendered `New message from ... via ... (topic: ...)` prompt text (`cc.ts`'s `formatMessagesForSampling` — see [CC_ADAPTER.md#message-format](CC_ADAPTER.md#message-format)) and caches it per-session; `PostToolUse` reads that cache and posts a short summary of the tool that just ran, until a `reply`/`send_message` call marks the turn delivered.

This script lives here because it's AgentBus functionality, but it *runs* inside a separate Claude Code project — the pane's own working directory (e.g. `peggy-claude-code`), not bus-core. Deploy it by symlinking `scripts/hooks/agentbus_tool_status_hook.sh` from that project's own `scripts/hooks/` into this file, and registering it in that project's `.claude/settings.json` under both `UserPromptSubmit` and `PostToolUse`. `STATE_DIR` inside the script is a hardcoded per-deployment constant (one deployment == one agent's project dir with its own symlink) — a second pool agent reusing this script needs its own copy of the registration pointing at a distinct `STATE_DIR`.

**Version-skew gotcha (bit us 2026-09-20):** a pool pane's `cc.ts` subprocess is spawned once, at pane launch, and never restarts on its own — it keeps running whatever `agentbus` source existed at that moment for as long as the pane stays alive, which for a long-lived pooled pane can be days. When `cc.ts`'s message format changed to add the `(topic: ...)` segment (commit `4340adf`), panes already running from before that commit kept emitting the old format indefinitely. The hook's regex must tolerate every message-format version any currently-running pane might still be emitting, not just the latest — it cannot assume a pane's `cc.ts` is current just because the repo is. The shipped regex treats `(topic: ...)` as optional for exactly this reason (falls back to `general`, matching pre-fix behavior) rather than requiring it.

### Cold-start placeholder

The hooks above only cover a pane that's already alive. A `bound`/`grow`/`evict` resolution (see [Allocation and eviction](#allocation-and-eviction)) is a genuine cold start: `resolveRoute()` blocks on the full [launch sequence](#launch-sequence) — the ack handshake and readiness poll, up to the 30s launch timeout — before the message is even delivered to the pane, and until it is, nothing has run the tool-status hook's `UserPromptSubmit` branch yet. Before this, the user saw nothing at all during that wait.

`PoolManager.resolveRoute()` (`src/pool/pool-manager.ts`) now covers this itself: right before calling `paneLauncher.launch()` for any non-`reuse` outcome, it fires a fire-and-forget `POST /api/v1/adapters/:channel/tool-status` with `{ contact_id, text: "One moment…", topic, placeholder: true }` — the same endpoint and adapter capability check (`capabilities.toolStatus`) as a real tool-status line, just with `placeholder: true` set. `reuse` never fires it — a reused pane has no launch latency to cover. Scheduler-fired (background) messages, marked `metadata.scheduled`, never fire it either: the placeholder only appears when a user message triggers the cold start.

On the adapter side (`TelegramAdapter.appendToolCallLine`, `src/adapters/telegram.ts`), a draft created from a `placeholder: true` call is marked as such (`DraftState.placeholder`). The *next* line posted for that same chat/topic — whether a real tool-status line from the pane's own hook, or the final reply overwriting the draft outright if no tool call happened at all — replaces the placeholder's `lines` instead of appending to it, so "One moment…" never lingers as a permanent first line once anything real has happened. Only Telegram implements `reportToolCall`/`capabilities.toolStatus` today (see [TELEGRAM_ADAPTER.md#live-tool-call-status-stream](TELEGRAM_ADAPTER.md#live-tool-call-status-stream)), so this is currently Telegram-only, same as the rest of the live tool-call status stream — other channels see no behavior change.

### `/pool` command

`/pool [pool-agent-id]` renders pane leases and parked-queue depth as text, from any connected channel:

```
/pool
-> Pool peggy (agent:peggy) — 2 panes
     peggy-pool-1: leased  conv=a3f9c21e  model=claude-sonnet-5  idle=12s
     peggy-pool-2: free
     parked: 1 (oldest 42s)
```

The pane serving the conversation you ran the command in is marked `◀ this chat`. `/pool kill` kills that pane's window (see [SLASH_COMMANDS.md](SLASH_COMMANDS.md#pool-pool-agent-id)). An optional argument narrows the output to one pool, matched against either the bare or `agent:`-prefixed form of its logical agent id. `/status` also gets a one-line summary per configured pool (`pool peggy: 3/4 leased, 1 parked`), omitted entirely on a deployment with no `cc-pool` instances configured.

### `/pane` command

`/pane [n|all]` sends a PNG of the visible tmux screen of one or more panes, for diagnosing a stuck pane without attaching. With no argument it snapshots the pane leased to the caller's conversation, or every pane if there is none.

The capture reads the pane ids from `pool_leases` and runs `tmux capture-pane -p -e` (visible screen, with ANSI colors) plus `list-panes -F '#{pane_width} #{pane_height}'` for the real size, through an injected `TmuxExec` (`captureScreen()` in `src/pool/tmux.ts`). The session name comes from each pool's `tmux_session` config, never a hardcoded value. `src/pool/pane-render.ts` renders the capture to SVG and rasterizes it with `@resvg/resvg-js`. The image size is `cols` x `rows` of the pane, capped at 400 x 150 cells.

The captioned image shows pane id, lease state (`leased` reads as `bound`), conversation, resolved model, and capture time. The capture body is never logged. See [SLASH_COMMANDS.md#pane-nall](SLASH_COMMANDS.md#pane-nall) for usage, errors, and the plain-text fallback for channels that can't show images.

The renderer needs a monospace font. It looks for Menlo, DejaVu Sans Mono, Liberation Mono, or Consolas among the system fonts. On a Linux host, install one (for example `fonts-dejavu-core`), or the text won't render.

### `/rc` command

`/rc [n]` sends `/remote-control` plus Enter to a pane through the tmux controller (`sendCommand`), using the pane id from `pool_leases`. It targets the caller's leased pane, or pane index `n`, and refuses panes that aren't `leased` or `free`. See [SLASH_COMMANDS.md#rc-n](SLASH_COMMANDS.md#rc-n).

### `/keys` command

`/keys [@n] <key> [key...]` runs `tmux send-keys -t <pane> -- <keys>` against the caller's leased pane, or pane index `n`, and replies with a pane snapshot. It reaches any pane that isn't `dead`. See [SLASH_COMMANDS.md#keys-n-key-key](SLASH_COMMANDS.md#keys-n-key-key).

### Forwarded slash commands

A pane receives messages as MCP channel notifications, which Claude Code doesn't parse as slash commands. So `//name`, or a `/name` the bus doesn't define, is typed into the conversation's leased pane with `sendCommand`, and the reply is a snapshot of the pane taken 1.5 s later (`createPoolForwarder` in `src/commands/provider-forward.ts`). Nothing is typed when the conversation has no leased pane, when the pane shows a permission dialog, or when the command spans several lines. See [SLASH_COMMANDS.md#provider-commands](SLASH_COMMANDS.md#provider-commands).

### `GET /api/v1/pool`

The same data as JSON, optionally filtered with `?pool=<agent id>`:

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

With no `cc-pool` instances configured, both return an empty result (`{ "ok": true, "pools": [] }`) rather than an error. An unmatched `?pool=` filter returns `404`. See [HTTP_API.md#pool](HTTP_API.md#pool) and [SLASH_COMMANDS.md#pool-pool-agent-id](SLASH_COMMANDS.md#pool-pool-agent-id) for the full reference.

### `POST /api/v1/pool/:agentId/turn-ended`

`last_activity_at` above is otherwise only bumped when a message is routed **in** to a pane (`acquire()`'s `reuse` branch) — never when the pane's own turn actually finishes. A long turn or extended thinking time can therefore look idle well before it is. This endpoint is a real-time correction, meant to be fed by a native Claude Code `Stop` hook (fires after every assistant turn) configured on the pane's `claude` process:

```json
{ "session_id": "b7e1..." }
```

`:agentId` is the pool's bare agent id (e.g. `peggy`). The endpoint looks up the pane whose `claude_session_id` matches `session_id` and calls `leaseStore.markTurnEnded()` on it. Fire-and-forget, like `/typing` and `/tool-status`: always `200 { "ok": true }`, silently a no-op if the pool or a matching pane isn't found. It does not decide journal-worthiness or run any journaling turn.

Since E66, [`scripts/hooks/agentbus_stop_hook.sh`](../scripts/hooks/agentbus_stop_hook.sh) posts to `POST /api/v1/journal/events` with `event: "turn-ended"` instead. That endpoint marks the same pane's turn ended (found by Claude session id, with no hardcoded `POOL_AGENT_ID`, and before the bus session or its agent is resolved, so a session row with no `agent_id` still counts) and also re-anchors the journaling pause timer. This route stays for existing installs. New installs can register the generic [`agentbus_journal_hook.sh`](../scripts/hooks/agentbus_journal_hook.sh) for `Stop`, `PreCompact` and `SessionEnd`; see [JOURNALING.md](JOURNALING.md#harness-events-and-hooks). Both hooks send `X-Bus-Token` from `AGENTBUS_BUS_TOKEN` (exported into every pane; the older `AGENTBUS_TOKEN` and `AGENTBUS_TOKEN_FILE` also work) through curl's stdin, and read the bus address from `AGENTBUS_URL`.

### Hooks and `bus.auth_token`

Every HTTP hook (`agentbus_approval_hook.sh`, `agentbus_tool_status_hook.sh`, `agentbus_stop_hook.sh`, `agentbus_journal_hook.sh`, `agentbus_recent_memory_hook.sh`) follows one convention: the bus address comes from `AGENTBUS_URL` (default `http://127.0.0.1:3000`), and the token from `AGENTBUS_BUS_TOKEN`, else the older `AGENTBUS_TOKEN`, else the first line of `AGENTBUS_TOKEN_FILE`. When a token is found the hook sends `X-Bus-Token`, passing it to `curl` on stdin (`-K -`) so it stays out of the process list. With `bus.auth_token` configured, `PaneLifecycle` adds `AGENTBUS_BUS_TOKEN` to every pane window it creates (below `pane_env`, which can override it), so the pane's `claude`, its `cc.ts` MCP server and its hooks all inherit it. The pool manager's own requests (system notices, tool-status placeholders) and the pane readiness poll send the header too. A window created before the token was configured doesn't have the variable; kill it (or the pool's tmux session) so it is recreated.

### Other pool-pane hooks

[`scripts/hooks/agentbus_precompact_snapshot.sh`](../scripts/hooks/agentbus_precompact_snapshot.sh) is deployed the same way (symlink + `.claude/settings.json` registration, as a `PreCompact` hook), but doesn't call any AgentBus endpoint — it's a Claude-Code-native safety net for a pool agent's own memory system: Claude Code's auto-compaction can discard transcript content before it's ever journaled, so this hook snapshots the last 500 lines of the about-to-be-compacted transcript to `memory/precompact-snapshots/` and leaves one pointer line in that day's journal file. It lives alongside the other pool-pane hooks for consistency, not because it's part of the HTTP API surface documented above. **Deprecated (E66):** the generic journal hook supersedes it: it snapshots on `PreCompact` and `/clear` and registers the snapshot with the bus, so the next journal run reads it. The script stays for installs that rely on its pointer line and will be removed later.

### What "enqueued" and "delivered" do — and don't — guarantee for a pooled route

`POST /api/v1/inbound` (and every other inbound entry point) fully `await`s the pipeline, including `pool-route-resolve`, before responding — so `{"ok":true,"enqueued_count":1}` genuinely means Stage 72 finished resolving a route and Stage 80's fan-out enqueue succeeded. What it does **not** tell you is which of `reuse`/`bound`/`grow`/`evict`/`exhausted` that resolution landed on. A `bound`/`grow`/`evict` result blocks the response on the full pane `launch()` (ack handshake + readiness poll, up to the 30s launch timeout) before it can return — so if you see an immediate, fast response for a message on a pool that's currently mid-launch (a pane in `launching` state in `/pool`), that response is for a message that hit the `exhausted` branch and was parked; it did **not** wait on, and says nothing about the outcome of, whatever launch is already in flight for that pool. Check `/pool`'s per-pane `state` (or `GET /api/v1/pool`), not just an inbound response's `ok`/`enqueued_count`, to know whether a pool is actually able to seat a conversation right now.

Similarly, `message_queue.status` for a message parked to `agent:<agent_id>__parked` is not a reliable signal of whether that conversation ever actually reached a live pane. The park-queue drain (`PoolManager.drainParked()`, on every sweep tick) retries still-exhausted messages by **re-enqueueing a fresh copy under a new message id** and `ack()`-ing the old row purely to satisfy `ack()`'s "must be `processing`" precondition — `ack()`'s only status transition is `processing → delivered`, there is no dedicated "requeued"/"superseded" status. So a parked message's original row will show `status: "delivered"` after its very first re-park cycle (at most one `sweepIntervalMs`, 60s by default, after it was first parked) even though the conversation is, in current fact, still sitting in the parked queue — just under a different row id. This is expected, not a bug: don't infer "this conversation's message actually reached its agent" from one row's `status` by id alone. To check whether a conversation is genuinely still parked, use `/pool`'s `parked:` count/oldest-age for that pool, or `PoolManager.parkedStatus()`, not a single historical message id.

## Stall watchdog

The watchdog finds leased panes that have stopped making progress, records each as an incident, and has bus-core itself alert you when a stall persists. It presses no keys in a pane: it only reads screens with `capture-pane`.

### When a pane is stalled

A pane always needs to be `leased` with **unhandled work**: a message `cc.ts` acked (delivered, not necessarily handled) with no `Stop`-hook turn-end signal since. Then either of these applies.

| Kind | Conditions | Incident | Alerted after |
|---|---|---|---|
| Known screen | The screen matches a known blocking pattern for `pattern_alert_after_ms`. No unhandled-work age or approval check. | `known_screen`, pattern `usage_limit` | At once (about a minute after it appears) |
| Unrecognized | Unhandled work older than `stall_after_ms`, no progress for as long, and no `pending` approval request for the pane (those belong to [approvals](APPROVALS.md)). | `unknown_blocked` | `alert_after_ms` of unhandled work and no progress |

An idle pane has no unhandled work, so it never matches. An open unrecognized incident whose screen turns into a known one is upgraded in place.

**Progress** means a sample holds a line the previous one did not. Queued channel messages (`←` lines), blank lines and the idle `uncached · /clear to start fresh` hint are ignored, and lines that only scroll away add nothing. Spinners and elapsed timers count, because a moving timer means the pane is alive. Tracking is in memory, so a bus-core restart restarts the clocks.

**The usage-limit pattern** (`src/pool/stall-patterns.ts`) matches either the rate-limit menu ("What do you want to do?", "Stop and wait for limit to reset", ending in "Enter to confirm · Esc to cancel" as the last thing on screen), or a Claude Code notice such as "Automatic continue stopped after repeated usage limit hits" with no newer `⏺` output after it. A conversation that merely quotes the menu does not match. The reset time is quoted exactly as the screen words it, when it shows one.

### Resolution

Only one incident is open per pane. While a known screen is showing, it stays open whatever else moves. Otherwise it resolves as `recovered` when the pane finishes a turn, its unhandled work clears, or it makes progress; a queued message or scrolling never resolves it. It resolves as `released` when the lease ends or moves to another conversation. The screen snapshot stays in the local database.

### Alerts

With `alert_contact` and `alert_channel` set, bus-core sends the alert straight through that channel's platform adapter. No queue, agent, pane or model is involved. It names the pool, pane and conversation (channel and topic, never message text), the cause, how long work has gone unhandled and how many messages are waiting:

```text
AgentBus alert: a Claude pane is stuck.
Pool sam, pane sam-pool:3 (system:sam, topic sched:morning-brief).
Cause: Claude usage limit reached; the pane is waiting at the usage-limit menu. Reset time shown on screen: 5am.
Work unhandled for 2 h 10 min (4 messages waiting).
AgentBus sends no keys to the pane. Check it in tmux.
```

```yaml
adapters:
  cc-pool:
    agent_id: sam
    # ...
    watchdog:
      alert_contact: contact:me
      alert_channel: telegram:sam
```

**One alert per stall episode.** A sent alert is stored as an `alert` action on the incident, so the rule survives restarts. Another alert for the same stall waits `remind_after_ms` and is worded as a reminder. "The same stall" is the same incident, a later incident on the same pane and conversation, and, for the usage limit (which is account-wide), any pane of the pool showing it. An episode ends once its incident is resolved and a turn then completes (on that pane and conversation; for the usage limit, anywhere in the pool). The next stall is alerted at once.

A send the platform refuses, or that takes over 30 seconds, is retried every 2 minutes while the stall lasts. Startup logs a warning when alerts are off or point at an unknown contact or channel.

Turn ends are recorded from the `Stop` hook, which is why the pane project needs that hook registered. A pool that has never reported a turn end gets no alerts for unrecognized stalls (every handled message would look stuck); known screens are still alerted. Migration 020 treats every message acked before it ran as handled, so panes already leased at that migration don't report stalls for old messages.

### Known limits

- **A turn ended by a user interrupt** may not fire the `Stop` hook. The pane then sits at an idle prompt with a delivered message and no recorded turn end, and is alerted after `alert_after_ms`. A turn-end post lost while bus-core was down looks the same. The next completed turn clears it.
- **A frozen turn with a moving timer** counts as progress and is not detected.
- **Release is not blocked.** A stalled pane can still be evicted or hard-idle released, which loses the messages it had acked. The alert goes out well before `lease.idle_evict_ms` by default.
- **Pattern wording** follows Claude Code's screens. If it changes, the stall is still alerted, as unrecognized.

## Attaching to a pane by hand

Every pane is a normal tmux window — attach the same way you would any tmux session:

```bash
tmux attach -t peggy-pool:1
```

(`<tmux_session>:<window>`, where the window name is the pane's 1-based index within the pool.) Typing into a live pane is fully supported — the bus only touches lease bookkeeping (timestamps, state, which conversation owns the pane) and never reads or depends on what's actually on screen. A human turn in a leased pane is indistinguishable, from the bus's point of view, from the same session responding to a bus-delivered message; it counts as pane activity like anything else. Detach with the usual `Ctrl-b d` — detaching doesn't affect the lease.

## Troubleshooting

| Symptom | Likely cause | What to check |
|---|---|---|
| A pane is frozen on a permission dialog and messages routed to it go unanswered | An interactive permission prompt is waiting for a keypress and nobody is at the terminal. | Whether the `PermissionRequest` hook is registered and the pane relaunched since — see [APPROVALS.md](APPROVALS.md#setup). With it, the pane's contact gets a Telegram message with Approve/Deny buttons. `tmux capture-pane -t <pane> -p` shows the dialog. |
| A pane's UI and its session JSONL stop at an old turn; recent turns vanish after a relaunch. The pane shows `Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker` | bus-core, and the tmux server it spawned, inherited Claude Code session markers from the shell that started it. Builds before the fix passed them to every pane. | `pm2 env <id> \| grep CLAUDE`. Upgrade, then relaunch the panes. To clear the markers from the tmux server too, run `pm2 restart bus-core --update-env` from a plain shell and kill the pool's tmux session. |
| `send_message` from a pool pane fails with `stale sender` although the pane is healthy | Builds before the fix guarded proactive sends too, deriving the target conversation from recipient, channel, and topic. | Upgrade. On a current build only `reply` (or a send with `reply_to`/`metadata.conversation_id`) can hit the guard. |
| A pane receives its own launch line (`unset TMUX … claude --resume <id> …`) as a chat message | Builds before the fix typed the launch line into a window that still had a Claude session running, left there by `on_evict: clear` or a bus restart. | Upgrade. The bus logs `Foreground command is "…", not a shell — recreating the window before launching session <id>` each time it replaces such a window. |
| A pane shows `dead` in `/pool` | Launch failed (ack handshake or readiness timeout). `reconcileLiveness()` revives a `dead` pane back to `free` on the next sweep tick (at most `sweepIntervalMs`, 60 seconds by default), so this should be transient — a pane stuck `dead` for longer than that points at a repeated launch failure, not a one-off. | Pane output around the failure (`tmux capture-pane -t <pane> -p`); whether `launch_ack_pattern` still matches the installed CLI's actual prompt wording (see below); bus-core logs for repeated `[pool:<id>] reconcileLiveness` lines against the same pane, which mean it's failing to launch again each time it's retried. |
| A lease seems stuck past when you'd expect it to idle out | `lease.idle_evict_ms` only makes a pane evictable by a new conversation — it doesn't release anything by itself. Proactive release only happens at `lease.hard_idle_ms`, on the sweep tick. | `/pool`'s `idle=` value against both `lease.idle_evict_ms` and `lease.hard_idle_ms`; whether any new conversation has actually tried to claim a pane, since eviction below the hard-idle ceiling is demand-driven, not time-driven. |
| `/pool` shows a growing `parked` count | Every pane is leased and none are evict-eligible yet. | Whether `panes`/`max_panes` matches expected concurrent-conversation load; whether existing conversations are idling out as expected; raise `growth: dynamic` and `max_panes` if the pool is legitimately undersized. |
| A pane never reaches `leased` | The launch or ack handshake is failing before readiness. | `claude_bin` is an absolute path to the real binary, not a shell alias; `launch_ack_pattern` against the pane's actual prompt text with `tmux capture-pane -t <pane> -p` — a CLI update can reword this prompt, which is exactly why the pattern is configurable rather than hardcoded. Two historical bugs on this exact failure mode, both fixed: (1) an old default `launch_ack_pattern` ("experimental") that never appeared anywhere in the real prompt, and (2) `ackHandshake` blindly sending `Enter` after a fixed delay and treating the pattern's *absence* from `capture-pane` as proof of dismissal — which is indistinguishable from "hasn't rendered yet" when the delay is shorter than the CLI's actual render time (measured ~1.0-1.6s). Either bug leaves the pane sitting at the confirmation screen indefinitely, `cc.ts` never starts, and the readiness poll (step 5) runs out its full 30s and marks the pane `dead`. The current implementation polls `capture-pane` for the pattern to actually appear before ever pressing `Enter` (see step 4 above), so if you still see this on a current build, `tmux capture-pane -t <pane> -p` on the stuck pane is the fastest way to confirm whether the configured `launch_ack_pattern` simply doesn't match your CLI's actual wording. |
| Every message on a `cc-pool` route lands on the same pane forever, regardless of conversation, and bus-core logs "No cc-pool instance configured for recipient" for every message after the first | Historical bug, fixed: `route-resolve.ts` (Stage 70) used to hand out a route target that shared object identity with `config.pipeline.routes[i].target` — the parsed-once config object, not a per-envelope copy. `pool-route-resolve.ts` (Stage 72) assigns the resolved pane id directly onto whatever object it's given, so the first message on the route permanently overwrote the static config's own `recipientId` from the pool's logical id (`agent:peggy`) to that first message's concrete pane (`agent:peggy-pool-1`). Every later message matching the same route rule then failed `pool-route-resolve`'s lookup (keyed by the now-missing logical id) and fell through untouched, pinned to the stale pane. `route-resolve.ts` now copies each route target (and each `also_notify` target) per envelope instead of sharing the config's reference, so this can't happen on a current build. If you see this symptom, check you're not running a build older than this fix. |
| The [live tool-call status stream](#live-tool-call-status-stream) goes completely silent for a pool pane — no typing indicator, no tool-status lines — while `cc-headless` sessions on the same deployment work fine | Historical bug, fixed 2026-09-20: `agentbus_tool_status_hook.sh`'s `UserPromptSubmit` regex required the `(topic: ...)` segment `cc.ts` added in commit `4340adf`. A pool pane's `cc.ts` subprocess only reads the format that existed when the pane was launched and never restarts on its own, so any pane already running from before that commit kept emitting the old, topic-less format indefinitely — against which the tightened regex matched zero messages, so its per-session state file stayed `[]` forever and `PostToolUse` had nothing to report to. The regex now treats `(topic: ...)` as optional (fallback `general`), so it matches both the old and new format regardless of which one a given pane's `cc.ts` happens to be running. | The pane's per-session state file, `/tmp/<STATE_DIR>/route-<claude_session_id>.json` — `[]` after a real inbound message means the `UserPromptSubmit` regex isn't matching that pane's actual prompt text; compare the pane's `cc.ts` process start time (`ps -o lstart -p <pid>`) against the last time the message format changed. |

**Journaling.** See [Session-tracker interaction](#session-tracker-interaction) and [JOURNALING.md](JOURNALING.md). A run that seems stuck holds the conversation's messages for at most `system-message.timeout_ms`; `/journal` shows what is in flight.

## Migrating from a hand-run interactive session

If you're currently running a single persistent tmux session holding one interactive `claude` process, kept alive by a hand-rolled watchdog script or a scheduled job that restarts it on crash, moving to `cc-pool` is a config change, not a rewrite:

1. Add a `cc-pool` block under `adapters`. Set `panes: 1` if you just want to preserve today's single-session behavior with bus-managed lifecycle in place of a hand-rolled one, or a higher number for real concurrency.
2. Point your existing routes at it: `target: { adapterId: cc-pool, recipientId: agent:<your agent_id> }`.
3. Set `claude_bin` to the absolute path of the CLI binary, not whatever your shell's `claude` resolves to. This is a hard requirement, validated at config load, because a tmux-launched pane doesn't source your interactive shell profile.

`cc-pool` takes over launching, resuming, and liveness-checking the pane from here — the same job a watchdog script does, generalized to N panes and made lease-aware.

Retiring your existing watchdog script and whatever schedules it (a launchd plist, a cron entry, a systemd timer) is a manual step you do yourself. AgentBus's code doesn't reach outside its own repository to modify, disable, or unload anything belonging to another project — running both at once against the same tmux session would fight over it, so unload the old job before pointing traffic at the new pool, not after.
