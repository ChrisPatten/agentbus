# AgentBus Backlog

Feature ideas and future work that hasn't been scoped into an epic yet. Promote entries here to a new epic file when prioritized.

## Ideas

### iMessage for the agent (BlueBubbles) → E106 (2026-12-10)
See `_bmad-output/epics/E106-bluebubbles-imessage-adapter.md` and `docs/BLUEBUBBLES_ADAPTER.md`. The agent has its own Apple ID in a macOS VM; known contacts text it directly on `imessage:<agent>`. Built on `feat/e106-bluebubbles-adapter`; supersedes E4. Group chats shipped as E107. Follow-ups: a guarded automatic resend of a send that failed in Messages, reply to the specific chat of the replied-to message, IPv6 in `allowed_source_cidrs`.

### iMessage group chats → E107 (2026-12-10)
See `_bmad-output/epics/E107-imessage-group-chats.md` and `docs/BLUEBUBBLES_ADAPTER.md`, "Group chats and guests". Built on `feat/e107-imessage-groups`. Follow-ups: require a group to have been started by an inviter (spam-group guard), per-topic choice prompts (a prompt now supersedes the contact's other open prompt), slash commands by a non-owner contact inside a group, SMS groups.

### Surface Events: `free` flag (free Moments) (2026-11-23, Chris)
A Moment can be marked `free: true`: shown on the Compact (ring, Day list) but not Busy and no countdown. Small additive change to the E100 Moment model on branch `feat/moment-free` (validator, MCP tool, `docs/SURFACE_API.md`); too small for its own epic. Firmware side is built separately from the contract in the CHANGELOG entry.

### The Compact: replies to notifications → E105 (2026-11-22)
See `_bmad-output/epics/E105-notification-replies.md`. A notification can ask a question; a voice (BOOT push-to-talk with `notification_id`) or choice reply goes into the notification's bound conversation; frozen firmware contract in `docs/NOTIFICATION_REPLIES_CONTRACT.md`; built on `feat/e105-notification-replies`.

### The Compact: Capture (long recordings) → E104 (2026-11-19)
See `_bmad-output/epics/E104-compact-capture.md`. BOOT double-press records; numbered ADPCM chunks with acks and resume; the bus assembles, transcribes and sends a `[capture]` message; built on `feat/compact-capture` and firmware branch `capture`.

### Intercom: agent-authored speech (`speak` tool) and once-per-session voice style guide → E102 (2026-11-09)
See `_bmad-output/epics/E102-intercom-speak-tool.md`. The agent chooses what the Compact says aloud for a push-to-talk message (`speak`), the bus's automatic speech becomes a fallback, and a style-guide file is injected once per agent session; built on `feat/intercom-speak-tool`.

### Surface Events as Moments: weight, consequence, changed, action kind, lifecycle → E100 (2026-11-05)
See `_bmad-output/epics/E100-moment-fields.md`. The bus accepts `weight` (level derived), urgent-only `consequence` and `changed`, and action `kind` (tap or hold), and owns an Event `state` (open, answered, expired, withdrawn, cleared) with ended Events kept as tombstones for the Earlier tray; built on `feat/e100-moment-fields`. Follows the E101 server follow-ons.

### Intercom: Phase (Plum Dusk) web client → promoted to E101 (2026-11-05)
See `_bmad-output/epics/E101-phase-ui-web.md`. A second web client at `/intercom/phase/` renders the Compact's Phase design from `data/intercom/design/plum-dusk/spec.md` for usability testing on the iPhone; built on `feat/e99-phase-ui`. Server follow-ons (Moment weight and consequence fields, agent-job states, undo, voice, device-shown pairing codes) are listed in the epic.

### Approvals flow to the topic that triggered them (backlog 2026-11-03, Chris)
Approval requests (E51 permission prompts from cc-pool panes) should be delivered to the Telegram topic/conversation whose turn triggered them, not to a default or main chat. Check where `src/approvals` currently routes the prompt and carry the originating conversation's channel and topic through the request, falling back to the main DM only when the conversation is unknown (e.g. a scheduled run).

### Intercom: pushes from other sessions carry into the next Intercom turn (backlog 2026-11-01, Chris) — promoted into E89 (S89.6, built 2026-11-01)
Other sessions and automations push items to the device (extends E89 notifications). Every pushed item is also queued as pending context for the Intercom conversation, the way Main's pending context and `share_context` (E69/E82) work, so when Chris next talks back on the dial the Intercom session already knows what was shown ("what was that about?" just works). Needs: push API/tool that targets a surface, the item rendered on the dial, and injection into the followed conversation's next turn with a "shown on the device at HH:MM" label. Likely folds into E89 as a story or becomes its own epic.

### Intercom session delegates heavy work (backlog 2026-11-01, Chris)
The Intercom conversation (Haiku, warm, E95) should stay fast: for anything complicated it starts a background Sonnet agent, tells Chris at once it is working on it (one glance line), and notifies the device when done (E89 attention + reply). Behavioural part can live in the agent's guidance today; the bus part is a reliable "done" notification from a background task to the surface, ideally without a new user turn.

### Per-conversation session-start prompt (backlog 2026-11-01, Chris)
A configurable prompt injected at the start of every new Claude session for a given channel/topic/contact (not only the first message of a brand-new Telegram topic, which is what `create_telegram_topic` context does today). Natural home: a `session_prompt` (or `append_system_prompt`) field on cc-pool `conversation_models` rules (E95), so one rule sets model, warmth and opening instructions for a conversation such as Intercom.

### cc-pool: launch fencing and orphaned tmux server → promoted to E88 (backlog 2026-10-31)
See `_bmad-output/epics/E88-pool-launch-fencing-and-orphan-server.md`. An orphaned `peggy-pool` tmux server's hidden sessions polled as the pane agent ids, ate their messages and faked launch readiness; E88 adds a per-launch token, shell-ready typing, post-start scratch cleanup and orphan-server detection.

### cc-pool: per-conversation model and warm pane → promoted to E95 (backlog 2026-11-01)
See `_bmad-output/epics/E95-pool-conversation-models.md`. The operator's Intercom topic should always run on Haiku and stay warm; `conversation_models` rules pin a model per channel/topic/contact and `keep_warm` exempts the pane from idle eviction.

### Epic-number collision: E94 (noted 2026-11-03)
The label E94 was used for Intercom desk mode (agent status ring, leave-by line; shipped, see the CHANGELOG and `docs/INTERCOM.md`), while this backlog had reserved E94 for the Compact's wake word and voiceprint (entry below). There is no `E94-*.md` epic file. When wake word and voiceprint are scoped, give them a new number (the next free one) rather than E94, and read "E94" in code comments and docs as desk mode. Raised by E96's Risks section.

### Intercom: glanceable surface for Peggy → promoted to E89–E93 (backlog 2026-10-31)
See `_bmad-output/epics/E90-intercom-channel-follow.md`, `E91-intercom-surface.md`, `E89-user-notifications.md`, `E92-intercom-fast-voice.md` and `E93-intercom-iphone-web-prototype.md`. A round 466x466 touch device (the Compact) and, first, an iPhone web app follow Chris's Telegram DM with Peggy: status always, replies only to what the surface sent, short glance lines first. E90 and E91 backend M0 is built; the web app is E93; notifications (E89) and push-to-talk (E92) are scoped but not started. Wake word and voiceprint (originally reserved as E94, a number since used by desk mode; see the collision note above) are planned for the Compact only.

### /stop does nothing on cc-pool → promoted to E85 (backlog 2026-10-29)
See `_bmad-output/epics/E85-stop-command-for-cc-pool.md`. `/stop` only knows cc-headless runners; E85 sends Escape to the conversation's leased pool pane.

### cc-headless: coalesce queued messages into one turn → promoted to E84 (backlog 2026-10-29)
See `_bmad-output/epics/E84-headless-coalesce-queued-turns.md`. Messages sent while a headless turn runs become separate queued turns when they land in different polls; E84 merges them into one turn at turn start.

### Agent status lines → promoted to E79 (backlog 2026-10-27)
See `_bmad-output/epics/E79-agent-status-lines.md`. While an agent works, Telegram showed a draft line of raw tool usage (tool name plus arguments). E79 replaces it with 2-5 word human phrases ("Checking the calendar") from one shared data file, adds a `status` MCP tool so the agent can write its own line, and keeps a `tool_status.mode: raw` switch. Possible follow-up: show the same line in the Mac app channel.
### /pool shows the serving window, and /pool kill → promoted to E80 (backlog 2026-10-27)
See `_bmad-output/epics/E80-pool-current-and-kill.md`. `/pool` marks the pane serving the current chat (`◀ this chat`); `/pool kill` kills that pane regardless of an in-flight turn so the conversation restarts on a fresh window.

### Telegram: multiple-choice buttons from the agent → promoted to E74 (backlog 2026-10-27)
See `_bmad-output/epics/E74-telegram-choice-buttons.md`. Agents can only send plain text, so a multiple-choice question means the user types an answer. The Telegram adapter already renders inline keyboards and handles taps for E51 approvals, but `reply` / `send_message` cannot attach buttons. E74 adds an optional `choices` argument (1-8 labels) that renders as tappable buttons; a tap is injected back as an ordinary `[tapped] <label>` inbound message. Single choice only; multi-select is out of scope.

### ~~Route Pebble ring voice notes to a dedicated Telegram group topic~~ → promoted to E37 (backlog 2026-08-31)
See `_bmad-output/epics/E37-pebble-relay-topic-routing.md`. Turned out smaller than first framed: ring messages already arrive on a distinct `channel: 'pebble'` before the existing Stage 25 channel-relay rule re-submits them onto `telegram:peggy` — no detection mechanism was actually missing. The real gap is that `RelayTargetSchema` has no `topic` field to pin on the re-submitted envelope, and `channel-relay.ts` doesn't forward one. Small, generic fix (2 stories).

### Tools component: script-backed MCP tools + macOS TCC permissions carrier
User writes a script (any language) that optionally accepts parameters and returns output, then declares it in config to expose it as an MCP tool callable by agents. The bus wraps the script, handles invocation, and returns output. Config controls which agents can call which tools (per-tool agent allowlist). Secondary role: act as a long-lived process that holds macOS TCC grants (Calendar, Contacts, Reminders, etc.) so agents can invoke sensitive system operations through it without each needing their own TCC authorization. Needs a spike covering: config schema for tool declarations, parameter passing/output capture, per-agent allowlisting, and TCC entitlement strategy.

### Interrupt in-flight turn on rapid follow-up message; retry with both combined
Today `HeadlessInstance.enqueue()` (`src/adapters/cc-headless.ts:176`) serializes messages per contact via a Promise chain keyed in `this.queues` (a `Map<string, Promise<void>>`, line 162): if message B arrives while message A's `claude -p` turn (spawned in `invokeClaude()`, line 213) is still running, B simply waits its turn — it doesn't start until A's entire turn (tool calls + reply delivery) finishes. Chris wants different behavior: if a subsequent message arrives *before* the current turn's reply has actually been delivered, abort the in-flight turn and retry with a single new turn containing both messages combined as input, rather than processing them as two sequential, context-blind turns.

Real use case this fixes: sending a message, then immediately sending a clarification or correction before the first reply lands (e.g. the "I meant Apple Card stuff" correction pattern already seen in production) currently produces two disjointed replies instead of one turn with full context up front.

Needs a spike covering:
- **Interrupt trigger**: define "reply hasn't been delivered yet" precisely — not just "the `claude -p` child hasn't exited," but "no `reply()`/`send_message()` tool call has completed for this turn." A fixed debounce window is the cheap alternative but would add latency to every single-message turn, not just rapid-fire ones.
- **Abort mechanic**: killing the in-flight child (`child.kill()`) is straightforward, but needs to happen cleanly mid-stream (partial stdout parsing, no corrupted `--resume` session state for the retry). **Update (2026-08-18)**: researched whether the CLI has a lighter-weight "steer" primitive (Chris's typo-correction scenario — separate ask, same underlying mechanism). Findings: (1) today's `invokeClaude()` (cc-headless.ts:265) passes the prompt as a CLI arg and never opens stdin, so there's no live channel into a running turn at all — a prerequisite fix regardless of approach. (2) Switching to `--input-format stream-json` (alongside the `--output-format stream-json` we already use) opens a persistent stdin channel, but per the CLI's own control protocol and a live upstream issue (anthropics/claude-code #41665), there is no non-interrupting steer primitive — a plain user message sent mid-turn over stdin just queues silently until the current turn naturally finishes. To actually cut in requires sending an explicit `{"type":"control_request","request":{"subtype":"interrupt"}}` first, which halts at the next safe point (discarding the in-flight step) and returns a receipt (including `still_queued` — what messages are still pending) — then the new/corrected message goes in. **Conclusion: this is the same feature as the interrupt-and-combine idea above, not a separate lightweight mechanism — no need to design two things.** Recommend implementing the abort mechanic via this documented `interrupt` control request rather than a raw `child.kill()` — it's a clean protocol-level soft-stop with a receipt, instead of a SIGKILL that risks corrupting the stdout stream-json parse mid-message.
- **Side-effect risk**: if the interrupted turn already executed a side-effecting tool call (sent a reminder, wrote a Capital OS transaction, sent an email) before being killed, that isn't undone — worth deciding whether to allow interruption at all once irreversible tool calls have started, or only before the first tool call.
- **Combining messages**: how the retry prompt merges the original message with the follow-up — simple concatenation vs. a structured "message, then a follow-up arrived" framing so the agent doesn't just see them as unrelated instructions.
- **Scope**: per-contact (matching the existing `queues` key) or per-session/topic, given the separate Threaded Mode / DM-topics backlog item above would introduce topic-scoped sessions.

**Note (2026-08-18, Chris)**: a real new wrinkle surfaced while building/testing E29 (live tool-call status stream) — Peggy's turns don't actually end when `reply()`/`send_message()` fires; she keeps working afterward doing her own post-reply memory logging (reading/editing daily files, MEMORY.md, project files). Under the interrupt-and-combine design above, a legitimate next message arriving during that post-reply window would abort an in-flight turn that has *already delivered its real answer* and is just doing housekeeping — not the "still drafting the actual response" case this idea was designed around. Killing that mid-flight risks corrupting/half-writing memory files, and combining the new message with an already-answered turn doesn't make sense the way it does for a genuine pre-reply interruption.

Chris's suggested direction: **don't have interruption logic reach into post-reply memory work at all** — instead, move memory-logging out of the main conversational session entirely, into a separate agent or process that runs after (or independent of) the turn that produces the user-facing reply. That would cleanly separate "the thing that can legitimately be interrupted" (in-progress drafting, pre-reply) from "the thing that should never be interrupted by a new message" (post-reply bookkeeping) — worth folding into the spike's scope alongside the interrupt-trigger/abort-mechanic/side-effect-risk questions already listed above.

**Added benefit, same note**: today's per-contact serialization (`HeadlessInstance.enqueue()`, `this.queues`) doesn't let message B start until message A's *entire* turn finishes — including A's post-reply memory bookkeeping, even though A's actual answer already went out. Offloading memory-logging to a separate agent/process fixes responsiveness too: the main session frees up (and the queue can advance to the next message) as soon as the reply fires, instead of making the next message wait through housekeeping it has no reason to be blocked on.

**Open design question, same note (2026-08-18)**: once memory-logging moves to a separate agent/process, when should it actually fire? Firing it after every single reply is wasteful — most turns have nothing new worth logging. Recommend an idle-debounce: reset a timer on each inbound message, fire the sweep after ~3-5 min of conversation silence, plus a hard ceiling (~20-30 min) so a long uninterrupted back-and-forth still flushes periodically rather than deferring indefinitely. Checked `cc-headless.ts` — sessions already resume via `--resume`, so the full transcript persists independently of when memory files get written; a delayed sweep risks brief staleness, not data loss (`search_transcripts` can always recover the raw material), which makes debouncing low-risk here. Exception: high-stakes items (financial decisions, health/scheduling commitments) should still trigger an immediate out-of-band write rather than waiting on the debounce.

**→ Promoted to E30 (backlog 2026-08-18).** The whole memory-decoupling thread above (post-reply risk, responsiveness fix, debounce/ceiling firing model, high-stakes exception) is now fully specced as its own epic: `_bmad-output/epics/E30-decoupled-memory-logging.md`. This backlog item's remaining scope narrows to the interrupt/steering mechanism itself — E30 is a prerequisite for it, not a duplicate.



### ~~Telegram: live tool-call status stream instead of just a typing indicator~~ → promoted to E29 (backlog 2026-08-18)
See `_bmad-output/epics/E29-telegram-tool-call-status-stream.md`. Chris wants to see the agent's work happening live rather than just a typing indicator — tool-call summaries append as lines to one evolving Telegram message, which gets overwritten by the final answer once delivered. Buildable with zero new `claude` CLI flags: `cc-headless.ts`'s existing `--output-format stream-json` invocation already emits tool-call events, today discarded. Bash/Agent tool calls already carry a human-readable `description` field (zero-synthesis pass-through); other tools get a small per-tool-name template. Explicitly excludes subagent-internal tool calls (one collapsed line per subagent launch, by design) and defers both token-level streaming (`--include-partial-messages`) and thinking-trace surfacing to future work — see the epic's Notes for why.

### Evaluate A2A (Agent-to-Agent) protocol adoption
Research Google's A2A protocol and assess fit for AgentBus: what it offers (agent discovery, task delegation, streaming responses), where it overlaps with current MCP+bus design, and whether to adopt it as a transport/protocol layer, expose an A2A-compatible endpoint, or skip it. Output should be a short spike doc in `_bmad-output/planning-artifacts/`.

### ~~Telegram file/attachment handling is inconsistent~~ → fixed 2026-05-12
All Telegram document types now download and deliver to agents as `file` attachments (rendered as `[File: path — filename]`). Screenshots arrive as photos and were already handled. Video/audio/voice/sticker remain out of scope. See commit `cbb816b`.

### ~~Multi-bot support: run multiple Telegram bots from a single AgentBus instance~~ → implemented 2026-04-16
Named `adapters.telegram` map with per-bot tokens and isolated channels; legacy flat config still works. See commit `6b9415a`.

<!-- Add ideas below. Format: short title, one-line description, optional notes. -->

### ~~Journaling sweep silently disables bus-wide when zero cc-headless instances are configured~~ → promoted to E33 (backlog 2026-08-31)
See `_bmad-output/epics/E33-journaling-sweep-configuration-warning.md`. Confirmed 2026-08-31 during a real 5-day outage (Aug 26–31): `SessionTracker.dispatchJournaling()` (`src/memory/session-tracker.ts:150`) opens with `if (instances.length === 0 || this.journalingRunners.size === 0) return;` — if the `cc-headless` config block is absent (e.g. because the operator swapped to a different Claude Code adapter, as happened here), the *entire* journaling sweep returns immediately on every tick, for every session bus-wide, not just sessions on the missing adapter. There's no warning logged, no partial degradation — it's a silent, all-or-nothing dependency. Verified against the live DB: a session's `last_journaled_at` stayed frozen for 5 days while `last_activity` kept advancing, with no error anywhere. Fix: log a warning (once, not per-tick) when `dispatchJournaling` finds zero configured cc-headless instances but has active headless-managed sessions waiting to be journaled, so an operator swap that inadvertently disables background memory capture is visible instead of silent.

### ~~Expose `topic` on `get_session`/`list_sessions` — no way to look up "what topic is this conversation in"~~ → promoted to E32 (backlog 2026-08-31)
See `_bmad-output/epics/E32-session-topic-exposure.md`. Confirmed 2026-08-31 after a real routing mistake: an agent replying to an inbound message can safely target the right channel/topic via `reply()` (auto-resolves), but there is no way to determine the topic of a conversation independently. Root-caused further while writing the epic: `sessions.conversation_id` and `conversation_registry.id` are always the same value (both stamped from the same pipeline-resolved `ctx.conversationId` in `transcript-log.ts`), so a simple `LEFT JOIN conversation_registry` in the two session HTTP endpoints (matching the existing `LEFT JOIN session_summaries` pattern already there) exposes `topic` for every session — historical and future — with zero migration or backfill needed.

### ~~Tool-call status stream (E29): escape/backtick underscored values before sending to Telegram~~ → promoted to E34 (backlog 2026-08-31)
See `_bmad-output/epics/E34-tool-call-status-markdown-escaping.md`. Confirmed 2026-08-20: `src/adapters/tool-call-summary.ts`'s `formatToolCallSummary()` interpolates raw dynamic values — `file_path` (Read/Edit/Write), Bash/Agent `description`, Grep `pattern`, WebFetch `url`, WebSearch `query`, and the tool `name` itself in the generic fallback — directly into the status line with no escaping. `src/adapters/telegram.ts:516` sends/edits these lines with `parse_mode: 'Markdown'`, where a bare `_` is an emphasis delimiter. Any interpolated value containing an underscore (a snake_case file path, a tool name like `search_transcripts`, a Python module, etc.) risks Telegram either mis-rendering it as italics or outright rejecting the message as malformed Markdown — the latter is already visible in production logs as recurring `Markdown parse error for editMessageText/sendMessage, retrying plain text` lines (`telegram.ts:521`), which currently masks the problem by silently dropping to plain text (losing all formatting) rather than fixing the source. Fix: wrap each interpolated dynamic field in backticks (renders as inline code, exempt from further Markdown parsing) in `tool-call-summary.ts` before it's embedded in a status line — cheaper and more correct than escaping every Markdown special character by hand, and matches how the values are conceptually code/paths anyway.

### ~~`search_transcripts` / transcripts table: capture outbound messages, not just inbound~~ → promoted to E31 (backlog 2026-08-31)
See `_bmad-output/epics/E31-outbound-transcript-logging.md`. Confirmed 2026-08-20 while debugging a scheduled-message channel-routing question: `transcripts` only ever gets `direction: 'inbound'` rows from the normal pipeline (`src/pipeline/stages/transcript-log.ts:122`); the only `direction: 'outbound'` writes anywhere are a narrow slash-command-response special case in `src/http/api.ts`. Root-caused further while writing the epic: `reply`/`send_message`/`send_email` all funnel through the same `POST /api/v1/messages` enqueue endpoint and `DeliveryWorker.deliver()` (`src/core/delivery.ts`) — the right insertion point for outbound logging is there, right after a successful `adapter.send()`, not in each MCP tool individually. Also found `src/memory/summarizer.ts` already branches on `direction === 'inbound'` vs `'[agent]'` — consumers are already outbound-aware, they just never receive any rows today.

### cc-headless / sub-agent auth: per-agent env file configuration
Today every `claude -p` spawn (cc-headless.ts:213) inherits the bus-core process's full `process.env` as-is — auth rides on whatever ambient OAuth/keychain session the operator's machine has, with no per-agent isolation. Dig into supporting a per-agent env file (e.g. `env_file: .env.peggy` on a `cc-headless` instance, or per-agent in the `agents:` block) so an agent can authenticate with its own `ANTHROPIC_API_KEY` or other env vars, separate from AgentBus's own environment or the Claude Code CLI's default OAuth/keychain auth. Relevant context: `--bare` mode (considered and dropped for the sub-agent-spawning epic) requires `ANTHROPIC_API_KEY`/`apiKeyHelper` since it skips OAuth/keychain reads entirely — this backlog item is about giving *any* headless agent or spawned sub-agent that same kind of explicit, isolated auth without forcing `--bare`.

### Email: strip token-heavy noise from forwarded/inbound bodies
Forwarded emails (especially HTML newsletters and receipts) carry a lot of content that costs tokens but adds no signal once converted to text: very long tracking/click-through URLs, `data:` URIs (inline base64 images/fonts), unsubscribe/preference footers, repeated whitespace, and link soup. The inbound path (`resolveInboundText` / `htmlToPlainText` in `src/adapters/email-render.ts`, plus `selectInboundBody`) currently passes the converted text through largely intact. Add a configurable cleanup pass that: truncates or drops long query-string tracking URLs (keep the host/path, strip `?utm_*`/long opaque tokens), removes `data:` URLs entirely, collapses excessive blank lines, and optionally trims known boilerplate footers (unsubscribe blocks). Keep it conservative (never drop the user's note or core forwarded content) and measure token savings on a few real forwards. Consider a per-adapter `inbound_cleanup` config toggle and a max-body-size guard.

### ~~get_transcript MCP tool: fetch full session transcript by ID~~ → promoted to E35 (backlog 2026-08-31)
See `_bmad-output/epics/E35-get-transcript-mcp-tool.md`. Agent can already search transcripts (FTS5) and list/get sessions, but cannot retrieve the full ordered message history for a specific session. Adds a `get_transcript` MCP tool backed by a new `GET /api/v1/sessions/:id/transcript` endpoint that returns all transcript rows for a session in chronological order, mirroring the existing `GET /api/v1/sessions/:id` pattern. Enables the agent to pull full conversation context when a memory reference or `list_sessions` result points to a relevant prior session. Noted as meaningfully more valuable now that E31 (outbound transcript logging) has shipped — a "full transcript" before E31 would have silently been half a conversation.

### ~~Headless Claude Code adapter (per-request `claude -p`)~~ → promoted to E19 (backlog 2026-05-26)
See `docs/CC_HEADLESS_ADAPTER.md` and E19 in `sprint-status.yaml`.

### ~~Multi-agent `cc-headless`: run every agent headless in one bus-core process~~ → promoted to E23 (backlog 2026-07-01)
See `_bmad-output/epics/E23-multi-instance-cc-headless.md`.

### ~~Slash command cleanup: retire replay + legacy DB-memory commands~~ → done 2026-08-31 (no epic, small well-scoped task)
Removed `/replay`, `/next`, `/cancel` (paginated transcript playback, plus `playbackStates`/`paginateLines`) and the legacy memory commands `/forget` and `/retry_summary` from `src/commands/handlers.ts`, along with their registrations, tests, and `docs/SLASH_COMMANDS.md`/`docs/MEMORY.md` mentions. `/forget` was deleted outright rather than gated behind a capability check, per the original note (the structured-memory store it targets is off by default). Remaining built-ins: `/status`, `/pause`, `/resume`, `/sessions`, `/schedule`, `/clear`, `/stop`, `/help`.

### ~~Relay Claude Code permission prompts to user~~ → promoted to E51 (backlog 2026-09-22), implemented 2026-09-23
See `_bmad-output/epics/E51-approval-requests.md` and `docs/APPROVALS.md`. E51 covers `cc-pool` panes only, using a `PermissionRequest` hook plus `tmux send-keys` rather than the channels-reference permission-relay capability linked in the original note (https://code.claude.com/docs/en/channels-reference#relay-permission-prompts). Still open from this item: relaying for the non-pool runtimes (`claude-code` persistent session, `cc-headless`), where the channel capability may be the better fit than keystroke injection.

### ~~Telegram: Threaded Mode (DM topics) + reply-to-message → per-thread sessions~~ → promoted to E27 + E28 (backlog 2026-08-14); E28 pivoted to group topics 2026-08-18
See `_bmad-output/epics/E27-generic-thread-store.md` (generalizes E21's email-thread mechanism into a channel-agnostic `threads` table/store, retrofitting email onto it with no behavior change) and `_bmad-output/epics/E28-telegram-threaded-mode.md` (Telegram forum topics built on E27's store, plus reply-to-message as inbound context only — not session routing — via a native outbound reply through the already-existing `reply_to` field). **2026-08-18: E28 dropped DM Threaded Mode** (live test showed it forces every message into a thread, no plain fallback) **in favor of Telegram group topics**, which do have a working non-topic "General" fallback and were confirmed live against the real `peggy` bot. Paradigm: DMs stay single-session as today; a topic-enabled group becomes its own channel where each topic (including General) is its own long-lived session. See E28's pivot note for full reasoning.

### ~~Inbound emoji reactions: deliver user reactions to agents~~ → complete 2026-05-12
Telegram adapter subscribes to `message_reaction_updated`; net emoji diff (added > removed) delivered as `{ type: 'reaction'; emoji; removed; target_message_id }` payload. CC adapter renders as `[reacted 👍 to message 555:42]`. Custom-emoji-only and anonymous-admin reactions are skipped. See commit message for details.

### ~~CC adapter: include message timestamp in agent delivery~~ → complete 2026-04-16
`formatMessagesForSampling` now appends ` at <ISO timestamp>` to each message header when `envelope.timestamp` is present.

### ~~Telegram: implement emoji reactions via sendReaction API~~ → complete (E10, 2026-04-13)
`react()` implemented in `TelegramAdapter`; platform_message_id encoded as `{chatId}:{messageId}`. See `sprint-status.yaml` S10.3.

### ~~Telegram: keep typing indicator active while agent is working~~ → complete (E10, 2026-04-13)
Persistent 4s-resend typing loop in `TelegramAdapter`; started on inbound, stopped on `send()`. See `sprint-status.yaml` S10.typing.

### ~~Telegram: defer read receipt until agent pickup~~ → complete (E10 fix, 2026-04-13)
Typing indicator deferred to CC adapter post-ack via `POST /api/v1/adapters/:id/typing`. See commit `9aac9a2`.



### Siri Extensions / Model Delegation: expose Peggy as a third-party model in Siri's "Ask…" menu (blocked on Apple)
iOS 27 contains a Model Delegation API in App Intents that lets an app register as a Siri "extension" (a developer demonstrated Claude in it during the betas), but it requires the private `com.apple.developer.model-delegation` entitlement and is not in the GA release notes (see `_bmad-output/planning-artifacts/siri-bridge/research-ios27-siri.md` §4). When Apple opens it (rumoured ~27.4), the Peggy app could register the bus as the delegate model — Siri would hand whole conversations to Peggy rather than single intents. Revisit when the entitlement is public; the `siri` channel's `POST /ask` contract is the obvious backend.

### MCP in App Intents / Siri AI — watch item
Secondary sources claimed iOS 27 would make MCP servers callable from Siri AI; nothing in Apple's release notes or WWDC26 sessions confirms it (research §4). If an official API appears, AgentBus is already an MCP server (`src/mcp/server.ts`) and could register directly, bypassing the `siri` channel for tool-style calls. Check each point release's App Intents section.

### Peggy app: watchOS and macOS targets
Siri on Apple Watch and Mac runs the platform's own app intents. Adding `PeggyWatch` (watchOS 27) and a Mac Catalyst/macOS target to `apps/ios/Peggy/project.yml` reuses `BusClient` + `AskPeggyIntent` unchanged. Needs: Keychain sharing via App Group or per-device setup, and a Watch-appropriate hand-off (notification only).

### Siri Bridge: Cloudflare Tunnel (or other non-VPN exposure) as an alternative to Tailscale
If Tailscale on-demand proves flaky on cellular for Siri-triggered intents, expose only `/api/v1/siri/*` through a Cloudflare Tunnel with an Access service token (sent as an extra header by the app). Keep the per-contact bearer token as the identity; the tunnel only replaces the network boundary.

### Siri Bridge: tool-call status stream → Live Activity
`SiriAdapter.reportToolCall` already stores E29 status lines per request (`siri_requests.status_lines`). A `LongRunningIntent` variant (E45 spike) or a Live Activity started by the app could show "Checking your calendar…" while Peggy works. Only worth it if the hand-off path is common in the soak data.

### cc-headless: per-conversation (not per-contact) serialization queue for the `siri` channel
A Siri ask currently queues behind any in-flight Peggy turn for the same contact on another channel (`HeadlessInstance.enqueue` keys on contactId). If Gate 1/soak data shows this hurting spoken-answer latency and the fast-lane instance is undesirable, key the queue by `conversation_id` when the channel is `siri` (or generally, with the interrupt-and-combine item above in mind).

### Agent knowledge store (E50): move the SQLite database into the agent's own directory, not agentbus's
Flagged by Chris, 2026-09-22. E50's knowledge tables (`src/db/migrations/018_knowledge.sql`) currently live in the shared `agentbus.db` (`~/.agentbus_data/agentbus.db`) alongside bus-core's own operational data — but knowledge-store content is the *agent's* user data (per-agent facts it chose to remember), not bus infrastructure state, so it shouldn't be colocated with the bus's own db. Should live under the agent's own working directory instead (e.g. `peggy-claude-code/`, alongside `memory/` and `data/`), matching the existing pattern where an agent's memory files live in its own project dir, not in `agentbus/`. Relevant for any future multi-agent setup too — one shared `agentbus.db` for N agents' knowledge stores doesn't scale/isolate cleanly.

### Email: embed a session/thread token in agent-sent outbound email so a Reply routes back to the originating session
Flagged by Chris, 2026-09-28. When an agent sends email via `send_email`, embed something that survives a human Reply (e.g. a tagged Message-ID / `In-Reply-To` mapping stored in the thread store, a plus-address like `peggy+<token>@…`, or a token in the subject/footer) so the inbound reply is delivered to the session that sent the original rather than starting a cold one. Related: `src/adapters/email-thread.ts`, E27 generic thread store.

### Slack channel adapter
Flagged by Chris, 2026-09-28. Add a Slack adapter alongside Telegram/email/Siri (inbound messages, replies, threads → sessions, likely via the E27 thread store).

### Telegram topics: include the topic's pinned message as context when a message starts a new session
Flagged by Chris, 2026-09-28. When a user message in a Telegram group topic spawns a new session, fetch the topic's pinned message (if any) and include it in the initial prompt so the agent has context for the message. Related: E28 (reply-quote-as-context), E33 (session topic exposure). **Promoted to E54 (2026-09-28)** — see `epics/E54-telegram-topic-pinned-context.md` (spike needed: Bot API has no per-topic pinned-message lookup).

### Calendar proposals (iMIP invites with RSVP)
Spec `peggy-claude-code/data/calendar-invites-spec.md`, requested 2026-09-28. **Promoted to E55 (spike, ledger, outbound), E56 (inbound RSVP + expiry scheduler), E57 (updates, Telegram buttons, /calendar, fallback).** Peggy-side skill/CLAUDE.md/email-scan/morning-brief work (spec §7) is tracked in the peggy repo, not an AgentBus epic.

### Agent memory repo management (git-versioned memory, rollback of partial journal writes)
Flagged by Chris, 2026-10-02, during the pluggable-journaling design (`planning-artifacts/journaling/decisions.md`). Have the bus version an agent's memory directory with git: snapshot before each journal run, commit after with run id and trigger reason. Gives an audit trail of what the agent learned and when, rollback for wrong or poisoned memories, and lets a journaler fallback start clean after a `failed-after-start` run by reverting its partial writes. Deliberately kept out of the journaling epic: the bus managing agents' repos is its own feature (ownership of the repo, interaction with agents that already commit their own memory, conflicts with live-agent edits).

### ~~macOS app: render Markdown tables in messages~~ → promoted to E99 (2026-11-04)
Flagged by Chris, 2026-10-05. The macOS client's hand-rolled block parser (`apps/macos/AgentBus/AgentBus/Markdown.swift`) only knows paragraph, heading, list, code, quote and rule blocks (`MarkdownBlock`), so a GFM pipe table in an agent reply falls through as a plain paragraph and shows up as raw `| a | b |` / `|---|---|` text in the transcript (`MarkdownView` in `TranscriptView.swift`). Add a `.table` block: detect a header row followed by a `---|:---:|---:` delimiter row, capture column alignment and body rows (handling escaped `\|` and ragged rows), and render it as a native SwiftUI grid with a header style, row/column separators, per-column alignment, inline Markdown inside cells (`MarkdownParser.inline`), and horizontal scroll for tables wider than the message column. Needs `MarkdownTests.swift` cases for parsing edge cases (no leading/trailing pipes, alignment markers, a table directly after a paragraph, tables inside lists/quotes, a pipe inside a fenced code block that must not become a table) and should keep Copy Message as Markdown returning the original source.

### Telegram: photos sent together (media group) are only partly delivered to the agent
Reported by Chris, 2026-09-30, not yet investigated. Sending several screenshots at once silently drops some: one batch of 10 delivered no attachments, and later batches of 3 delivered 2. The dropped files were downloaded but never reached the agent's prompt, and the user saw no error. Suspects: `media_group_id` handling in the Telegram adapter, and attachment truncation when cc-pool coalesces messages into one turn. Report: `docs/bugs/2026-09-30-telegram-media-group-drops-images/REPORT.md`.

### Surface API v2: surfaces, devices and the Compact data model → promoted to E96 (2026-11-03)
See `_bmad-output/epics/E96-surface-api-v2.md`. Phase 1 of `peggy-claude-code/data/intercom/architecture.md`: surface/device split, separate TLS LAN listener, revisioned resources with delta push, action-triggered jobs, agent publishing tools, answer-needed flag, Conversation endpoint. Web client views (E97), widget runtime (E98), voice, firmware and the phone relay app are follow-ons.
