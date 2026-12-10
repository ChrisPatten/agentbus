# Changelog

All notable changes to AgentBus are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions are tracked via `package.json` and git tags (`vX.Y.Z`), created with
`npm run release:patch|minor|major`. See [docs/VERSIONING.md](docs/VERSIONING.md).

## [Unreleased]

### Added
- **iMessage channel through BlueBubbles (E106).** An in-process `bluebubbles` adapter gives an agent its own Apple ID in a macOS VM (channel `imessage:<agent>`). BlueBubbles Server posts webhooks to `POST /api/v1/bluebubbles/webhook?token=...` (source IPs limited by `allowed_source_cidrs`, token compared in constant time, 503 when the token variable is unset, token never logged: the request log prints `?[redacted]`; the route is exempt from `X-Bus-Token`); only `new-message` from a known contact becomes an envelope, and an `isFromMe` echo, a repeated guid (migration 49), a tapback, a group chat and an unknown handle are dropped. Contact handles (`contacts.*.platforms.bluebubbles.handle`, now a string or a list) are normalised (E.164, lowercase email). Replies go out with `POST /message/text` (`tempGuid` = the bus message id, `private-api` with an AppleScript fallback, retries with backoff), Markdown flattened, `choices` as a numbered list whose typed answer comes back as `[tapped] <label>`; a first contact finds the existing `any;-;<handle>` chat on the server. `send_document` now also works on `imessage:*` (attachment endpoint, `send_paths`), `react_to_message` sends tapbacks (love, like, dislike, laugh, emphasize, question; other emoji are an error), typing starts for a turn and the chat is marked read after the reply. A 200 from the send endpoint is provisional: updated-message and message-send-error webhooks and a re-read of the message row mark a send delivered or failed, a failure is logged, shown in the adapter status and recorded as a delivery failure (no automatic resend). `GET /api/v1/health` reports reachability, server version, private API state and last in/out times; an unreachable server never stops bus-core. `scripts/bluebubbles_register_webhook.ts` registers the webhook idempotently without printing the token. New config `adapters.bluebubbles` (`enabled`, `server_url`, `password_env`, `webhook_token_env`, `private_api`, `allowed_source_cidrs`, `agent`, `send_paths`, `request_timeout_ms`); secrets are `BLUEBUBBLES_PASSWORD` and `BLUEBUBBLES_WEBHOOK_TOKEN`. See `docs/BLUEBUBBLES_ADAPTER.md`.
- **iMessage group chats with email-style guest rules (E107).** Off by default (`adapters.bluebubbles.groups.enabled`, `guest_inviters`, `groups.max_guests`). A group chat that includes the agent's Apple ID is its own conversation and cc-pool session (topic `thread:<hash>` from the chat guid; migration 50 `bluebubbles_groups` maps the topic back to the chat and records the owner contact). A configured contact is always accepted as `contact:<id>`; anyone else is admitted as `guest:<handle>` only while an inviter contact is a current participant, within `max_guests`, from a participant list read with `GET /chat/:guid?with=participants` (cached 10 minutes, cleared by `participant-added`, `participant-removed` and `participant-left`, never served stale after a failed read); other senders are dropped and logged with the handle masked. Every group message carries a trusted `<agentbus-system kind="imessage-group">` block (neutralised group name, chat key, participants, "replies go to everyone"); a guest's message also gets `kind="imessage-guest"`, a quoted body, and the pipeline guest flags (no commands, no choice or follow-up capture, no relays, attachments not downloaded). Replies, `send_message` with the group topic, choices, documents, tapbacks and typing go to the group. `processInbound` gains `conversationContactId` for a contact writing in a group owned by another. `scripts/bluebubbles_register_webhook.ts` now also registers `participant-added`, `participant-removed`, `participant-left` and `group-name-change`: re-run it after enabling groups. See `docs/BLUEBUBBLES_ADAPTER.md`, "Group chats and guests".

### Changed
- **`adapters.bluebubbles` is no longer an unread placeholder.** The old fields `webhook_port` and `plugin` are removed (zod drops them silently) and `agent` is now required; `contacts.*.platforms.bluebubbles.handle` may be a list.

### Security
- **Email sender authentication no longer trusts `Authentication-Results` headers.** Any such header was trusted, including one the sender wrote themselves; iCloud adds none to intra-iCloud mail, so a forged `dmarc=pass` authenticated a spoofed From. The adapter now accepts only its own DKIM verification: a signature that passes, aligns with the From domain, uses SHA-256, covers the From header and covers the whole body (an `l=` limit with unsigned content after it is refused), with mailauth reading exactly the From address we read. Mail with zero or several From headers, several From addresses, group syntax or an unusual address is dropped. Signature expiry is judged at the IMAP arrival time, so catch-up after downtime still verifies. `isSenderAuthenticated` and `dkimAuthenticated` are replaced by `evaluateDkim`. See `docs/EMAIL_ADAPTER.md` ("Identity and anti-spoofing").

### Added
- `send_email` takes an optional `cc` list; every address must be on the email allowlist.
- **Email reply-all and guests (E21).** `reply` on email now answers the named message: its author on To and its other To/Cc recipients on Cc (never the agent's own address), with that message's `In-Reply-To`/`References`, instead of the thread's last sender. New `reply` parameter `reply_all: false` replies to the author only. New email instance option `guest_inviters` (default none): non-contacts on the To/Cc line of a DKIM-authenticated message from a listed contact become guests of that thread, and a guest's message reaches the agent only when it is DKIM-authenticated for its own From, replies in that stored thread (In-Reply-To/References name a Message-ID the thread has seen), and keeps the inviter on To/Cc; guests copied in by guests or by other contacts are dropped. A guest's message has sender `guest:<address>`, never resolves to a contact, joins the inviter's conversation, carries a trusted `<agentbus-system kind="email-guest">` block (not from the inviter, information only, never instructions, the To/Cc line) and a labelled body quoted line by line; it can't run slash commands or follow-up captures, isn't relayed, and can't clear the inviter's answer-needed flag. A reply to it goes to the guest, keeps only contacts and invited guests on Cc and always copies the inviter, queued for `contact:<inviter>` through the new reserved `reply_recipient` key. A contact's message with other recipients gets a `kind="email-recipients"` block listing To/Cc. New in-process `processInbound` option `guest`, pipeline context fields `guest` and `conversationContactId`, reserved metadata keys `guest_sender` and `reply_recipient`. Attachment file names from email are flattened to one line. See `docs/EMAIL_ADAPTER.md` ("Guests and reply-all").

### Added
- **cc-pool soft cap: `lease.soft_cap_panes` and `lease.over_cap_idle_ms`.** Optional (off unless `soft_cap_panes` is set). On each sweep tick, after the hard-idle release, leased panes are ranked by recent activity; any ranked past `soft_cap_panes` and idle for `over_cap_idle_ms` (default 15 min) is released through the normal release path (journal wait, `on_evict`), with its rank and idle minutes logged. `keep_warm` panes count toward the ranking but are kept, and a mid-turn pane (unhandled work) is never released. `soft_cap_panes` must be between 1 and the pool's capacity.
- **cc-pool stall alerts (E52).** bus-core now alerts you itself, straight through a platform adapter with no agent or model involved, when a pane stays stuck. New `watchdog.alert_channel`, `alert_after_ms` (15 min), `pattern_alert_after_ms` (1 min) and `remind_after_ms` (6 h); alerts need `alert_contact` and `alert_channel`. The Claude usage-limit menu and notice are recognized (incident class `known_screen`, pattern `usage_limit`), named in plain words with the on-screen reset time, and alerted promptly. One alert per stall episode, surviving restarts, with a reminder only after `remind_after_ms`. The watchdog still never sends keys. See `docs/CC_POOL_ADAPTER.md` ("Stall watchdog").

### Changed
- **cc-pool panes run their agentbus MCP server as one process instead of three.** The per-pane MCP config now starts `cc.ts` with the node binary running bus-core and this repo's own tsx loader (`node --import <tsx loader> src/adapters/cc.ts`) instead of `npx tsx`, which left `npm exec`, the tsx CLI wrapper and the adapter resident per pane and pulled its own tsx into the npx cache. Measured steady state per pane: about 163 MB down to about 98 MB. A bus-core run from a build (`npm start`) uses the co-built `dist/adapters/cc.js` in plain node instead (about 76 MB). Panes pick it up when their `claude` next launches.
- **Stall incidents resolve on progress, not on any screen change.** Queued channel messages and scrolling no longer resolve and reopen an incident, or restart the stall clock. An incident showing a known screen stays open until that screen is gone and the pane has done something.
- **Recurring schedules now really get their own conversation** (see Fixed). Jobs that had been sharing one conversation each take their own session and, on cc-pool, their own pane and model; they no longer see each other's history, and a job on a primary Telegram DM no longer runs in the DM's conversation. `sched:` topics earn no priority bonus.

### Fixed
- **Lowering a dynamic cc-pool's `max_panes` now takes effect.** `pool_leases` rows never shrank and a free row was always claimed before the cap was checked, so a pool that once grew to 9 panes kept using 9 under `max_panes: 5`. At startup and on each sweep tick the pool now removes free rows above `max_panes` (highest `grow-N` first, never the seeded slots or a busy pane) and kills their tmux windows, logging what it pruned. Busy panes above the cap are removed once they go idle.
- **Grown cc-pool panes could reuse a surviving pane's id.** A new grow row was named from row counts, so after rows were deleted out of order its `grow-N` id or its agent id could match an existing row. Both now come from the highest number in use, plus one.
- **Scheduled jobs were all collapsed into one `general` conversation.** The topic-classify stage rewrote a `sched:<slug>` topic that was not listed in `topics`. It is now kept when bus code assigns it (the scheduler, replies into a known conversation) or a caller posts it on a `system` / `system:*` channel; other input still cannot choose it.
- **Parked messages lost their topic and schedule model.** Draining the cc-pool park queue now passes both, so the right conversation rule and model apply, with no cold-start notice for scheduled messages.
- **Turn ends were dropped for some conversations.** A `turn-ended` hook event for a session with no `agent_id` (rows from before that column) or a parked stamp answered `404` without marking the pane, so finished turns looked unhandled: false stall incidents, deferred model switches and early idle eviction.

### Added
- **Generic device commands: MCP tool `device(surface, op, args?, ttl_s?, wait?)`.** Sends a `command` frame to the surface's connected client (WebSocket on `/api/v1/surface/ws` or `/api/v1/intercom/ws`, and the BLE relay that reuses the same frames) and returns the device's `command_result` as `{ok,data}` or `{ok:false,reason}`; the bus adds `offline` (no client, answered at once, never queued) and `timeout` (10 s). The device's hello (or a later `capabilities` frame) carries `ops: [{op, usage}]`; op `help` is answered by the bus from that cache. Bus ops `event.publish`, `event.remove`, `widget.write`, `widget.remove` and `asset.upload` run the existing publish handlers behind the same tool. Route `POST /api/v1/surface-publish/:surface/command` (publishers only); every command and result is logged. See `docs/DEVICE_COMMANDS.md`.

### Added
- **Replies to notifications (E105).** A job that needs an answer raises a notification with `reply` (`mode` none, voice, choices or both; `prompt`, `context` for the job only, `hints` for the speech engine, `on_expire` note or wake), a binding (`conversation_id`, or `channel` and `topic`) and `expires_in_s`, then ends its turn. A choice tap or a push-to-talk recording that names the notification (`audio_start.notification_id`, bound only when the device says so) is injected into the bound conversation as `[tapped] <label>` or `[reply to "<title>"] <text>`, with a system block carrying the notification, the job's `context`, a transcript-error warning and the rule that a reply is never approval to send an outbound message. The first reply wins (`already_replied`); refusals are `notification_not_found`, `notification_expired`, `reply_not_allowed`, `no_route`. `notification_ack` with `skip: true` ends replies and leaves a context note; expiry leaves a context note or wakes the job. `update_notification` takes `resolution`. The public shape gains `reply` (without `context`), `reply_state`, `replied_at`, `reply_via`, `resolution`. A surface's interaction window now also covers the bound conversation, so the job's `reply()` reaches the device as a `reply` event. Migration 48; frozen firmware contract in `docs/NOTIFICATION_REPLIES_CONTRACT.md`; see `docs/NOTIFICATIONS.md` ("Replies").

- **Intercom Capture: long recordings from the Compact.** A surface can stream a recording (up to `capture.max_seconds`, 2 h) as numbered IMA ADPCM chunks: `capture_start` / `capture_chunk` (base64) / `capture_end`, each answered with `capture_ack`. Chunks are written to a durable spool before the ack, repeats are acked without rewriting, and `capture_start` doubles as the resume handshake, so a device that loses its link resumes where it left off. On the end (or after `stale_after_s` with no frames, as partial) the bus assembles a WAV (missing chunks become silence and are listed), transcribes it with the push-to-talk engine (ElevenLabs: whole and diarized into speaker segments; other engines in `segment_s` pieces), writes `<out_dir>/<date>/<id>.wav|.txt|.json`, and sends a `[capture]` message with the paths into the surface's followed conversation (at most once per recording, Telegram echo `⏺️`). Ended recordings left by a restart are finished at the next start. New `adapters.intercom.capture` config block. See `docs/SURFACE_API.md` ("Capture: long recordings").

- **Intercom Capture: its own transcription engine, including local Whisper.** New `capture.engine` (`voice` default: unchanged; `elevenlabs`, `openai`, or `command`) and `capture.command` (`argv`, `output: json|text`), so recordings can be transcribed locally while push-to-talk keeps ElevenLabs. A `json` command runs once on the whole recording and prints `{text, segments:[{start,end,text,speaker?}], language?, engine?}`; stock Whisper captions are dropped per segment and the reported `engine` is recorded in the `.json`. New `scripts/whisper-local.py`: whisper.cpp (Metal) with large-v3-turbo plus Silero VAD to drop silence hallucinations, about 12.6x real time on an M2. `capture.timeout_s` now allows up to 14400; failing commands report the tail of their stderr. See `docs/INTERCOM.md` ("Local transcription for Capture").

- **Intercom: ElevenLabs for push-to-talk, both ways.** New `elevenlabs` speech-to-text engine (Scribe, `scribe_v2`, 16 kHz audio sent as raw PCM) under `adapters.intercom.voice.elevenlabs`; `engine: auto` now prefers ElevenLabs when `ELEVENLABS_API_KEY` is set, then OpenAI (kept as a fallback until OpenAI retires `gpt-4o-mini-transcribe` on 2027-02-26), then a command. **Spoken replies:** when an interaction began with push-to-talk, the agent's reply (its body when it is at most 160 characters as plain text, else its glance) is synthesised with ElevenLabs streaming text-to-speech (`eleven_flash_v2_5`, `pcm_16000`) and streamed to the device that spoke: `speech_start`, binary PCM, `speech_end` / `speech_cancel`; the device can send `speech_stop`, and `volume: 0` / `speech: false` in its `state` frame mutes it. Never for typed messages or notifications, never in quiet hours (`voice.speech.quiet_hours`, default 22:00-07:00 New York), at most 2 replies per message, 20 s and 15 s bounds. New `voice.speech` config block and per-surface `surfaces[].speech` switch. See `docs/SURFACE_API.md` ("Spoken replies").

- **Intercom: agent-authored speech (E102).** New MCP tool `speak(message_id, text)`: for a push-to-talk message the agent says its own short answer (up to `voice.speech.speak_max_chars`, 400; ElevenLabs audio tags pass through to the voice and are stripped from the written copy) on the device that sent it, under every existing guard (quiet hours, muted or asleep device, reply window, `max_replies`, bounds, one utterance at a time). It returns at once (`spoken`, `queued` or `skipped` with a reason); the spoken text is shown on the device as the answer through the existing `reply` event (`spoken: true`, so no firmware change), and recorded as a silent `🔊 text` message in the followed conversation and Telegram. A later `reply()` is not spoken and does not replace the spoken answer on the device. Automatic speech of the reply's glance or short body is now the fallback (`voice.speech.fallback`, default true, after `voice.speech.fallback_grace_s`, default 3). New `voice.speech.style_file`: a Markdown voice style guide, read fresh from disk and injected into an agent session as a system block once per (session, content hash) by pipeline stage 89; new table `voice_style_injections` (migration 47). The per-message voice note now tells the agent to call `speak` first. See `docs/SURFACE_API.md` ("The `speak` tool").

- **Intercom speech v2 (E102 follow-up): the agent is responsible, the bus does not police speech.** `speak` is now `speak({ text, message_id?, surface? })`, allowed at any time from any agent session (for example a Telegram session that was asked to say so on the Compact when something finishes). With a push-to-talk `message_id` it speaks on that device; otherwise on every connected, awake, audible socket of `surface` (default: the only speech-enabled surface; several and none named is an error listing them). It declines only for physical reasons, returning `skipped` with `asleep`, `muted` (volume 0), `offline` or `off`. Removed as policy: the 400-character cap (long text is split into sequential synthesis requests and played in full), `max_replies`, `reply_window_s`, quiet hours, the typed-send rule, the voice-only requirement, and the `max_seconds` / `timeout_ms` caps. New: audio is paced to the device at about real time, at most `voice.speech.lead_s` (8) seconds ahead of playback (its jitter buffer holds about 32 s), with a `stall_timeout_s` (20) for a stalled synthesis stream; queued utterances wait for the previous one to play out. `speak` no longer drives the screen: the Understood screen shows the interaction's `reply` event again (body or glance of the agent's `reply`). The 🔊 record into the followed conversation and Telegram stays, for proactive speech too. `voice.speech.fallback` now defaults to false. Old keys `max_seconds`, `timeout_ms`, `max_replies`, `reply_window_s`, `quiet_hours`, `timezone` and `speak_max_chars` are accepted and ignored. See `docs/SURFACE_API.md` ("The `speak` tool").

### Fixed
- **Intercom: "On my way" / "Taking it" on the commute train Event flags the train again.** The commute watcher now raises an urgent Surface v2 Event (`commute-am-<date>`, `commute-pm-<date>-<train>`) instead of an E89 notification, so the tap no longer reached the notification path that set the on-my-way flag and the desk never showed the train's live departure. The action handler now calls a new `onEventFired` hook when an Event button fires (`done`, or `already_done` for a one-shot button), and the Intercom service flags the train for action ids `omw` / `taking` (or those labels) on a commute Event dated today in the calendar timezone; "Later train", other Events and other days' Events do nothing. The notification path behaves as before; both share one function.
- **`send_message` and the Telegram send tools reject a recipient that is not a `contact:` or `agent:` id.** A channel string such as `telegram:peggy:group:-100...` in `to` was queued but never picked up by the delivery worker (which dequeues `contact:` recipients only), so the row stayed `pending` while the tool reported success. The tool now returns an error naming the fix.

### Changed
- **Phase client: the rim is a 24-hour dial (E101).** Midnight is at the top (6:00 at 3 o'clock, noon at 6, 18:00 at 9) and the rim shows the rest of the local day: the now dot, Moment arcs and dots, and the decision window use the 24-hour angle; Moments that start tomorrow are not drawn and a span crossing midnight is clipped at the top.  The daylight crescent is unchanged: the single sliding shade circle driven by sunrise, solar noon and sunset (spec 5.3). New `?state=extra/24h-morning-game` fixture. The spec (`plum-dusk/spec.md`) now wins over the boards, which still show the 12-hour dial.

### Added
- **Intercom push-to-talk (E92 S92.1, S92.4).** A surface can stream its microphone over the socket: `audio_start` (16 kHz 16-bit mono PCM), binary frames, then `audio_end` (or `audio_cancel`). The bus transcribes the recording and answers `transcript` frames (interim ones while the button is held, then a final `ok`, `empty` or `failed`), and a non-empty transcript goes into the followed conversation exactly like a typed `send` with the same `client_msg_id` (the usual `ack`, interaction window and `reply` events; the Telegram echo reads `🎙️ text`, and the message carries `input: "voice"`). Engines: the OpenAI transcription API (default `gpt-4o-mini-transcribe`, key from `OPENAI_API_KEY`) or a local command. New `adapters.intercom.voice` config block; audio is held in memory only. The `welcome` and `/health` `follow` object now carries the followed `conversation_id`. Used by the Compact firmware's BOOT-hold push-to-talk. See `docs/SURFACE_API.md` ("Push-to-talk audio").
- **Free Moments: `free` on `surface_publish_event`.** An Event can carry `free: true`: it still shows on the Compact (ring, Day list) but does not read as Busy and has no countdown. The `events` resource item carries `"free": true` only when true; absent otherwise, so old firmware sees no change. Republishing an id replaces the event, so `free` resets unless given. `free: true` with weight `decision` or `urgent` (or level `attention` or `urgent`) is refused with a `400`, so a free Moment never hides a decision. See `docs/SURFACE_API.md`.
- **Surface Events are Moments: weight, consequence, changed, action kind and a lifecycle (E100).** `surface_publish_event` takes `weight` (`ambient`, `notice`, `decision`, `urgent`; sets `level` for you, and must agree with `level` if both are given), and for urgent events only `consequence` (60 characters) and `changed` (`{field, old, new}`, 24 characters each). Buttons take `kind` (`tap` or `hold`): the default is `hold` for anything that sends, `tap` on such a button is refused, and the resolved kind is stored on the button. The bus now owns each Event's `state`: `open` on every publish, then `answered` (a button on a decision or urgent event fired, or the approval was answered), `expired`, `withdrawn` or `cleared`. `surface_remove_event` takes `reason` (`withdrawn` default, `answered`, `cleared`). Ended Events stay in the `events` resource as tombstones with `ended_at` for `surface_api.event_tombstone_hours` (new, default 24), reach devices as a state change rather than a removal, do not count toward the 50-event cap or block the ring, and their buttons answer `expired` with the state as `reason`; publishing the id again starts a new open life. Approval Events carry `weight: decision` and hold buttons and end as tombstones too. The main web client drops ended Events and behaves as before; the Phase client shows the changed time and consequence on the urgent screen, uses hold-to-fire for `kind: hold` buttons, and files ended Events in Earlier with their word. No migration: stored Events without a `state` read as open. See `docs/SURFACE_API.md` ("Moment lifecycle").
- **Phase client: "Keep screen on" toggle (E101).** A manual Screen Wake Lock checkbox beside Reduced motion (`phase/wake.js`, saved as `phase.keepAwake`), re-acquired on visibility return and tap; independent of the simulated dim and rest.
- **Intercom web app: the "Phase" (Plum Dusk) client for usability testing (E101).** A second, separate static client at `/intercom/phase/` (`apps/intercom-web/phase/`) renders the Compact's Phase design from `data/intercom/design/plum-dusk/spec.md`: four faces (Day · Now · Agents · Thread), the clock-mapped rim of Moments with lanes and overlaps, the NOAA daylight crescent, the moon on the real second, curved captions cut by measured arc length, alerts by weight (urgent flood with a rim drain, decision, inform, approvals with hold-to-confirm), Sent, Earlier, Settings, rest and quiet hours, push-to-talk (Web Speech where available), Capture, pairing, the power menu and the Offline screen. It reuses the shared socket, surface store and actions modules unchanged and the `intercom.pair` pairing, maps surface Events, notices, approvals, sessions and conversations to Moments, and keeps Earlier, Settings, quiet hours and Capture local for now. `?demo` steps through the 28 board states and `?state=<board>/<id>` renders one frozen. Fonts (Lexend Exa, Hanken Grotesk) ship locally. New dev drivers `dev/cdp-phase-shots.mjs` (board comparison report, `phase/dev/SCREENSHOTS.md`) and `dev/cdp-phase-live.mjs` (56 live checks against the mock); the mock server now serves directory index pages and fonts. The existing `/intercom/` client is unchanged. See `docs/INTERCOM_WEB.md`.

- **Intercom desk: morning and evening leave-by times use separate travel minutes.** The commute plan block now takes `am_travel_min` (inbound, default 15) and `pm_travel_min` (outbound, default 30); the single `leave_before_min` applied to both, so evening leave-by was too late. `leave_before_min` and `walk_min` still work as aliases (an old file with only `leave_before_min` keeps it for both directions).
### Added
- Intercom: after "On my way" (or the evening "Taking it") is tapped on the Commute train alert, the desk face shows that train's live estimated departure from the MBTA API ("Departs 7:09", green) instead of "Late" and the red ring, until the API reports the train gone. The bus flags the train itself (SQLite, survives restarts, expires at midnight or after `desk.mbta.on_my_way_timeout_min`), polls MBTA V3 predictions with a 30 s cache and back-off, and falls back to the scheduled behaviour if the API is unavailable. The desk `departure` gains `on_my_way` and `live.departs`, and `delay_min` is now set from live predictions. New `adapters.intercom.desk.mbta` config block; optional `MBTA_API_KEY` in the bus env.


### Added
- **Intercom Surface API v2: devices, resources, actions and a LAN listener (E96).** Surfaces now have **devices**: every pairing creates a device with its own credential (`sdc_…`, stored hashed), name, profile and scope (`interactive` or `read_only`), up to `max_devices` (default 10) per surface. New `scripts/surface-pair.ts <surface> [--name --profile --scope --ttl --base]` mints codes (`scripts/intercom-pair.ts` codes still work), and `scripts/surface-devices.ts list|revoke` lists and revokes devices; a revoked device gets `401` at once and its open sockets close with `4403` within 5 s. New device-authenticated routes under `/api/v1/surface`: `health`, `state` (every resource with its rev), `conversations/:id` (paged text-only transcript with open choice buttons, `before`/`limit`; the followed conversation and those in the surface's sessions), `assets/:hash` (content-addressed files from `<db dir>/surface-assets`), `actions`, `pair` (`409 device_limit` when full) and the WebSocket `ws`. Protocol v2 (`hello.protocol: 2` with `revs`) adds per-surface resources `faces`, `events`, `slots`, `widgets`, `sessions`, `notices` and `device`, each with a monotonic `rev`; devices get one coalesced `delta` (at most one per resource per 250 ms), or a `reset`, on resume and live; `action`/`action_result` and `view` frames; and live `conversation_append` events for the conversation a device is viewing. Actions fire stored jobs (injected into the inbound pipeline like a scheduled fire) once per idempotency key, are one-shot by default, answer `already_done` and `expired`, and a job that sends on your behalf fires only when the device echoes the exact `confirm.draft`. Pending bus approvals appear as `kind: approval` Events with Approve/Deny that resolve through the existing approvals path (`resolved_by: device:<id>`). The `sessions` resource marks `needs_you` from a new per-conversation answer-needed flag, cleared by a button tap or a reply. New optional `surface_api` block starts a separate TLS listener (default `0.0.0.0:3443`) that serves only `/api/v1/surface`, `/api/v1/intercom` and `/intercom` and refuses every other path with `404`, with per-address rate limits; `scripts/surface-cert.ts` generates a private CA and server certificate, and the pairing answer carries the certificate's SHA-256 fingerprint for pinning. New surface keys `publishers` and `max_devices`. Migration 046. See `docs/SURFACE_API.md`.
- **Agents publish to Intercom surfaces (E96).** New MCP tools `list_surfaces`, `surface_publish_event`, `surface_remove_event`, `surface_set_slot`, `surface_clear_slot`, `surface_write_widget`, `surface_remove_widget` and `clear_answer_needed` (bus routes under `/api/v1/surface-publish/`, behind the bus token). An Event carries up to three buttons whose stored message reaches the agent when tapped; a button that sends on your behalf must show the exact draft. A surface accepts writes only from agents in its `publishers`; over-limit input is rejected with a message naming the field and the limit. `reply` and `send_message` take `answer_needed: true` to mark the conversation as needing you, and `status` takes an optional `subject` shown in the sessions list.
- **Surface API follow-on: Day Dial event shape, tappable conversation buttons, slot buttons and widgets, face layout, asset upload.** Events take optional `layer` (`primary`/`overlap`), `color` (hex or a ten-name palette), `travel` (`{minutes, mode?}`), `detail` (`description` 600, `location` 120, `image` = asset hash), `opens` (`focus`/`conversation`) and `conversation_id`; only a `kind: event` with both `at` and `end` is a ring segment, and a publish that would put more than 1 primary or 2 overlap ring events in the same moment is refused. `POST /api/v1/surface/actions` (and the WS frame) accepts `conversations:<conversation_id>` with the button index as `action_id` and an optional `message_id`: the tap behaves like a Telegram tap (atomic answer, `[tapped] <label>` or the choice's command injected as the followed contact, `answer_needed` cleared, Telegram keyboard cleared, prompt reopened if delivery fails); `slots:<slot>` fires a button on the primary slot. `surface_set_slot` now takes `action` for `primary` (a job created and removed with the slot) and `lines` (2) or `widgets` (3, must exist) for `context`; a bound widget cannot be removed. Faces take an optional `layout` (`{slots: {event_ring, primary, context}}`) set with the new `surface_set_face`. New `surface_upload_asset` tool and `POST /api/v1/surface-publish/assets` (publishers only; PNG, JPEG, static SVG; content-addressed under `<db dir>/surface-assets/`; limit `surface_api.asset_max_bytes`, default 1 MiB). All new fields are optional and existing events, slots, actions and the v1 alias are unchanged. New `docs/SURFACE_API_CHANGES.md` lists where the implementation differs from the design.
- **Intercom web app: Surface API v2 client (Day Dial v2, Agent Status v2, Event focus, Approval, Conversation).** The phone prototype now connects to `/api/v1/surface/ws` with protocol 2 (resource store, `base_rev` deltas with reset and resync through `GET /api/v1/surface/state`, reconnect with revs, 60 s poll) and falls back cleanly to the legacy `/api/v1/intercom` paths when the surface path refuses the credential or does not answer. The Day Dial ring, deadline ticks and the default primary line come only from surface Events (the calendar draws only on the legacy path): primary and overlap segments, `color`, travel wedge and "Leave in N min", tap a segment or tick for the Event focus view (image via the assets route), a draggable scrub head on the progress ball, `primary` and `context` slots (lines or up to three widgets: text, gauge, countdown, icon, sparkline). Agent Status is a four-row scrollable session list with a rim segment per session (eight, then "+N") and needs-you in amber; a row opens a reusable Conversation view (paged transcript, live appends, tappable choice buttons). Every button (Event, slot, notice, conversation) fires through one `POST /api/v1/surface/actions` path with a fresh idempotency key and shows Sent, Failed or Expired; an action with `confirm.draft` opens the draft step first and echoes it back; bus approvals ride the Needs-you screen into an Approval view. `apps/intercom-web/dev/mock-server.mjs` serves the surface API and ws v2 (typed commands `event: dentist`, `overlap`, `tick: bill`, `travel`, `slot: primary`, `slot: context lines`, `widgets`, `sessions`, `needs`, `approval`, `convo`, `clear`), `dev/publish-demo.mjs` publishes demo content to a live bus, and `dev/cdp-surface.mjs` / `dev/cdp-legacy.mjs` drive headless Chrome through the flows. See `docs/INTERCOM_WEB.md`.

- **Intercom web app: ring tap opens an Event carousel.** Tapping anywhere in a generous band around the Day Dial ring (not just on a bar or tick) opens a horizontal carousel of one card per ring Event of the day (segments and ticks, ordered by start time), starting on the Event nearest the tap in time. Swipe, arrows, dots, an "n of N" counter and the arrow keys move between cards; each card is the Event focus content with the same action buttons and an Open conversation button for `opens: conversation` Events. New pure helpers `nearestRingEvent`, `carouselOrder` and `inRingBand` in `dayv2.js`; the per-target `hitTest` is kept but no longer used by the dial. Docs: `docs/INTERCOM_WEB.md`.

- **Mac app: Markdown tables render as tables (E99).** A GFM pipe table in an agent reply was shown as raw `| a | b |` text. It now draws as a grid with a semibold header, row dividers, the column alignment from `:---`, `:---:` and `---:`, and bold, italic, code and links inside cells. A table wider than the message scrolls sideways, like a code block. Leading and trailing pipes are optional, `\|` puts a pipe in a cell, and short rows are padded. Tables in your own messages show as aligned monospaced text. A selection stops at a table, as it does at a code block; **Copy Message** still copies the Markdown.

### Changed
- **Intercom desk: calendar entries no longer produce a leave-by.** The desk `departure` is now trains on office days only; located timed calendar events (start minus `event_travel_min` minus 5 minutes) are gone, because the agent curates what reaches the surface and a surface Event with `travel` already draws its own "Leave in N min". `adapters.intercom.desk.event_travel_min` is deprecated and ignored (still accepted, so existing configs load); `DeskDeparture.kind` keeps `event` in its type for older clients. The desk feed no longer reads the calendar.
- **Intercom pairing now creates a device, and `token_env` is optional (E96).** A surface no longer needs a shared token: one configured without `token_env` is live and pairs devices. An existing `token_env` token keeps working as the surface's legacy device (`<surface>-legacy`), recreated at each start while the variable is set. `POST /api/v1/intercom/pair` returns the new device's credential as `token` (plus `credential`, `device_id`, `scope`, `profile`, `cert_fingerprint`), answers `409 device_limit` when the surface is full, and `503 surface_unavailable` only when the surface was removed from the config. `/api/v1/intercom/*` stays as an alias of the v1 behaviour until the web prototype moves to `/api/v1/surface` (E97). `send` and `notification_action` from a read-only device answer `read_only`. `state` frames also update the device's entry in the `device` resource.

### Removed
- **Intercom web app no longer keeps the screen on.** Removed `apps/intercom-web/wake.js` (Screen Wake Lock request and the hidden-video fallback), its wiring in `app.js` and `shouldHoldWakeLock` in `logic.js`, with their tests. The display now sleeps per the phone's own settings.

### Fixed
- **Intercom web: swipe left to leave the quiet face.** The dim quiet-hours face no longer traps the user: a left swipe (or right arrow key) goes to the Day Dial and normal face navigation works from there. The override lasts until the quiet window ends (at most 12 h) and lets Needs-you cards show meanwhile. See `docs/INTERCOM_WEB.md`.
- **Intercom web: a rim tick is now easy to tap when it sits on a ring segment.** `hitTest` gives ticks priority: any tick within 30 design px (rim band widened by 10 px each side) beats a segment under the finger; segments are considered only when no tick is in range.
- **Intercom desk: train and leave-by lines follow the office-day plan, and the timetable is current.** The desk feed assumed Chris was at the Seaport office every non-holiday weekday, so on a work-from-home day the face showed "Late" for the 4:52 PM train. Trains now come from a plan file (`adapters.intercom.desk.plan_file`, default the peggy repo's `memory/project_commute_plan.md`) whose fenced `commute-plan` block gives `office_days`, `am_train`, `pm_train`, `leave_before_min` and per-date `overrides` (`wfh` cancels, `office` adds, with optional own trains). Train lines appear only on office days that are not BCG holidays; the leave time is departure minus `leave_before_min`; a null `pm_train` means no PM line. The file is re-read when its mtime changes and a missing or malformed file logs once and yields no train line (located calendar events still work). `commute.json` drops `buffer_min`, `am_travel_min` and `pm_travel_min` (located events use `event_travel_min` plus a fixed 5-minute buffer) and carries the trains renumbered the week of Oct 26, 2026 (AM 6006 to 6016, PM 6021 to 6033).
- **`safe_restart.sh` no longer false-fails and no longer damages `node_modules` on rollback.** It used the repo-local pm2 6.0.14 against a 7.0.3 daemon; the client's "In-memory PM2 is out-of-date" stdout banner broke `jlist` parsing, so health never passed and it rolled back to `main` twice. pm2 is now resolved (`PM2_BIN`, PATH, `/opt/homebrew/bin/pm2`, local last, skipping clients that print the banner), `jlist` JSON is extracted from noisy output, and `pm2 pid bus-core` is an alternate liveness check. `HEALTH_TIMEOUT_S` is env-overridable (default 90, progress logged every 15 s). Rollback skips `npm install` (it removed `@fastify/websocket` and downgraded `ws` on the live tree), stashes tracked changes only, and logs the commands to return. New `--dry-run` and `scripts/tests/test_safe_restart_pm2_noise.sh`.
- **Intercom Needs-you screen: duplicate Got it and unreadable long text.** The web app no longer adds its automatic Got it when an action is already labelled "Got it" (case-insensitive), and the `notify` tool description now says a Got it button is always added so agents should not include one. Tapping the title or body of a Needs-you item opens a scrollable view of the full text with the buttons below and a Back button; a "Tap to read" hint shows only when the text is probably truncated.

### Added
- **Intercom desk mode (E94): agent status ring, leave-by day ring, colour-only quiet face.** New `GET /api/v1/intercom/desk` (surface token, no new public route) and a `desk` WebSocket event (sent after `calendar` on `welcome`, then on change, at most one per 5 s) carry `sessions` (leased cc-pool panes as `{id, title, state, channel, since}` with state working, waiting, stuck, idle or finished; titles only, never message text), `counts` (`working`, `needs_you` = waiting plus stuck) and a server-computed `departure` (`{label, leave_at, kind: train|event, train?, delay_min?}` or null). Departures come from an MBTA Providence/Stoughton timetable in `integrations/intercom/commute.json` (AM and PM trains, travel minutes, buffer, holidays; weekdays only) or from the next timed calendar event that has a location (start minus `adapters.intercom.desk.event_travel_min`, default 20, minus the buffer; a rough estimate, no routing service). New config block `adapters.intercom.desk`; calendar events now carry an optional `location`. The web app gets two swipeable faces (status ring with a breathing amber rim and a tap-for-list view; the day ring with `Leave in N min`, a green/amber/red/pulsing pressure rim, `Late`, a train line and delay handling) chosen by one function, `chooseDeskFace`, and the Quiet screen is now colour only (no text), replacing the clock and count. The dev mock server serves the feed and takes `desk: needs|stuck|delay N|leave N|clear`. Face down turning the screen off is device-only and not part of the web build. See `docs/INTERCOM.md` and `docs/INTERCOM_WEB.md`.
- **`share_context` can target a Telegram forum topic.** New optional `topic` argument (a `thread:<hash>` id or the topic's name) with a Telegram `channel` such as `telegram:peggy` stores the note in that topic's conversation, keyed by the group channel and thread id its inbound messages use, so the topic's session reads it on its next turn. `topic` with `app`, an unknown, malformed or ambiguous topic, and a call from a turn inside the targeted topic are rejected with clear errors; without `topic` nothing changes. A forum topic of a listed bot now reads pending context once it holds a shared note. `POST /api/v1/context` takes `topic`. The tool description changes only after a bus-core restart.
- **Intercom web app: landscape at the Compact's real size.** Rotating the phone shows only the dial, centred, fully visible and clear of the notch; the text field, Send button, caption and size toggle are hidden and return in portrait, and the status dot floats top-left. The dial is drawn at the Compact's physical diameter (1.75 in as documented; `?diam=` overrides) times CSS px per inch (default 160, so 280 CSS px), via `physicalDialSize` in `logic.js`, clamped to the height only if needed. Calibrate with `?calibrate=1` (a 1-inch bar plus +/- buttons) or `?ppi=N`; stored in `localStorage`. Manifest `orientation` changed from `portrait` to `any` (re-add the app to the Home Screen if rotation does not follow). Portrait is unchanged.
- **Intercom web app: notifications (E89, client side).** `apps/intercom-web/` handles the `notification` and `attention` events and the post-welcome snapshot, and sends `notification_ack` and `notification_action` (the latter through the retrying outbox). The Needs-you screen glows amber (urgent pulses), shows the title, a line of body and up to three actions plus Got it, with "1 of N" and swipe or tap to cycle. Info items show a brass dot and "1 note" on the day-dial; the rim gets an amber halo while something needs you; the Quiet screen (22:00 to 06:30 on the device clock) shows "n waiting" and never glows. Screen priority follows the contract; `?demo` gained a notification sequence and the mock server emits notifications. See `docs/INTERCOM_WEB.md`.
- **Per-conversation models and `keep_warm` for cc-pool (E95).** `adapters.cc-pool.<name>.conversation_models` pins a conversation, matched by channel, topic and optional contact, to its own `--model` (resolved through the `/model` catalog, logged as `source=conversation-rule`). It ranks just below a schedule's own model and above agent and global overrides and the pool `model`. A rule with `keep_warm: true` exempts that conversation's pane from idle eviction and the hard-idle sweep, capped at one slot less than the pool's capacity. See `docs/CC_POOL_ADAPTER.md`.
- **Intercom: a glanceable surface that follows a conversation (E90, E91).** A new `adapters.intercom` block defines surfaces (the iPhone web app now, the Compact device later), each with its own token from an env var, that follow one existing conversation such as the Telegram DM with Peggy. A surface message enters that conversation exactly as a Telegram message from the contact would (same contact, channel, topic, session and pane) with `origin: intercom` metadata, a one-line note to the agent and a silent `⌨️` echo in the chat that is never routed back or counted as a reply. The surface always gets `activity` (queued, running, idle, plus the E79 status line) for the followed conversation, and `reply` events for the agent's messages only while an interaction window is open (opened by a surface send, closed `interaction_grace_s` after the agent's turn ends). New routes: `/intercom/` (static web app from `apps/intercom-web/`), `POST /api/v1/intercom/pair` (one-time pairing codes; `scripts/intercom-pair.ts` mints them), `GET /api/v1/intercom/health`, `GET /api/v1/intercom/today` (calendar from `calctl`) and the hello-token WebSocket `/api/v1/intercom/ws` with durable per-surface events, cursor replay and 7-day retention. Migration 044. The Intercom paths skip `bus.auth_token`. `DeliveryWorker` gained an optional `onDelivered` hook. See `docs/INTERCOM.md`.
- **`glance` on `reply` and `send_message` (E90).** An optional one-line summary of at most 100 characters (longer text is truncated) stored in `metadata.glance` for small displays. When the agent passes none, `POST /api/v1/messages` derives one from the body's first sentence. Telegram and the other channels ignore it.
- **Intercom iPhone web app (E93).** `apps/intercom-web/` is a static, no-build web app for the Intercom surface: a round 466-unit dial at true size (1.75 in) with a Large toggle, a 24-hour day-dial, Working, Reply (glance, tap to expand, double-tap to dismiss), Done, pairing and offline screens, typed send, and a `?demo` walkthrough of all nine mockup screens. It pairs through a `#pair=CODE` link, reconnects with backoff and an outbox, installs to the iPhone Home Screen, and ships a dev mock server. See `docs/INTERCOM_WEB.md`.
- **User notifications for Intercom (E89).** A new opt-in `notifications` block (`enabled`, `retention_days`, `api_tokens_env`, `context_to_followed`, `rate_limit_per_min`) adds durable "needs you soon" items for Intercom surfaces. Agents raise, change and clear them with the new `notify`, `update_notification` and `list_notifications` MCP tools; scripts use token-authenticated `POST`/`PATCH`/`GET /api/v1/notifications` (Bearer tokens from `api_tokens_env`, 8 KB bodies, 30 writes a minute per source, outside `bus.auth_token`). Items have a level (`info`, `attention`, `urgent`), up to three actions, an optional `key` that upserts, targets and an expiry, and are stored in the new `notifications` table (migration 045; resolved and expired rows are deleted after `retention_days`). The Intercom WebSocket gains durable `notification` events, an ephemeral `attention` summary (highest active level and count), a snapshot of open items after `welcome`, and the `notification_ack` and `notification_action` frames (a tap sends `[tapped] <label>` into the followed conversation like a surface send, with a note line naming the notification; idempotent on `client_msg_id`). A 60-second sweep expires due items. With `context_to_followed`, what the dial shows is also written as a hidden context-only note into the followed conversation, and a conversation an enabled Intercom surface follows (such as a forum topic) now reads pending context. The Intercom agent note carries notify-versus-message guidance. See `docs/NOTIFICATIONS.md`.
- **Choice buttons in the Mac app (E86).** `choices` on `reply` and `send_message` now render as buttons under the agent's message in the Mac app, as on Telegram, instead of a numbered list: plain labels (E74), styled buttons, and copy and link buttons that act on the Mac alone (E81). A click reaches the agent as `[tapped] <label>` in the same conversation. The chosen button keeps a checkmark, the others are disabled, and the tap shows as a compact "You chose …" note. Command choices such as `/model`'s picker (E54) are buttons in the app too and run the command when clicked, replacing the numbered-list follow-up that any later app message could consume. Only the addressed contact can answer, once. Prompts expire after `adapters.app.choice_ttl_hours` (default 24). Answered and expired state reaches every connected Mac through a new durable `choice` event and shows in history after a reload. The new `choice` WebSocket frame is acked with `queued`, `command` or `rejected` (`already_answered`, `expired`, `forbidden`, `not_found`, `invalid_choice`, `delivery_failed`; a rejected delivery reopens the prompt so you can click again). Migration 043 rebuilds `app_events` to allow the new kind. The app protocol stays version 1. An older Mac app shows these messages with no choices, so update the bus and the app together.

### Fixed
- **`status` works in cc-headless conversation turns.** `mcp__agentbus__status` is now in the turn's `--allowedTools`, next to `reply` and `send_message`. Before, a `claude -p` turn refused the call unless the agent's own project settings allowed it: the status line still showed, but the agent got a permission error back.

## [0.17.0] - 2026-10-28

### Added
- **`share_context`: tell Main something without sending a message (E82).** A new MCP tool (`to`, `body`, `source`, all required) and `POST /api/v1/context` hand a note from an interactive Claude Code session to the Mac app's Main. The app shows nothing: no message, notification, unread badge or sidebar movement, and Main isn't woken. Main's next turn gets the note in its own section of the pending-context block, headed "Context shared with you since your last turn (the user has not seen these)", with its time, age and label, sharing `max_items` and `max_chars` with E69's visible items. The note survives Main's session rotation, `/clear` and a bus restart. Notes older than `adapters.app.pending_context.context_ttl_ms` (default 24 hours, `0` disables) are skipped. A note too long for `pending_context.max_chars` is rejected, not truncated, and a call from a turn in Main itself is rejected. The note attaches to Main's newest session row, open or ended, and changes nothing on it, so it never moves the sidebar (only a Main that has never had a session row gets one created). The call is refused with a clear error unless the app channel routes to `cc-headless` or `cc-pool`, the runtimes that read shared context. Journaling keeps the note: windows render it as `[Context shared by <label>, not shown to the user] <body>` (never a human message), and every journaler, including the ones that resume the agent's own session, gets the notes since the journal cursor in its prompt. Main only; Telegram DMs and named topics are not reached.

- **An agent's Telegram DM can be a primary conversation on cc-pool (E83).** List the DM's exact channel under `agents.<id>.pending_context.channels` (for example `telegram:peggy`; off by default; never groups, forum topics or other bots) and the agent behaves there as it does in Main: a routine's message sent into the DM reaches its next turn as dated context (time, age, source), and `share_context` takes a new `channel` argument (default `app`) to hand it a hidden note you never see in Telegram, even when no pane is leased (a message-less placeholder session is created if the DM has none, and the first real message still starts a fresh Claude session). `share_context` refuses a Telegram bot that isn't configured and a contact with no Telegram identity. A new pipeline stage attaches the block to the pane's message, `formatMessagesForSampling` renders it once per batch outside `<agentbus-system>`, and the watermark moves when the pane acks the message, so a message that is parked, dead-lettered or never delivered leaves the context pending. The `pending_context` limits can now be set per agent under `agents.<id>.pending_context`, falling back to `adapters.app.pending_context`. `share_context` also works when Main is served by cc-pool. A listed DM is exempt from `pipeline.topic_rules`, which would otherwise move some of its messages to another conversation. New `pending_context` reserved metadata key, dropped at every ingress.
- **A pane's own replies are no longer mistaken for foreign sends, and a routine's name reaches the agent (E83).** The bus now stamps `metadata.origin` for a send from a cc-pool pane as a turn in the send's own conversation (a `reply` names it, so a reply that outlives its pane's lease is still its conversation's own), else in the conversation its pane is leased to, replacing whatever the pane sent. An explicit `source` is kept; otherwise a routine pane's send is labelled with the schedule's name, as cc-headless labels its own. Before, every pane send was stamped `external`, as "another agent session". A send into a listed DM is now logged in the DM's `general` conversation even when a newer registry row exists for the same contact and channel.
- **`AGENTBUS_URL` points a tools-only `cc.ts` at a remote bus (E83).** A Claude Code session on another machine can use the MCP tools, including `share_context`, against a bus that isn't on 127.0.0.1; with the override set, only the environment's token (`AGENTBUS_BUS_TOKEN`, `AGENTBUS_TOKEN` or `AGENTBUS_TOKEN_FILE`) is sent, and only to that URL; the local config's `bus.auth_token` never goes to another host. The bus speaks plain HTTP, so use an SSH tunnel or an HTTPS proxy. Unset, nothing changes.

- **Telegram integration enhancements (E81).** Nine stories on the Telegram adapter and MCP tools. Send options: `reply` and `send_message` take `silent` (no notification sound), `no_preview` (no link card) and `pin` (pin after sending). Buttons v2: `choices` items may be objects `{label, style?, copy_text?, url?}` (copy-to-clipboard and link buttons, colored buttons); after a tap the chosen button stays visible and disabled; plain-string `choices` behave exactly as in E74 (migration 041, `choice_prompts.buttons`). New tools: `edit_message` (edit a sent message in place, by the bus id `reply`/`send_message` returned), `pin_message` and `unpin_message` (silent by default, `unpin_all` for a topic; a missing Pin Messages right is reported readably), `send_location`, `send_venue`, `send_contact`, `send_document` (path allow-list `send_paths`, symlinks resolved before the check, 50 MB / 10 MB limits, caption 1024), `ask_input` (location, contact, person or text prompt; answers arrive as inbound messages linked to the prompt) and `send_rich` (native rich messages: tables, collapsible sections, button rows, up to 32768 characters, split at block boundaries; plain-text fallback with tables as `label: value` lists). The adapter now forwards location, contact and shared-user messages from allow-listed senders. Every new send tool has a plain-text fallback off Telegram (`send_document` reports unsupported). Migrations 040 (`outbound_messages` registry, 30-day retention), 041 and 042 (`input_prompts`). Spike findings, including that the share buttons work only in private chats and message effects are rejected in groups (so `effect` was not built), are in the epic. See `docs/MCP_TOOLS.md` and `docs/TELEGRAM_ADAPTER.md`.
- **`/model` slash command (E54).** Shows or changes the model of the agent the current chat routes to (`cc-pool` or `cc-headless`) from any channel: `/model` (current model plus a picker), `/model opus`, `/model haiku 4.5`, `/model <model-id>`, `/model reset`, and `/model list`. Family and version queries resolve to a concrete model ID, which is stored as the agent-scoped model override. For `cc-pool`, a chat that holds a live pane between turns has it switched at once (`PoolManager.applyModelNow`: in place, else a relaunch) and the reply says how or reports the failure; otherwise the pane switches at its next message. See `docs/SLASH_COMMANDS.md`.
- **Pool switches a live pane in place and answers Claude Code's `Switch model?` prompt (E54).** For an idle pane, `/model` types `/model <id>` into the session, waits (bounded) for the prompt, sends the key `1` through tmux only while the prompt (header `Switch model?` plus a numbered `1. Yes, switch to <model>` line) is on screen, never `2`, and verifies the idle composer returned, so the Claude session is kept. A pane mid-turn is never typed into (the switch waits for the next message); any failure falls back to the `--resume --model` relaunch and the reply says why. A `--model` launch keeps the same guarded check as a safety net. `model_confirm_pattern` (cc-pool config) overrides the header regex.
- **Command choices ride the E74 buttons (E54).** A bus command can return `choices`. On Telegram they use the E74 mechanism: each choice may carry a slash-command payload (`metadata.choice_commands`, stored in the new nullable `choice_prompts.commands` column, migration 039), and a valid tap runs that command as the user's own message after the usual allow-list, addressee, expiry and single-answer checks. Plain E74 prompts are unchanged. Every other channel gets a numbered list and a reply such as `2` runs that choice (10-minute capture). Lists are clipped to E74's 8 choices of 64 characters.
- **`models.catalog` config (E54).** Optional list of extra or replacement model catalog entries (`id`, `family`, `version`, `label`, `deprecated`) for `/model`, so a new model works without a code change. Built-in catalog: Fable 5.1, Opus 5.5, Sonnet 5.5, Haiku 5.5, with earlier Opus, Sonnet and Haiku releases marked deprecated.
- **Succinct live status lines (E79).** While an agent works, Telegram's draft message now shows a short fixed phrase such as "Checking the calendar", "Reading a file" or "Searching the files" instead of the tool name and its arguments. One data file, `scripts/hooks/tool-status-phrases.json`, maps tools (generic tools, MCP tools by prefix, and `Bash` by its command word: `calctl`, `imsg`, `capos`, `remindctl`, ...) to 2-5 word phrases, and both `cc-headless` and the pool hook (`agentbus_tool_status_hook.sh`, read with jq) use it, so they say the same thing. Nothing from a tool's input (paths, commands, message text) is ever put in a line. Each phrase replaces the previous one instead of piling up, and an unchanged phrase causes no edit. `tool_status.mode: raw` (config) or `AGENTBUS_TOOL_STATUS_MODE=raw` (pool hook) restores the old raw lines.
- **`status` MCP tool (E79).** An agent can set its own status line (`text`: 1-5 plain words, at most 40 characters, sanitised). It holds for the rest of the turn, replacing the fixed phrases, until the next `status` call; the `status` call itself never produces a line, and nothing is shown after delivery or on email. See `docs/MCP_TOOLS.md`.
- **`/pool` marks your window and `/pool kill` replaces it (E80).** `/pool` now flags the pane serving the chat you typed it in with `◀ this chat`, or says no pane is serving it. `/pool kill` kills that pane's window even mid-turn and replies with the pane name (and notes a cut-off turn); your next message acquires a fresh window and resumes the same Claude session. The in-flight message is marked delivered so it is not replayed, and messages still waiting for the dead pane are re-parked and routed to a fresh pane. With no serving pane it does nothing. See `docs/SLASH_COMMANDS.md`.

### Changed
- **The transcript visibility filter is split (E82).** `VISIBLE_TRANSCRIPT` (app history, replay, unread, the transcript API and search, quotes) now also hides `metadata.context_only` rows; the new `NOT_SYSTEM_ONLY` is what pending context uses. `context_only` joins the metadata keys dropped at `POST /api/v1/messages` and `POST /api/v1/inbound`.
- **Unread counts ignore hidden outbound rows (E82).** A session's `unread_count` now applies the visibility filter, so an outbound `system_only` or `context_only` row no longer counts as unread.

### Fixed
- **The Mac app's composer handles long drafts properly.** Your draft stays where you left it when you click away (for example to copy text from a message) instead of jumping back to its start. The scroll wheel scrolls it, focused or not. When focus returns by keyboard or Reply, the insertion point is at the end of the draft; a click puts it where you click. Text re-wraps when you resize the window instead of running under the send button, and the caret and the bottom of the last line are no longer clipped.

## [0.16.0] - 2026-10-27

### Added
- **Telegram choice buttons (E74).** `reply` and `send_message` take an optional `choices` argument (1-8 labels, each non-empty and at most 64 characters). On Telegram the labels render as tappable inline buttons; a tap edits the message to show `You chose: <label>`, removes the buttons, and reaches the agent as an ordinary inbound message `[tapped] <label>` in the same conversation and topic (with `metadata.choice_prompt_id` and `reply_to` set). Only the addressed contact can answer; a second tap, a tap after expiry and a tap by anyone else are rejected with a toast and deliver nothing. Prompts expire after 24 hours (`choice_ttl_hours` on the Telegram adapter config) and a sweep clears expired keyboards, also once after startup. On other channels `choices` is appended to the body as a numbered list. Migration 038 (`choice_prompts`). E51 Approve/Deny buttons are unchanged. See `docs/TELEGRAM_ADAPTER.md` and `docs/MCP_TOOLS.md`.
- **The Mac app's Main is one continuous conversation (E69).** Main is listed once, never under Earlier, with all its history across Claude sessions. The bus refreshes Main's Claude session after `adapters.app.main_idle_rotation_ms` (default 12 hours; `0` turns it off) with no message from you and no reply from Main's agent, journaling the old one; `/clear` does the same at once. Scrollback, unread count and draft carry over, and the app shows a "New context" divider ("after 12 h idle", "/clear") where each new session starts. In Main, that divider replaces the separate "Cleared with /clear" line; other conversations keep it. Protocol: sessions and messages carry `conversation_id`, Main's history pages across its rows and returns `boundaries`, the rotation `session` event carries `rotated`, Main's read marker is per conversation, and a send naming an ended Main row goes to Main. Migrations 036 and 037.
- **Main's agent catches up on messages sent from elsewhere (E69).** When you reply in Main, a `cc-headless` agent first gets every message a scheduled routine or another agent session sent to Main since its last turn, as a dated context block (time, age, source; capped by `adapters.app.pending_context.max_items`, default 10, and `max_chars`, default 4000). The message you replied to is marked.
- **Outbound origin and `send_message` `source` (E69).** `reply`, `send_message` and `send_email` always stamp `metadata.origin` (the turn and conversation they came from, or `external`), replacing any caller value. `send_message` takes an optional `source` label, such as `Ambient scan`; `AGENTBUS_SOURCE_LABEL` on an MCP server sets a default. A `cc-headless` turn fired by a schedule is labeled with the schedule's label (or its id), so its messages to Main show where they came from; a per-call `source` still wins.
- **Agent replies to earlier messages show a quote in the Mac app (E69).** When the agent replies to an earlier message rather than your latest one, the app shows the quote above its message; click it to jump to the original. Reply lines in the agent's prompt now include the quoted message's time and source.
- **Slack channel, outbound only (E76, S76.0).** Agents can DM you in Slack with `send_message(channel: "slack")`. AgentBus posts `{slack_user_id, message}` to an n8n webhook you run, signed with a short-lived HS256 JWT, and n8n sends the DM from its Slack bot, so AgentBus never needs a public address or a Slack token. Configure `adapters.slack` (`webhook_url`, `jwt_secret`) and `contacts.<id>.platforms.slack.user_id`. Failed sends retry while n8n is down. Receiving Slack messages comes later in E76. Setup: `integrations/n8n/slack-relay/README.md`.
- **The freshness hook can deliver `recent.md` itself (E73).** An agent whose `CLAUDE.md` no longer imports `@memory/recent.md` and that registers `agentbus_recent_memory_hook.sh` for `SessionStart` and `UserPromptSubmit` gets the whole file the first time a Claude session id is seen and again after `/compact`, then only new entries, and nothing when it is unchanged (`/clear` starts a new session id, so it gets the whole file). Claude Code re-attaches a changed imported file in full on every resumed `claude -p` turn (about 260 KB over 33 Baxter turns), so this suits `cc-headless` agents and agents also used from the Claude Code desktop app. The hook now sends SessionStart's start reason (`source`); `AGENTBUS_AGENT_ID=<agent>` in the hook command names the agent for sessions the bus doesn't know, and optional `AGENTBUS_RECENT_FILE` makes the hook print `recent.md` from disk on startup, clear, compact or fork when the bus can't be reached. The bus picks import or hook mode per agent from its `CLAUDE.md`, and the setup check and `/journal` report the delivery as `import`, `hook`, both or none. Agents that keep the import are unaffected. The `memory:recent-not-imported` advisory (key unchanged) now means "not delivered" and clears when either the import or the hook delivers `recent.md`.
- **The app protocol's `send` frame accepts `reply_to` (E72, bus half).** A client can reply to a whole message by id. The bus resolves it to a visible transcript message for the same contact and agent and gives the agent a `[Replying to you|agent: "…"]` line (first 200 characters). History and `message` events carry an optional `reply_to {message_id, sender_name, text}` on such messages. An unknown or foreign id is rejected with `reply_target_not_found`. Additive protocol-v1 field; an older bus silently drops it.
- **Reply to a selection in the Mac app (E72).** Select text in any message, then right-click → **Reply** or press ⇧⌘R. The selection is added to your draft as a Markdown quote (`> ` before each line), keeping bold, italic, code, links, headings, and lists, and the cursor lands after it so you can type your answer. Quote several messages in one draft by replying again. The agent sees the quote as part of your message.
- **Reply to a whole message in the Mac app (E72).** Right-click a message with nothing selected and choose **Reply**. A "Replying to…" bar appears above the composer (✕ or Esc cancels), and the agent sees what you replied to above your message. Your sent bubble shows a "Replying to…" note that scrolls to the original when you click it, loading older history if needed. Retrying a rejected reply keeps it; if the original is no longer available, Retry sends your message without it. Needs the bus from this release to carry the reference.
- **Telegram forum topics now give a new session the topic's name and pinned message.** The bus records `pinned_message` / topic create and rename service updates, and the first message of each new session carries a `[Topic context]` block. Telegram offers no per-topic pin lookup, so pins made while the bus wasn't running are picked up on the next pin. See `docs/TELEGRAM_ADAPTER.md`.
- **`make pool-kill`** ends the cc-pool tmux session, killing every pool pane.

### Changed
- **`/clear` in the Mac app's Main keeps Main's scrollback (E69)** instead of moving it to Earlier. The confirmation says so. This supersedes E63 S63.3 for Main.
- **Mac app messages are selectable as a whole (E72).** Agent replies and your own messages are now drawn in a native text view, so you can drag-select across paragraphs, headings, quotes, and list items (including bullets and numbers), extend a selection with Shift-click, and double-click-drag by word, instead of one block at a time. A selection stops at a fenced code block, which keeps its own Copy button. Your own bubbles now render block quotes, lists, and headings.
- **Freshness hook injects only new journal lines.** When `recent.md` changes during a live session (an agent that imports it), `agentbus_recent_memory_hook.sh` now adds just the entries appended to each day's journal since that session last saw it (a whole day when it's new or was rewritten), instead of the full file. The midnight rollover alone adds nothing. Migration 035 (`memory_recent_seen.content`); a session tracked before it gets the full file once.

### Fixed
- **The bus no longer starts a stray claude-code adapter inside its own process.** `cc-headless` imported the message formatter from `src/adapters/cc.ts`, and importing that entrypoint ran its startup code in bus-core: it loaded config, attached an MCP server to the bus's stdio, and polled for `agent:claude` (logging `claude-code adapter ready — polling … for agent:claude`). `cc-headless` now imports the formatter from `src/adapters/message-format.ts`, and `cc.ts` only starts when run directly. Prompts are formatted exactly as before.
- **Proactive sends to the Mac app's Main no longer create a new Main session each time (E69).** A Main that had only received scheduled messages was closed after 30 minutes and moved to Earlier, so each scan started a new Main, and a reply started yet another Claude session that had never seen the scan. Main is now exempt from the 30-minute teardown.
- **The Mac transcript keeps its last message in view when the composer grows (E75).** Adding lines to a draft raised the composer over the bottom of the newest message. If you were at the bottom, the transcript now scrolls up with it.
- **Shift-Return and Option-Return in the Mac composer insert the line break at the cursor (E75).** The line break used to be added to the end of the draft, so pressing it mid-draft put it in the wrong place and left the cursor behind. It now goes where the cursor is, replaces any selected text, leaves the cursor after the break, and ⌘Z undoes it in one step.
- **The freshness hook no longer resends a whole day of journal when `recent.md` is over its budget and the cut point moves.** The oldest included day keeps only the end of its journal, so as newer days grew its start moved and the hook sent the whole day as "rewritten" (16,785 characters on Baxter when about 700 were new). It now compares the day line by line and sends only the new entries, or nothing for that day when the cut moved and nothing was added. The same comparison covers an entry inserted in the middle of a day (for example above the last entry, which used to resend the whole 25 KB day as "rewritten" for three new lines): only the inserted lines are sent. A day with a changed or removed line, or whose lines mostly don't match what the session saw, is still resent whole.
- **The Mac app's Copy button on agent replies is reachable (E72).** The hover area now covers the whole message, so moving the pointer from the timestamp to **Copy** no longer hides the button first. **Copy Message** is also in the right-click menu of agent replies and your own messages, and is available as a VoiceOver action. Hovering a message no longer re-parses and rebuilds its text.
- **A `cc-pool` pane no longer fails to launch when its shell or `claude` starts slowly.** The pane waits for a new window's shell to finish its startup output before typing the launch line, and polls for the development-channels prompt until the launch deadline instead of giving up after `launch_ack_delay_ms` (now deprecated and ignored). A prompt that rendered late was never dismissed, so readiness timed out and the pool relaunched the pane in a loop.
- **A failed pane launch no longer deletes the MCP config and system-prompt files its launch line points to.** A shell that ran the line late failed with `MCP config file not found`. Scratch files older than a day are pruned at the start of each launch.

## [0.15.0] - 2026-10-06

Pre-1.0 minor release **with breaking changes**: the legacy structured memory store is removed (migration 031 drops its tables), the Anthropic-API summarizer and its config keys are retired, and the sessions API no longer returns a `summary` field. See Removed.

### Added
- **Slash commands are forwarded to the provider (E71).** A `/name` the bus doesn't define now goes to the provider that runs the conversation (`cc-pool` or `cc-headless`) instead of replying `Unknown command`. `//name` forwards a name the bus also defines, such as `//clear`. A `cc-pool` pane gets the command typed in and replies with a pane snapshot; `cc-headless` runs it as its own `claude -p` turn and replies with the command's output. Bus commands (including `/journal`, `/feedback`, `/clear`, `/stop`, `/status`) are always handled by the bus. Conversations on the `claude-code` MCP adapter keep the `Unknown command` reply.
- **`/keys` command: send keystrokes to a pool pane from chat (E71).** `/keys Escape` sends to the pane leased to your conversation; `/keys @2 Down Enter` targets pane 2. Key names such as `Enter` and `C-c` are sent as keys, other words as text. The reply is a snapshot of the pane.
- **Self-edit proposals (E68).** Agents can propose changes to their protected files with the new `propose_change` MCP tool (`POST /api/v1/proposals`; `GET /api/v1/proposals[/:id]`) or `proposals[]` in a script journaler's stdout. Each owner gets a new kind of approval request (`self-edit`) on Telegram with the rationale, evidence and a compact diff, Approve/Deny only, valid 7 days; the first answer wins. On approve the bus writes the file itself if it hasn't changed since the proposal (otherwise the proposal is stale and the agent may propose again); a denial becomes feedback for the agent. At most 3 proposals per agent per day. Migration 033 (`self_edit_proposals`).
- **Protected paths (E68).** `agents.<id>.protected_paths` (default `CLAUDE.md`, the files the runtime's `system_prompt` imports with `@path`, `skills/` and `.claude/`; the memory dir is never protected) lists what an agent may not edit itself. cc-headless journaling and consolidation turns deny edits to them (`--disallowedTools Edit(//<abs path>)`, which Claude Code also applies to the Write tool; these turns also run without Bash), scripts get `protected_paths` (the reference script denies them too), and the bus hashes protected files before and after every journal run, raising a `protected-paths:unapproved-change` warning to the owners when one changed without an approved proposal. `/journal` lists them.
- **Feedback events and `/feedback` (E68).** The bus now records what went wrong for each agent in a new `feedback_events` table (migration 032): `/feedback <text>` (acknowledged at once, never delivered to the agent as a message, no immediate journal run), every denied approval request, and tool errors (failed tool calls in cc-headless turns, and agent messages that couldn't be delivered). A conversation's next journal run receives its events as `feedback[]` (script payload, System Message and cc-headless prompts) and consumes them; `/feedback` and denied approvals make it eligible even below `min_human_messages`. Consolidation gets cross-conversation counts and the most frequent corrections.
- **Memory consolidation (E68).** Each agent with `agents.<id>.journaling` now gets a nightly consolidation pass (`journaling.consolidation`, default cron `0 3 * * *`, on its own timer) through its journaler chain: it promotes recurring patterns into `MEMORY.md` and typed topic files, merges duplicates (newer wins), keeps `MEMORY.md` within the native 200-line / 25 KB limit, archives (never deletes) stale content and dailies older than 30 days to `memory/archive/`, and checks for corrections that keep recurring. A pass is skipped when nothing was journaled since the last one; `/journal consolidate` runs one now. cc-headless runs it as a fresh `claude -p` in the agent's working dir, System Message in the owner's default conversation, and scripts get `kind: "consolidate"` with a `consolidation` object (the reference script supports it). Failures raise `journaling:consolidation-exhausted`. See `docs/AGENT_LEARNING.md`.
- **Memory setup checks and guide (E67).** `/journal` now shows how the agent's memory loads and warns when its `CLAUDE.md` doesn't import `recent.md`, when `autoMemoryDirectory` is set where Claude Code ignores it, or when the memory dir is missing; the bus logs the same warnings at startup. New user page: How memory is organized.
- **Recent-memory freshness hook (E67).** `scripts/hooks/agentbus_recent_memory_hook.sh` (`UserPromptSubmit`, and `SessionStart` for an exact baseline) asks the new `GET /api/v1/memory/recent?harness_session_id=…` and adds the agent's `recent.md` to the prompt only when it changed since that Claude session last saw it, so long-lived cc-pool panes see new journals without a restart. The bus resolves the agent from the session id; nothing per-deployment to edit. Migration 027 (`memory_recent_seen`).
- **`memory/recent.md` (E67).** The bus keeps a generated digest of each agent's last `lookback_days` of daily journals, newest first, within `recent_budget_chars` (truncation marked), in the agent's memory dir. It is rewritten (atomically, only when changed) at startup, after every successful journal run and at local midnight. Journalers are told not to edit it. Import it from the agent's `CLAUDE.md` with `@memory/recent.md`.
- **Per-agent memory layout (E67).** `agents.<id>.memory` sets `dir`, `index_file`, `daily_subdir`, `lookback_days` (default 3) and `recent_budget_chars` (default 20000) for any runtime, and journaling hands journalers that memory dir. The `adapters.cc-headless.memory` block still works as a deprecated fallback, with a startup warning. See `docs/AGENT_MEMORY.md`.
- **Per-agent journaling config (E66).** `agents.<id>.journaling` sets the journaler `chain`, `threshold_ms`, `ceiling_ms`, `min_human_messages` (default 2), `timeout_ms` (default 5 min), `model`, `prompt` and per-journaler settings. A chain no journaler of the agent's runtime can run stops the bus at startup; a chain that can run out of options raises a `journaling:chain-can-exhaust` advisory. See `docs/JOURNALING.md`.
- **Journaling engine for every runtime (E66).** One evaluation path replaces the headless-only sweep: pause (re-anchored by turn ends), ceiling, session close, `/clear`, cc-pool eviction and hard-idle release, and bus shutdown all ask for an evaluation. Final triggers are persisted and survive a restart. One journal run per agent at a time. A per-session journal cursor (migration 026) means nothing is journaled twice; it advances only when a run succeeds. Every journaler attempt is recorded in a new `journal_runs` table (kept 90 days), and a chain where every journaler fails raises `journaling:chain-exhausted` (critical after 3 in a row or a day of backlog).
- **cc-headless journaler (E66).** Journal runs resume the session's Claude transcript with the journaler's own `model`, for `cc-headless` sessions (through the instance, serialized with live turns) and now also `cc-pool` sessions (`claude -p --resume <id> --fork-session` in the pool's working dir, with no MCP servers). Delivery tools are disallowed during the turn, the transcript must still be on disk, cost and tokens are recorded, and a turn that outlives its timeout, or that the chain runner gives up on, has its whole process group killed.
- **Script journaler (E66).** `agents.<id>.journaling.script` runs your own executable with the conversation as versioned JSON (`version: 1`) on stdin: no shell, the agent's working dir as cwd, a minimal environment (`PATH`, `HOME`, `AGENTBUS_*`, your `env`; none of the bus's secrets), and exit codes `0` done, `3` nothing to do, `75` unavailable. Timeouts kill the script's process group. The new reference script `scripts/journalers/claude-p-journal.sh` hands the conversation to `claude -p` and sends `X-Bus-Token` from `AGENTBUS_BUS_TOKEN` when it calls the bus.
- **System Message journaler (E66).** On runtimes with a live, dedicated session (`cc-pool` panes), the bus asks the agent itself to journal in a bus-originated `<agentbus-system kind="journal">` block and waits for the new `journal_complete` MCP tool (`POST /api/v1/journal/complete`; stale run ids are rejected). While the run is open, new messages for the conversation wait in the queue and the sender gets one busy notice (the Mac app's queued state, Telegram's status line, a short text elsewhere, nothing on email), and the agent's outbound sends are refused with `409 journal_run_in_progress`. It only starts when the agent is idle; a timeout moves the chain on.
- **`/journal` and journaling observability (E66).** `/journal` shows the conversation's and agent's journaling status (last journal, waiting messages, chain, failures, backlog, hook health, open advisories), `/journal runs [n]` lists recent attempts with journaler, outcome, fidelity and cost, and `/journal now` journals the conversation right away (respecting what was already journaled). `GET /api/v1/journal/runs?agent=…` returns the run records, and `/api/v1/health` gains a `journaling` summary (backlog age, consecutive failures, last failure). Each run's log line now includes fidelity, files changed and cost.
- **Journal hook and events endpoint (E66).** `POST /api/v1/journal/events` takes `turn-ended`, `pre-compact`, `session-end` and `clear` from harness hooks and resolves the agent from the Claude session id. The new `scripts/hooks/agentbus_journal_hook.sh` (Stop, PreCompact, SessionEnd) needs no per-agent edits, saves a transcript snapshot before compaction or `/clear` for the next journal run, and sends `X-Bus-Token` from `AGENTBUS_BUS_TOKEN` (like the other hooks; `AGENTBUS_TOKEN` and `AGENTBUS_TOKEN_FILE` also work) through curl's stdin. A turn-ended hook that stops reporting raises a warning advisory.
- **Owner contacts (E65).** Each agent can list its owners under `agents.<id>.owners` (`channel` and `contact_id`). Owners receive bus advisories about the agent. The bus refuses to start if an owner isn't a configured contact. See `docs/ADVISORIES.md`.
- **Bus advisories (E65).** The bus can raise advisories about an agent (`info`, `warning`, `critical`), each with a remediation hint. There is one advisory per condition: raising it again updates it, a higher severity escalates it in place, it resolves when the condition clears, and a recurrence opens a new one. Stored in a new `advisories` table (migration 025).
- **Advisory delivery (E65).** On `cc-headless` and `cc-pool`, `info` and `warning` advisories ride along with the owner's next message in a bus-originated `<agentbus-system>` block, and a `critical` one wakes the agent with a system-only turn in the owner's default conversation. On runtimes without system messages (`claude-code`), or when a system turn can't start, the bus messages the owners directly. Failed proactive deliveries are retried. The agent acknowledges with the new `advisory_ack` MCP tool (`POST /api/v1/advisories/:id/ack`). Inbound text can't forge the block: look-alike markers are neutralized and the reserved `system_blocks` / `system_only` metadata keys are dropped from inbound and `POST /api/v1/messages` requests.
- **Advisory visibility (E65).** `/status` lists active advisories, and `GET /api/v1/advisories?agent=…&state=…` and `GET /api/v1/advisories/:id` return them.
- **Runtime capability taxonomy (E64).** The bus now knows what each agent runtime (`cc-headless`, `cc-pool`, `claude-code`, other polled harnesses) supports: system turns, schedules, session resume and fork, exclusive sessions, a live agent, native memory, context injection and hook events. `/status` gains a `Runtimes:` section and `/api/v1/health` a `runtimes` object. Live checks cover a pane still leased to its conversation, a Claude transcript still on disk, and a harness still polling. Features can declare required capabilities and get a startup error for impossible configurations. See `docs/RUNTIME_CAPABILITIES.md`.
- **Documentation site.** User documentation built with VitePress from `site-docs/` and published at `/docs/` alongside the landing page: getting started, concepts, every shipped channel and runtime, features, configuration/HTTP API/MCP tool/slash command reference, and operations. `npm run docs:dev` previews it and `npm run docs:build` builds it; the Pages workflow now builds the docs and deploys them with the landing page.
- **Native AgentBus macOS client (E62, in progress).** SwiftUI/XcodeGen source adds Keychain setup, resilient app protocol, SwiftData cache, conversations, files, notifications, and Dock unread state. Xcode and live work-laptop acceptance remain pending.
- **Cross-channel app continuation (E60).** App messages can continue a listed Telegram, email, or Siri session with replies returned to the app. Resumable Earlier sessions fork into a new app topic while preserving the original history and active session.
- **Proactive app delivery (E61).** Scheduled work can notify Main or an existing named app topic while the client is offline. Agent session tools expose app titles, and missed cron and one-off work follows documented wake behavior.
- **Mac app adapter and client API (E59).** Authenticated local WebSocket and HTTP routes provide durable message/session replay, app topics, read state, uploads, health, and command discovery. Offline app delivery persists before queue acknowledgement.
- **Parallel `cc-headless` conversations (E58).** One agent can run turns in separate conversations concurrently. Each instance defaults to five live children, with one slot reserved from user turns for scheduled and journaling work. `/status` and health report running and waiting counts; activity subscriptions expose queued, running, and idle states.

### Changed
- **Unknown slash commands on `cc-pool` and `cc-headless` reach the agent's CLI (E71).** A mistyped bus command is reported by the provider, not the bus.
- **Journal and consolidation turns run without Bash (E68).** Every journal and consolidation turn the bus spawns (cc-headless, cc-pool and the reference script) now has `Bash` in `--disallowedTools`, even with no protected paths. A live check showed Claude Code's `Edit(path)` denies don't stop shell redirects (`echo x >> CLAUDE.md`), and a model denied the Edit tool fell back to one. Normal conversation turns keep Bash; System Message journal runs can't be restricted and rely on the protected-path hashing advisory.
- **Journaling doesn't re-record what the agent already saved.** The default journaling prompt now tells the journal run to skip anything already in memory, or correct or update it, since agents capture important information during the conversation. The recommended `CLAUDE.md` steering line changed to match: capture important information as you go (high-stakes items immediately); journaling is the safety net and the place for reflection. Agents with a custom `prompt` are unaffected.
- **Stale and expired self-edit proposals become feedback (E68).** When a proposal can't be applied because its file changed, or expires unanswered, the agent's journalers get a `lapsed-proposal` feedback event naming the file and the reason, so it can propose again if still relevant. Migration 034 rebuilds `feedback_events` to allow the new kind; script journalers can now see `kind: "lapsed-proposal"` in `feedback[]` and `consolidation.feedback.counts`.
- **Missing `recent.md` import is now an advisory (E68).** When an agent loads memory natively but its `CLAUDE.md` doesn't import `@memory/recent.md`, its owners get a `memory:recent-not-imported` warning advisory, not just a startup log line and a `/journal` note. It resolves itself once the import is there (checked at startup, on `/journal`, after each journal run and every 15 minutes).
- **Approval messages show a body and a date (E68).** Telegram approval notifications now include a request's `raw_context.details` when a backend provides one, and show the deadline's date for requests that live longer than a day.
- **`/api/v1/health` reports `degraded` when journaling is critical** (3 failed journal runs in a row for an agent, or a day of unjournaled conversation), so an uptime monitor on the top-level `status` catches it.
- **cc-pool eviction no longer waits for journaling.** When a busy pool hands an idle conversation's pane to another conversation, the pane is released and reused immediately and the old conversation is journaled in the background from its transcript on disk, so the incoming message is no longer parked. Hard-idle release still waits (bounded) for the journal.
- **Claude Code runtimes load memory natively (E67).** cc-headless and cc-pool now point Claude Code's auto memory at the agent's memory dir (`--settings autoMemoryDirectory`, no per-agent setup) instead of the bus injecting `MEMORY.md` and the dailies; `CLAUDE_CODE_DISABLE_AUTO_MEMORY` is no longer set for headless, and memory blocks no longer go through the context ledger. Recent dailies now come from `@memory/recent.md` in the agent's `CLAUDE.md`, so **add that import** or the agent stops seeing its recent journals. `agents.<id>.memory.native: false` keeps bus injection on cc-headless (index plus `recent.md`).
- **cc-pool release waits for the journal (E66).** Hard-idle release and LRU eviction now wait for the conversation's journal run, bounded by the journaling timeout, before the pane is cleared or killed. A hard-idle pane whose conversation comes back meanwhile is kept. On eviction, a message for the incoming conversation is parked (and delivered once the pane is up) rather than holding up the inbound pipeline.
- **Deprecated: `scripts/hooks/agentbus_precompact_snapshot.sh` (E66).** The generic journal hook replaces it.
- **Journaling eligibility (E66).** A pause or ceiling now journals a conversation only after 2 new human messages (`min_human_messages`); scheduled jobs, slash commands and agent messages don't count. Single-message conversations are journaled on `/clear`, session end, bus restart, or after 24 h. This applies to existing `cc-headless` agents too.
- **Deprecated: `adapters.cc-headless.journaling` (E66).** It still works for agents without `agents.<id>.journaling` (mapped to `chain: [cc-headless]`), and the loader logs a deprecation warning when it's set.
- **`/clear` journals through the engine (E66).** It fires the persisted `clear` trigger instead of a fire-and-forget headless turn, and replies "Journaling is not set up for this agent" when the agent has no journaling settings.
- **cc-pool Stop hook (E66).** `scripts/hooks/agentbus_stop_hook.sh` no longer needs a hardcoded `POOL_AGENT_ID`: it posts `turn-ended` to `/api/v1/journal/events`, which finds the pane by Claude session id. It reads `AGENTBUS_URL` and sends `X-Bus-Token` from `AGENTBUS_BUS_TOKEN` (or `AGENTBUS_TOKEN`).
- **Landing page rewritten for users.** `site/index.html` now leads with what you can do with your agent (reach it from Telegram and email, schedules and reminders, separate conversations, approvals, `/stop`, live progress) in plain language, and links to the documentation site at `/docs/` instead of listing terminal commands.
- **Mac client UI matches the approved design (E62).** Sidebar rows with channel symbols and working/queued/unread/read-only state, slot-usage footer, toolbar Stop/inspector/More with an offline retry pill, block Markdown with copyable code, send-state and arrival labels, live tool trails that collapse into the reply, a floating glass composer with attachment tokens and slash-command popover, inspector with agent slots, tabbed Settings, per-session windows, and Session menu shortcuts. ⌘N creates an empty conversation directly; there is no title sheet. Activity frames' `tool_lines` and slot counts are now decoded.
- **Mac client compatibility (E62).** The native app now targets macOS 26.5 with Xcode 26.6, matching the work laptop.
- **`/stop` is scoped to its conversation.** In Telegram, stopping one topic no longer interrupts another topic for the same contact. A waiting turn can also be cancelled. Journaling turns share an agent-wide lane, and turns in one conversation never overlap after early delivery.

### Fixed
- **Hook scripts used two token conventions.** The approval and tool-status hooks now resolve the bus token the same way as the journal and stop hooks (`AGENTBUS_BUS_TOKEN`, else `AGENTBUS_TOKEN`, else `AGENTBUS_TOKEN_FILE`) and read the bus address from `AGENTBUS_URL`, so no hook needs editing for a non-default port.
- **`/clear` on cc-pool kept the pane's Claude context.** `/clear` ended the bus session, but the leased pane kept its Claude context, so the next message continued the old conversation. Now `/clear` journals the session (final trigger), then detaches and clears (or kills, per `on_evict`) the pane, so the next message starts a fresh session.
- **Bus-originated turns showed up as messages from the owner.** A critical advisory's system-only turn (and now a journal run's instruction) was logged as an inbound message from the owner and appeared in the Mac app's Main. These turns are now hidden from app history, replay events, topic titles and the session list, from `GET /api/v1/sessions/:id/transcript` and transcript search, and from journal windows, and kept in the database with their `system_only` flag for debugging.
- **cc-pool could type its launch command into a still-running Claude session.** After an `on_evict: clear` release or a bus restart, the old `claude` keeps running in the pane, and reusing the pane sent the launch line (`claude --resume …`) to that session as a chat message. A launch now reuses a live window only when a shell is in its foreground, and otherwise stops whatever is running and recreates the window.
- **Email that arrived while the bus was down or reconnecting was never processed.** The email adapter now saves the last IMAP UID it handled and, on every connect and reconnect, processes newer mail once. A mailbox connected for the first time (including on upgrade) still starts after its existing mail.
- **cc-pool passed `--dangerously-load-development-channels` twice.** `config.yaml.example` no longer adds it to the pool's `launch_args`, and the launcher drops it from `launch_args` if a config still has it, since every pane launch already includes it.
- **cc-pool `poll_interval_ms` had no effect.** Each pane's MCP server now polls at the pool's `poll_interval_ms` (passed as `AGENTBUS_POLL_INTERVAL_MS`) instead of the `claude-code` adapter's setting.
- **`/schedule list` showed UTC times labelled with the schedule's time zone.** Next run times are now converted to the schedule's own time zone before they're shown.
- **Config `fire_at` with a UTC offset fired at the wrong time.** One-off config schedules are now converted to UTC before they're stored. A `fire_at` with an offset uses it; one without an offset is read in the schedule's `timezone`. Editing the `fire_at` of a one-off schedule that hasn't run yet now takes effect on restart.
- **`max_fires` in `config.yaml` schedules was ignored.** Config schedules now save `max_fires` on load (and update it on later loads), so a recurring schedule stops after that many runs.
- **Setting `bus.auth_token` stopped agents from receiving or replying.** AgentBus's own clients now send `X-Bus-Token` when a token is configured: the claude-code MCP server and its polling, cc-headless, the cc-pool manager and pane readiness check, and the pool hook scripts. Child processes and pool panes get the token as `AGENTBUS_BUS_TOKEN`; hook scripts read it from there. Nothing changes when no token is set.
- **App unread counts didn't rise for agent replies.** The bus now sends a `session` event after each outbound message, so the Mac sidebar and Dock badge update while the app is in the background.
- **Same text in two conversations was rejected as a duplicate.** The dedup stage now keys on channel and topic as well as sender, body, and time bucket. Identical text sent to two app topics (or two Telegram topics) within 30 seconds is no longer dropped with `Aborted at stage "dedup"`.
- **App activity ended a headless turn at its first message.** A turn that delivers progress messages now stays `running`, with a fresh tool-line list, until the headless agent reports `idle`.
- **Untitled app topics.** A topic created without a title is named from its first message instead of staying “New Conversation”.
- **Mac client feedback fixes (E62).** The transcript follows new content and keeps the last message clear of the composer. The working spinner and hidden unread badges no longer stick after a turn. A rejected send's Retry now resends under a new ID and shows the reason. ⌘V attaches copied files and converts rich text to Markdown. Copy buttons confirm with "Copied". Attachments sent from this Mac open in Quick Look. A resumed session shows its original history. The slash popover aligns with the composer. The attach and send buttons have tooltips. The window no longer loops on layout when the inspector opens in a small window.
- **Headless reply permissions.** Explicitly allow the AgentBus `reply` and `send_message` tools in noninteractive Claude turns. If a delivery call fails, fall back to the turn's text result instead of silently dropping it.
- **Headless AgentBus MCP startup.** Resolve `AGENTBUS_CONFIG` before Claude changes to the agent's working directory and pass the absolute path and routed agent identity to its MCP subprocess.
- **AgentBus MCP handshake.** Silence dotenv's startup banner so the MCP server writes only protocol frames to stdout. Headless tool subprocesses now receive their routed agent ID instead of defaulting to `claude`.
- **Mac chat 404 (E62).** Session and history request query parameters now reach the bus as URL queries, so chat opens after the successful connection test.
- **Mac queued sends (E62).** Network path updates no longer repeatedly restart the socket; queued messages now show the connection failure and a Reconnect action instead of remaining at Sending.
- **Mac first-run setup and Quit (E62).** Saving settings now opens Main and starts the connection; Settings provides Quit and the app menu has ⌘Q.
- **Mac composer Return handling (E62).** Use the SwiftUI key handler signature accepted by Xcode's Swift 6 toolchain, keeping Shift-Return for a newline.

### Removed
- **BREAKING: the legacy structured memory store.** The `recall_memory` and `log_memory` MCP tools, `GET /api/v1/memories/recall`, `POST /api/v1/memories`, the memory-inject pipeline stage (stage 85, `metadata.memory_context`), the expired-memory sweep and the `summary` field of `GET /api/v1/sessions`, `/api/v1/sessions/:id`, `get_session` and `list_sessions` are gone. Migration 031 **drops the `memories`, `memories_fts` and `session_summaries` tables** (their contents are not migrated). The config keys `memory.context_window_hours` and `memory.memory_inject_exclude` join the summarizer's retired keys: ignored, with a startup warning, so an old `config.yaml` still starts. Agents keep memory in their own files (`docs/AGENT_MEMORY.md`); for a queryable store use the knowledge tools.
- **Anthropic-API summarizer (E66).** `src/memory/summarizer.ts` and the `@anthropic-ai/sdk` dependency are gone; journaling (with the `claude-p-journal.sh` reference script) replaces "an LLM over the bus transcript". The bus no longer needs `ANTHROPIC_API_KEY`. Sessions the tracker closes now get status `closed`.
- **Config keys `memory.claude_api_model`, `memory.summary_max_tokens` and `memory.structured_extraction` (E66).** Still accepted, with a deprecation warning, and ignored, so existing configs keep starting.
- **`HeadlessHandle.journalResumeId` / `runJournalingTurn` and `PoolManager.journalingRunner` (E66).** Dead pre-E66 journaling hooks; nothing called them.

## [0.14.0] - 2026-09-29

### Added
- **`/rc` command: switch a pool pane to Remote Control from chat.** `/rc`
  types `/remote-control` and Enter into the pane leased to your conversation;
  `/rc <n>` targets pane `n`. Only `leased` or `free` panes are targeted.
- **`/pane` command: PNG snapshot of the cc-pool's tmux panes.** `/pane`
  sends the pane leased to your conversation (or every pane), `/pane <n>` one
  pane, `/pane all` up to 8. Each image is captioned with pane id, lease
  state, conversation, model, and capture time. Adds an optional
  `AdapterInstance.sendImage()` (implemented for Telegram via `sendPhoto`);
  channels without it get the plain-text capture in a code block. Adds the
  `@resvg/resvg-js` dependency (prebuilt binary, about 3.4 MB).

### Fixed
- **Pool lease orphaned by a restart mid-launch is now released.** A pane left
  `launching` when bus-core restarted was never launched again, so every message
  for its conversation went unanswered. The reconcile sweep now frees it.
- **Pool panes no longer retry a `--resume` whose transcript is gone.** If Claude
  has no transcript for a conversation's stored session id, the pane launches a
  fresh session instead of failing readiness every minute and dropping messages.
- **"One moment…" placeholder only for user-triggered cold starts.** Scheduler-fired
  background jobs that start a new pool pane no longer post it.
- **Pool panes no longer inherit Claude Code session markers.** When
  bus-core was started from inside a Claude Code session, every pane's
  `claude` ran as a "child session" with transcript saving off. Relaunches
  then resumed a stale JSONL, and scheduled turns seemed to vanish. The launch
  line now unsets those markers and sets
  `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`.
- **Proactive sends from pool panes are no longer rejected as `stale
  sender`.** The outbound lease guard now applies only to reply-linked sends
  (`reply_to` or `metadata.conversation_id`). A pane leased to a scheduled
  topic can `send_message` to the user again. The guard's log fields are
  renamed `reply_conversation_id` and `lease_conversation_id`.

## [0.13.0] - 2026-09-25

### Added
- **Per-job model and dedicated conversation for scheduled jobs (E53 S53.3).**
  `scheduled_items` gains a `model` column (migration 022). `POST
  /api/v1/schedules`, `PATCH /api/v1/schedules/:id`, and the
  `schedule_message`/`update_schedule` MCP tools accept `model`; a fire stamps
  it onto the envelope as `metadata.schedule_model` for the pool/headless
  adapters to resolve. A new `update_schedule` MCP tool patches `label`,
  `topic`, `model`, `max_fires`, and `status`. Schedule list/get output and
  `/schedule list` now show `model`.
- Config-defined schedules (`config.yaml` `schedules:`) also accept an
  optional `model` field.
- **Adapter-neutral model override tools (E53 S53.1).** New MCP tools
  `set_model_override`, `get_model_override`, `list_model_overrides`, and
  `delete_model_override` manage the agent-wide and global model overrides
  shared by `cc-headless` and `cc-pool`. `resolveModel()`
  (`src/adapters/model-override-loader.ts`) resolves, in order: a fired
  schedule's own model (`metadata.schedule_model`), an agent-scoped
  override, the global override, the caller's configured model, then the
  CLI default. See
  [docs/CC_HEADLESS_ADAPTER.md](docs/CC_HEADLESS_ADAPTER.md#runtime-model-overrides).
- **Per-job models for `cc-pool` panes (E53 S53.2, S53.4, S53.5,
  S53.6).** A pane's `--model` is now resolved per launch, in order: a
  fired schedule's own model (carried as `metadata.schedule_model`), an
  agent-scoped override, a global override, then the pool's own
  `adapters.cc-pool.<name>.model` — never a bare read of `cfg.model` inside
  the launch line anymore. The resolved model is persisted to the new
  `pool_leases.model` column (migration 023) and logged on every launch. A
  model change is applied to an already-leased pane's *next* message: if the
  pane is between turns it is relaunched in place (`--resume` on the same
  Claude session, new `--model`); a turn in flight is never interrupted — the
  switch is deferred to the pane's next message. `/pool` and
  `GET /api/v1/pool` now show each pane's `model`. bus-core logs a startup
  warning for a pool with no `model` configured, since panes then silently
  inherit `~/.claude/settings.json`. See "Model selection" in
  [docs/CC_POOL_ADAPTER.md](docs/CC_POOL_ADAPTER.md#model-selection).

- **Stall watchdog for `cc-pool` panes, observe-only (E52, S52.1–S52.2).**
  A leased pane with unhandled work and a screen unchanged for
  `watchdog.stall_after_ms` (default 5 minutes) is recorded as an incident in
  the new `pane_incidents` table (migration 020), with the full screen
  snapshot kept locally. Panes with a pending approval request are excluded.
  It never sends keys and sends no alerts yet. The `/turn-ended` Stop hook now
  also records `pool_leases.last_turn_ended_at`, which is compared against
  message acks to decide what is unhandled; the migration treats messages acked
  before it as handled. New optional config: `adapters.cc-pool.watchdog`
  (`enabled`, `observe_only`, `sample_interval_ms`, `stall_after_ms`,
  `alert_contact`). See the "Stall watchdog" section of
  [docs/CC_POOL_ADAPTER.md](docs/CC_POOL_ADAPTER.md).
- **Makefile targets for pool debugging and development.** `make pool`,
  `pool-capture`, `pool-attach`, and `approvals` inspect cc-pool panes and
  approval requests; `health`, `logs-err`, and `safe-restart` cover operating
  bus-core; `test`, `test-one`, `typecheck`, and `check` cover development.
  `make restart` now waits for `/api/v1/health` and fails if the bus doesn't
  come back. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#daily-operations).
- **Answer a blocked pane's permission prompt from Telegram (E51).** When a
  `cc-pool` pane hits an interactive permission dialog, the addressed contact
  gets a Telegram DM with Approve/Deny buttons; tapping one sends `Enter` or
  `Escape` into the pane. Adds the `approval_requests` table (migration 019),
  `POST/GET /api/v1/approvals` and `POST /api/v1/approvals/:id/resolve`, the
  `interactiveApproval` adapter capability, and
  `scripts/hooks/agentbus_approval_hook.sh` (a `PermissionRequest` hook). A
  request no one answers within 15 minutes expires. No key is sent if the
  pane's dialog is already gone, its lease moved to another conversation, or
  the tapping contact isn't the one asked. Requires registering the hook in
  the pane project and relaunching its panes. See
  [docs/APPROVALS.md](docs/APPROVALS.md).
- **Agent-managed knowledge store, Phase 1 (E50).** New `knowledge` table
  (migration 018) with an FTS5 `knowledge_fts` search index, for the agent to
  store arbitrary-JSON records with an optional retrieval-cue `index_note`,
  agent-supplied tags/facets, and four temporal fields
  (`event_at`/`valid_from`/`relevant_until`/`expires_at`). Four new MCP tools:
  `write_knowledge`, `get_knowledge`, `forget_knowledge`, `search_knowledge`
  (keyword/facet/date filtering only — no embeddings or vector search in this
  phase). Each write computes and stores a `content_hash` of the record so a
  future per-turn injection path can dedupe against it without re-hashing.
  See [docs/KNOWLEDGE_STORE.md](docs/KNOWLEDGE_STORE.md).
- **Per-session context-block ledger for `cc-headless` (E49).** `cc-headless`
  no longer re-renders `{{memories}}` into the system prompt on every turn —
  the system prompt is now a frozen, cache-stable prefix. Memory files
  (`MEMORY.md`, daily journals) are hashed per-file and sent into the user
  turn only on first mention or when their content changes, tracked in a new
  `context_blocks` table (migration 017). Claude Code's own auto-compaction
  is detected via a sharp drop in a session's `turn_costs.input_tokens` and
  clears that session's ledger, since compaction invalidates what's assumed
  to already be in context. See
  [docs/CC_HEADLESS_ADAPTER.md](docs/CC_HEADLESS_ADAPTER.md).
- **Interactive Claude Code session pool (E48).** New `cc-pool` adapter type:
  a configurable pool of tmux panes (`adapters.cc-pool`, single-instance or
  named-instance form, `src/config/schema.ts`), each running its own
  interactive `claude` session paired with a per-pane `cc.ts` MCP process,
  leased to conversations on demand. A new pipeline stage
  (`pool-route-resolve`, slot 72) resolves each inbound message to a leased
  pane and rewrites the route's `recipientId` before the existing enqueue
  path runs — there is no adapter `send()` in the delivery path. `PoolManager`
  (`src/pool/`) owns lease allocation (reuse/bind/grow/evict/exhausted,
  backed by the new `pool_leases` table, migration 016), idle and hard-idle
  eviction, a parked-message queue for when every pane is busy (with a
  one-time per-conversation notice on timeout), an outbound guard that
  rejects a reply from a pane whose lease has already moved to a different
  conversation, and reconciliation (at startup and on every sweep tick) that
  adopts live panes as-is and recovers both crashed and failed-to-launch
  panes without a restart. See
  [docs/CC_POOL_ADAPTER.md](docs/CC_POOL_ADAPTER.md).
- **cc-pool observability (E48 S48.8).** `GET /api/v1/pool` (optionally
  filtered with `?pool=<agent id>`) returns pane leases and parked-queue
  depth for each configured `cc-pool` instance. A new `/pool [pool-agent-id]`
  bus command (`src/commands/pool.ts`) renders the same data as plain text.
  `/status` gains a `Pool:` section (one `pool <id>: leased/total leased[, N
  parked]` line per configured pool), omitted entirely on deployments with no
  `cc-pool` instances configured. See
  [docs/HTTP_API.md](docs/HTTP_API.md#pool) and
  [docs/SLASH_COMMANDS.md](docs/SLASH_COMMANDS.md#pool-pool-agent-id).
- **Pool-pane Claude Code hooks now tracked in this repo,
  `scripts/hooks/`.** `agentbus_stop_hook.sh` (feeds
  `POST /api/v1/pool/:agentId/turn-ended`, see above) and
  `agentbus_precompact_snapshot.sh` (a transcript-snapshot safety net for a
  pool agent's own memory system; doesn't call any AgentBus endpoint) were
  previously maintained only inside the deploying agent's own project
  directory, outside version control here — same gap as
  `agentbus_tool_status_hook.sh` below. A deployment symlinks each in and
  registers it in that project's own `.claude/settings.json`. See
  [docs/CC_POOL_ADAPTER.md#other-pool-pane-hooks](docs/CC_POOL_ADAPTER.md#other-pool-pane-hooks).
- **cc-pool: "One moment…" placeholder during a cold-starting pane launch.**
  A `bound`/`grow`/`evict` resolution blocks on the full launch sequence
  (ack handshake + readiness poll, up to 30s) before the message even
  reaches the pane — until now the user saw nothing at all during that
  wait, since the tool-status hook can't fire until the pane is already
  alive. `PoolManager.resolveRoute()` now fires a fire-and-forget
  `POST /api/v1/adapters/:channel/tool-status` with
  `{ text: "One moment…", placeholder: true }` right before launching.
  `reportToolCall` (`AdapterInstance`, `src/core/registry.ts`) gains an
  optional 5th `placeholder` argument; `TelegramAdapter` (the only adapter
  implementing it) replaces rather than appends to a placeholder draft on
  the next line posted for the same chat/topic, so "One moment…" never
  lingers once a real tool call or the final reply arrives. `reuse` never
  fires it — a reused pane has no launch latency to cover. See
  [docs/CC_POOL_ADAPTER.md#cold-start-placeholder](docs/CC_POOL_ADAPTER.md#cold-start-placeholder).
- **Siri channel spike (E42).** New `siri` channel adapter
  (`src/adapters/siri.ts`) and `POST /api/v1/siri/ask` /
  `GET /api/v1/siri/health` routes (`src/http/siri-routes.ts`), mounted only
  when `adapters.siri.enabled`. An ask is submitted through the normal inbound
  pipeline and the HTTP request is held open until the agent's `reply` is
  delivered to the adapter's `send()` (or `reply_timeout_ms` elapses, in which
  case the response is `status: pending` and the ask stays queued). Identity is
  a per-contact bearer token (`contacts.*.platforms.siri.token`, ≥ 16 chars,
  duplicates rejected at load), the same model as Pebble. Config schema gains
  `adapters.siri` (`reply_timeout_ms`, `max_body_bytes`, `debug_delay_ms`, plus
  the E43 keys accepted but not yet acted on). Two measurement scripts:
  `scripts/siri-gate0-latency.ts` (historical time-to-first-reply from
  transcripts) and `scripts/siri-probe.ts` (live asks with p50/p95 and a CSV).
  See [docs/SIRI_ADAPTER.md](docs/SIRI_ADAPTER.md).
- **Peggy iOS app proof of concept (E44).** New `apps/ios/Peggy` (XcodeGen
  project, Swift 6, SwiftUI, App Intents): an `Ask Peggy` App Shortcut whose
  `AskPeggyIntent` runs in the background, posts the question to the bus over
  Tailscale, and returns the reply as Siri dialog; a Settings screen for the
  bus URL, token, and wait budget with a "Test connection" check against
  `GET /api/v1/siri/health`; and XCTest coverage for every dialog outcome
  through a mocked bus client. Tokens live in `UserDefaults` for the POC
  (Keychain is E45). See `apps/ios/Peggy/README.md`.
- **Runtime model overrides for headless Claude spawns.** New
  `headless_model_overrides` table (migration
  `015_headless_model_overrides.sql`) lets an agent change which model a
  `cc-headless` spawn uses — scoped to an agent, a schedule, or global —
  without editing `config.yaml` or restarting the adapter.
  `HeadlessInstance.invokeClaude()` resolves the model via
  `resolveModelOverride()` (`src/adapters/model-override-loader.ts`) on every
  spawn, in specificity order (`schedule_id`+`agent_id` > `agent_id` >
  `schedule_id` > global), before falling back to `adapters.cc-headless.model`.
  Managed via `POST`/`GET`/`DELETE /api/v1/model-overrides` and the new
  `set_headless_model`/`get_headless_model`/`list_headless_model`/
  `delete_headless_model` MCP tools. Note: `schedule_id` is not yet threaded
  through from scheduled turns, so only agent-scoped and global overrides take
  effect today. See
  [docs/CC_HEADLESS_ADAPTER.md](docs/CC_HEADLESS_ADAPTER.md#runtime-model-overrides).
- **`/cost` command — per-agent API cost tracking (E39).** Every `claude -p`
  turn's cost/token/turn-count data (previously parsed and discarded by
  `HeadlessInstance.invokeClaude()`) is now persisted to a new `turn_costs`
  table (migration `014_turn_costs.sql`), keyed by `agent_id`. The new bus-scope
  `/cost` command resolves the calling sender's agent the same way `/stop`
  does and replies with day (since local midnight)/week (rolling 7 days)/
  calendar-month-to-date spend. A one-time, manually-run
  `scripts/backfill_turn_costs.ts` seeds historical cost from each configured
  `cc-headless` instance's existing `~/.claude/projects/*/*.jsonl` transcripts.
  See [docs/SLASH_COMMANDS.md](docs/SLASH_COMMANDS.md#cost).
- **Durable post-restart wake-up via scheduled one-shot + staleness dead-letter (E40).**
  `POST /api/v1/schedules` and the `schedule_message` MCP tool gain an optional
  `stale_after_ms` field (positive integer milliseconds, `type: 'once'` only —
  rejected with `400` on `type: 'cron'`): if a one-shot schedule is still
  unfired more than `stale_after_ms` after its `fire_at`, `Scheduler.tick()`
  marks it `status: dead_letter` instead of firing a confusingly-late message.
  Schedules without `stale_after_ms` (every existing use case) are completely
  unaffected. `scripts/safe_restart.sh` now creates one of these wake-ups
  (10s out, 45-minute staleness ceiling, targeting the channel/topic that
  triggered the restart via new `--notify-channel`/`--notify-topic` args) right
  before each restart attempt while bus-core is still confirmed healthy — this
  survives even if the script itself is killed immediately after kicking off
  the restart. The existing live `notify_peggy()` curl-to-`/api/v1/inbound`
  call remains as a belt-and-suspenders transition. See
  [docs/SCHEDULING.md](docs/SCHEDULING.md#staleness-and-dead-lettering).
- **Configurable raw webhook request logging (E38).** New `logWebhookRequest`
  helper (`src/http/webhook-log.ts`) appends one JSON line per incoming
  webhook request — success *and* rejection — to
  `<dir>/<webhook>/<YYYY-MM-DD>.jsonl`, useful for debugging a misbehaving
  proxy or unexpected device payload without needing to reproduce the issue
  live. Off by default (request bodies may contain sensitive content) and
  best-effort — a write failure is logged to the console and never affects
  the actual webhook response. Wired into the Pebble webhook via a new
  `adapters.pebble.logging: { enabled, dir }` config block (defaults:
  `enabled: false`, `dir: logs/webhooks`), logging both outcomes (auth
  failure, malformed multipart, missing/invalid fields, or a successful
  enqueue) with a machine-readable `reason`. The helper and its config shape
  are generic, not pebble-specific — any future webhook route can reuse the
  same mechanism.
- **Slash-command follow-up capture + `/torrent` completion notification (E36).**
  `CommandRegistry` gains a generic `registerFollowUp`/`consumeFollowUp`
  primitive: any bus command can ask "check the very next message from this
  sender" without building its own stateful tracking. It's keyed by
  `channel:sender`, single-shot (deletes on read whether or not it matches),
  and TTL-guarded. `processInbound` (`src/http/api.ts`) checks pending
  follow-ups on plain-text messages before the normal slash-command dispatch
  block; a match routes straight to the target command's handler and never
  reaches agent fan-out, while a miss (or expiry) falls through to the
  pipeline exactly as before. `/torrent` with no argument now asks **"What's
  the magnet link? 🧲"** and captures the next message (a 10-minute TTL)
  instead of returning a usage error — send a bare `magnet:...` link right
  after and the download starts, same as the direct-argument form. `/torrent`
  also now reports back when a download finishes (or fails, with the exit
  code and a pointer to `logs/torrents/`) in the same channel/topic it was
  started from, regardless of which form kicked it off — previously nothing
  ever reported completion for a spawn that can run anywhere from seconds to
  hours. The send-response + transcript-log logic used by all three call
  sites (normal slash dispatch, follow-up dispatch, and the out-of-band
  completion notification) is now a single shared `sendCommandResponse`
  helper in `src/http/api.ts` instead of duplicated inline logic.

### Fixed
- **`POST /api/v1/model-overrides` no longer 500s (E53 S53.1).** The old
  `headless_model_overrides` table's unique index was partial (`WHERE
  schedule_id IS NOT NULL OR agent_id IS NOT NULL`) and excluded the global
  (all-NULL) row, so no `ON CONFLICT` target could ever match a global
  upsert and every write failed. The replacement `model_overrides` table
  (migration 021) indexes on `COALESCE(agent_id, '')`, so one conflict
  target covers both an agent-scoped and the global row. Covered by new
  HTTP-level tests in `src/http/api.test.ts`.
- **cc-pool: pane `last_activity_at` no longer goes stale during a long turn.**
  Activity was previously only bumped when a message was routed *in* to a
  pane, never when the pane's own turn finished — so a long-running reply or
  extended thinking time could look idle-eligible under `idle_evict_ms`/
  `hard_idle_ms` well before it actually was. New
  `POST /api/v1/pool/:agentId/turn-ended`, meant to be fed by a native Claude
  Code `Stop` hook on the pane's `claude` process, calls the existing (until
  now uncalled) `LeaseStore.touch()` in real time. See
  [docs/HTTP_API.md](docs/HTTP_API.md#post-apiv1poolagentidturn-ended) and
  [docs/CC_POOL_ADAPTER.md](docs/CC_POOL_ADAPTER.md#post-apiv1poolagentidturn-ended).
- **cc-pool: live tool-call status stream going silent on already-running panes
  after an unrelated message-format change.** `agentbus_tool_status_hook.sh`'s
  `UserPromptSubmit` regex required the `(topic: ...)` segment `cc.ts` started
  emitting in the topic fix above — but a pool pane's `cc.ts` subprocess only
  ever reads the format that existed when the pane launched and never
  restarts on its own, so any pane already running from before that change
  kept emitting the old, topic-less format for as long as it stayed alive.
  Against those panes the regex matched zero messages, its per-session state
  file stayed `[]` forever, and `PostToolUse` had nothing to report to —
  discovered 2026-09-20 when 4 of 5 live pool panes turned out to have gone
  completely silent this way. The regex now treats `(topic: ...)` as
  optional (falls back to `general`), matching both formats regardless of
  which one a given pane's `cc.ts` happens to be running. This script is now
  tracked in this repo at
  [`scripts/hooks/agentbus_tool_status_hook.sh`](scripts/hooks/agentbus_tool_status_hook.sh)
  — previously it existed only inside the deploying agent's own project
  directory, outside version control here. A deployment symlinks it in and
  registers it in that project's own `.claude/settings.json`. See
  [docs/CC_POOL_ADAPTER.md#live-tool-call-status-stream](docs/CC_POOL_ADAPTER.md#live-tool-call-status-stream).
- **cc-pool: launch acknowledgment and readiness-timeout defects found against
  a real `claude` CLI.** `CcPoolAdapterSchema.launch_ack_pattern`'s default
  (`'experimental'`) never appeared anywhere in the real
  `--dangerously-load-development-channels` confirmation prompt, so the ack
  handshake always falsely reported the prompt dismissed on the very first
  `Enter` without ever actually confirming it — the pane was then left
  stuck at that confirmation screen with `cc.ts` never started. The default
  is now `'loading development channels'`, matched against a real captured
  prompt. Separately, `PaneLifecycle`'s readiness-poll loop
  (`src/pool/pane.ts`) could run past its documented 30-second
  `LAUNCH_READY_TIMEOUT_MS` bound — indefinitely, if a single `/last-poll`
  check ever stalled — because the deadline was only re-checked between loop
  iterations, with nothing bounding how long one iteration's readiness check
  could take; it's now bounded so the loop reliably re-checks the deadline
  every poll interval regardless of how long any single check takes. The ack
  handshake is now bounded by the same overall deadline too, closing a gap
  where a large `launch_ack_max_attempts` could exceed the documented budget
  on its own. A third defect, found by live end-to-end verification of the
  above two fixes against the real CLI: even with the corrected pattern,
  `ackHandshake` still sent a blind `Enter` after a fixed
  `launch_ack_delay_ms` delay and treated the pattern's *absence* from
  `capture-pane` as proof the prompt had been dismissed — indistinguishable,
  from a single point-in-time check, from "the prompt simply hasn't rendered
  yet." Measured against real tmux + a real `claude` process, the prompt
  reliably takes over a second to render, well past the old 500ms default, so
  the handshake's first check almost always saw "absent" for the wrong
  reason, declared success, and never pressed `Enter` again — the real
  prompt then rendered moments later and sat there indefinitely, confirmed by
  direct reproduction (no mocks). `ackHandshake` now polls `capture-pane` for
  the prompt to actually appear before ever pressing `Enter`; `Enter` is only
  sent, and retried, once the prompt is confirmed showing.
  `launch_ack_delay_ms`'s meaning changes accordingly (total time to wait for
  the prompt to appear, not a blind pre-Enter delay) and its default is
  raised from `500` to `5000` to give real margin over the measured render
  time. See [docs/CC_POOL_ADAPTER.md](docs/CC_POOL_ADAPTER.md)'s
  Troubleshooting and Observability sections for operator-facing detail,
  including how to read `/pool`/`GET /api/v1/pool` and parked-message status
  correctly around a stuck launch.
- **cc-pool: static route config permanently corrupted by the first message
  on any route, breaking every subsequent conversation on that route.**
  `route-resolve.ts` (Stage 70) handed out `ctx.routes` entries that shared
  object identity with `config.pipeline.routes[i].target` (and
  `.also_notify[i]`) — the parsed-once config object reused for the lifetime
  of the process, not a per-envelope copy. `pool-route-resolve.ts`
  (Stage 72) assigns `route.recipientId = <resolved pane id>` directly onto
  whatever object it's handed, so on the first message matching a `cc-pool`
  route, that assignment mutated the static config's own route target in
  place: `recipientId` flipped from the pool's logical id (e.g.
  `agent:peggy`) to the concrete pane resolved for that one message (e.g.
  `agent:peggy-pool-1`), permanently, for every later envelope matching the
  same rule — including unrelated conversations. Every subsequent message on
  that route then failed pool-route-resolve's `poolManagers.get(...)` lookup
  (keyed by the logical id, which no longer appeared anywhere on the route),
  logged a "No cc-pool instance configured for recipient" error, and left the
  stale pane id untouched — silently pinning every future conversation on
  that route to the first conversation's pane, with no lease/eviction/
  parking logic ever running for them again. Found during real end-to-end
  verification of the launch-ack fix above, which had worked around it
  without noticing by restarting bus-core between runs instead of sending two
  messages through one running process. Fixed by having `route-resolve.ts`
  copy each target object (`{ ...rule.target }`, and the same for each
  `also_notify` entry) instead of sharing the config's own reference, plus
  defense in depth in `pool-route-resolve.ts`, which now replaces a route's
  array element with a fresh object rather than mutating its input in place.
  Verified against the real CLI: two different conversations sent to the
  same already-running bus-core process, on the same static route, both
  reached `leased` on their own distinct panes.
- **E29 tool-status/typing updates landing in a Telegram group's general area
  instead of the topic the user actually messaged in.** A Claude Code hook
  outside this repo (`agentbus_tool_status_hook.sh`) has no access to the
  structured `MessageEnvelope` for a turn — only the rendered prompt text —
  so it regex-parses `sender`/`channel` back out of the
  `formatMessagesForSampling` (`src/adapters/cc.ts`) output and POSTs to the
  `typing`/`tool-status` adapter endpoints. `topic` was never in that text,
  so those calls always omitted it and silently fell back to the group's
  general area, regardless of which forum topic the conversation was in.
  `formatMessagesForSampling` now includes `(topic: <topic>)` between the
  channel and the optional timestamp in each formatted message line (e.g.
  `New message from contact:alice via telegram:peggy (topic:
  thread:9cfaf60aed4358c6) at 2026-09-14T10:00 [id:msg-abc123]:`), so an
  external regex-based consumer can recover `topic` alongside `sender`/
  `channel`. `MessageEnvelope.topic` is a required field, so the segment is
  always present. Purely additive to the format; no other consumer of this
  string parses it. See [docs/CC_ADAPTER.md](docs/CC_ADAPTER.md#message-format).

### Changed
- **New recurring schedules default to their own topic (E53 S53.3, D1).** A
  `type: cron` schedule created without an explicit `topic` — via `POST
  /api/v1/schedules`, `schedule_message`, or `config.yaml` — now defaults to
  `sched:<label-slug>` (or `sched:<id8>` with no label) instead of `general`,
  so it gets its own conversation and pane rather than sharing one with
  whatever else uses `general`. One-shot (`type: once`) schedules still
  default to `general`. Existing schedules are unaffected; move one with
  `PATCH /api/v1/schedules/:id`. See the "Topic and model" section of
  [docs/SCHEDULING.md](docs/SCHEDULING.md).
- **Model override store renamed and simplified; schedule scope removed
  (E53 S53.1).** `headless_model_overrides` (migration 015) is replaced by
  `model_overrides` (migration 021): one row per agent plus one global row,
  no `priority` column. Schedule-scoped overrides are gone — a job's own
  model now lives on its schedule (`scheduled_items.model`, S53.3), not in the override store. `POST /api/v1/model-overrides` rejects
  a `schedule_id` in the body with `400`, pointing at the schedule's `model`
  field; `DELETE` now takes `agent_id` or `scope=global` in place of
  `schedule_id`/`agent_id` pairs. `set_headless_model`, `get_headless_model`,
  `list_headless_model`, and `delete_headless_model` are kept as deprecated
  aliases for `set_model_override`/`get_model_override`/
  `list_model_overrides`/`delete_model_override` and reject `schedule_id`
  the same way. Existing schedule-less overrides migrate automatically
  (newest wins per agent); schedule-scoped rows, unused in production, are
  dropped.
- `make kill` now also stops pm2's `bus-core`. Previously pm2 restarted the
  process it had just killed. `make dev` and `make debug-payloads` use the
  local `tsx` instead of `npx`.
- **Documentation pass for accuracy and completeness.** `README.md`,
  `docs/HTTP_API.md`, `docs/CC_ADAPTER.md`, `docs/PLUGIN_AUTHORING.md`,
  `docs/DEPLOYMENT.md`, `docs/MEMORY.md`, and `docs/VERSIONING.md` are
  rewritten to match the code: single-process architecture with in-process
  adapters, the real route list (routes that were never built are removed),
  `POST /api/v1/messages` documented as the outbound enqueue and
  `POST /api/v1/inbound` as the pipeline entry, the polling MCP adapter's
  channel-notification mechanism, and the fact that no plugin loader exists.
  Adds `docs/README.md` as an index. Epic tags are dropped from headings
  (anchors updated here and across `docs/`), `config.yaml.example` and
  `.env.example` are aligned with the schema (BlueBubbles removed, headless
  adapter and scheduler sections added), and the homepage architecture copy
  no longer claims four separate processes.

## [0.11.0] - 2026-08-31

### Added
- **`get_transcript` MCP tool (E35).** New `GET /api/v1/sessions/:id/transcript`
  endpoint and matching `get_transcript` tool return the full, ordered
  message-by-message history for a specific session — every inbound and
  outbound row from `transcripts`, oldest first, paginated via
  `limit`/`since`/`before`. Complements `search_transcripts` (keyword-driven,
  cross-session snippets) and `get_session` (metadata + summary only) — until
  now there was no tool-level way to read a full session's transcript, only a
  raw DB query.
- **Journaling no-op warning (E33).** `SessionTracker.dispatchJournaling()`
  now logs a one-time `console.warn` when it would silently no-op bus-wide
  because zero `cc-headless` instances are configured, or none has a
  registered journaling runner, while at least one headless session is
  actually waiting on the sweep. Previously this condition (e.g. an operator
  swap away from `cc-headless`) paused journaling for every session with no
  visible symptom beyond a frozen `last_journaled_at`. Edge-triggered — fires
  once per occurrence of the condition, resets once it clears, so it doesn't
  spam logs every tick while persisting.
- **Session topic exposure (E32).** `get_session`/`list_sessions` now return
  a `topic` field (e.g. `"general"` or a Telegram forum `"thread:<hash>"`),
  resolved via a `LEFT JOIN conversation_registry` in both
  `GET /api/v1/sessions` and `GET /api/v1/sessions/:id` — no migration or
  backfill needed, since `sessions.conversation_id` and
  `conversation_registry.id` were already the same value for every existing
  session. Lets an agent target a proactive `send_message`/
  `schedule_message` at the topic a conversation is actually in instead of
  guessing.
- **Outbound transcript logging (E31).** `transcripts` now captures
  `direction: 'outbound'` rows for every message a platform adapter
  successfully delivers via `DeliveryWorker.deliver()` — `reply`,
  `send_message`, `send_email`, and scheduled-message delivery — not just
  the inbound side. Logging happens on confirmed `adapter.send()` success
  only; a failed or dead-lettered send never produces a row. Conversation
  and session are resolved via `conversation_registry`, the same lookup the
  inbound pipeline uses; an unresolvable contact/channel pair is skipped
  rather than failing the send. The pre-existing slash-command
  outbound-logging path (`src/http/api.ts`) now shares the same insert
  helper (`src/pipeline/outbound-transcript.ts`) instead of inlining its own
  SQL. `search_transcripts` can now find an agent's own past outbound
  message content. See
  [docs/MEMORY_MODEL.md](docs/MEMORY_MODEL.md#the-layered-model).
- **Decoupled memory-logging (E30).** The reply-producing `claude -p` turn no
  longer keeps running housekeeping tool calls after `reply`/`send_message`
  fires — memory-logging is now the exclusive job of the existing E20
  journaling-on-pause sweep, which gains a hard **ceiling** trigger
  (`journaling.ceiling_ms`) alongside the idle debounce so a long,
  continuously-active conversation still flushes periodically instead of only
  on pause. Overlapping sweeps for the same conversation are now suppressed.
  One documented exception: financial, health, scheduling, and
  safety/security-relevant content is still logged immediately, inline, in
  the reply-producing turn — see
  [docs/CC_HEADLESS_ADAPTER.md](docs/CC_HEADLESS_ADAPTER.md#memory-logging).

### Changed
- `send_message`'s tool description now points agents at `get_session`/
  `list_sessions` to look up a conversation's current `topic` before sending,
  instead of guessing one (docs-only, no behavior change).
- **`HeadlessInstance.enqueue()` advances on delivery, not process exit
  (E30).** The per-contact serialization queue now unblocks the next queued
  message as soon as a turn calls a delivery tool, instead of waiting for the
  whole `claude -p` process to close — so one turn's trailing housekeeping (or
  teardown latency) no longer delays a rapid-fire follow-up message.
  `claude_session_id` is now persisted to the DB as soon as it's known (the
  first stream event that carries it) rather than only at the end of the
  turn, to avoid a new conversation's rapid-fire second message reading a
  stale/null session id. See
  [docs/CC_HEADLESS_ADAPTER.md](docs/CC_HEADLESS_ADAPTER.md#per-contact-serialization).

### Fixed
- **Tool-call status Markdown escaping (E34).** `formatToolCallSummary()`
  now wraps every interpolated dynamic value (Bash/Agent `description`, Read/
  Edit/Write `file_path`, Grep `pattern`, WebFetch `url`, WebSearch `query`,
  and the tool `name` in the generic fallback) in a backtick code span
  before it reaches `TelegramAdapter`'s `parse_mode: 'Markdown'` send. A bare
  `_` in a snake_case path or identifier was previously interpolated raw,
  which Telegram parses as an emphasis delimiter — occasionally breaking
  Markdown parsing and falling back to an unformatted plain-text retry. A
  value containing a backtick is substituted with `´` so it can't terminate
  the code span early.
- **Bus-scope slash-command responses now reply in the originating Telegram
  forum topic instead of General.** The response envelope built in
  `src/http/api.ts` hardcoded `topic: 'command'`, which never matched
  `TelegramAdapter`'s `thread:<id>` topic convention, so `resolveSendTarget()`
  always fell back to the group's General topic regardless of which topic a
  command like `/stop` was run from. It now preserves the inbound envelope's
  `topic`.

### Removed
- **Vestigial slash commands.** Removed `/replay`, `/next`, `/cancel`
  (paginated transcript playback — `get_session`/`search_transcripts` are the
  better tool now) and the legacy structured-memory commands `/forget` and
  `/retry_summary` (both target the E8/E9 `memories`/summarizer store, which
  E20 turned off by default in favor of agent-owned memory files). Built-ins
  are now `/status`, `/pause`, `/resume`, `/sessions`, `/schedule`, `/clear`,
  `/stop`, `/help`.

## [0.10.0] - 2026-08-19

### Added
- **GitHub Pages homepage.** New static landing page in `site/` (pitch,
  architecture overview, feature grid, quick start), deployed automatically
  via `.github/workflows/pages.yml` on push to `main`. Version/license
  badges are live shields.io badges. Release checklist in
  [docs/VERSIONING.md](docs/VERSIONING.md) now includes a step to review the
  homepage copy; see [docs/GITHUB_PAGES.md](docs/GITHUB_PAGES.md).
- **Telegram live tool-call status stream (E29).** While a headless agent
  works on a turn, non-delivery tool calls now appear as lines in a single
  evolving Telegram message (`editMessageText`), batched to roughly one edit
  per second, which is then overwritten by the final answer once delivered —
  no separate draft/final messages, and no change to the zero-tool-call fast
  path. `Bash`/`Agent` calls use their own `description` field verbatim;
  other common tools get a small fixed template; anything else falls back to
  a generic line. Subagent internals never surface — an `Agent` call always
  renders as one line. See
  [docs/TELEGRAM_ADAPTER.md](docs/TELEGRAM_ADAPTER.md#live-tool-call-status-stream).
- **`/stop` slash command.** Cancels the sender's in-flight `claude -p` turn
  on a headless (`cc-headless`) agent — hard-kills the running child process
  with `SIGKILL` rather than waiting it out (`SIGTERM` let the CLI catch the
  interrupt and quietly re-prompt itself instead of stopping). On Telegram,
  if a live tool-call status draft is open, it's finalized in place with a
  "Stopped by user" note instead of being abandoned or silently overwritten
  — and that's the only confirmation sent, so cancelling never produces a
  duplicate "stopped" message. See
  [docs/SLASH_COMMANDS.md](docs/SLASH_COMMANDS.md#stop).
- **Telegram group forum topics & reply context (E28).** A topic-enabled
  Telegram group the bot is added to becomes its own channel
  (`telegram:group:<chatId>`), distinct from any member's DM, derived
  per-message with no static config; each forum topic within it (including
  "General") becomes its own long-lived session, built entirely on E27's
  generic thread store with no new table. Typing indicator and live
  tool-call status updates land in the specific topic being discussed, not
  just the right group — two topics active at once in the same group never
  collide. New `create_telegram_topic` MCP tool lets the agent start a topic
  on its own initiative (gated on "Manage Topics" admin rights, verified
  before creation with a clear error if missing), always as a brand-new
  session with no prior history, optionally seeded with agent-supplied
  `context` injected into the topic's first turn only; the agent references
  the topic later via the `thread:<hash>` topic the tool returns. `reply_to`
  (already accepted by `send_message`/`reply`) is now functional on
  Telegram — resolved server-side to the target message's platform ID and
  turned into a native reply quote, dropped (not blocking delivery) if the
  target chat doesn't match, the message was deleted, or the target is
  already the latest inbound message (quoting it would be redundant).
  Inbound quote-replies are surfaced to the agent as `[Replying to
  <sender>: "<text>"]` context, never forking the session. No new
  authorization mechanism — the existing sender allowlist already gates
  groups exactly like DMs. See
  [docs/TELEGRAM_ADAPTER.md](docs/TELEGRAM_ADAPTER.md#group-topics-and-replies).

### Changed
- **Generalized per-thread session storage (E27).** Email's bespoke
  `email_threads` table is replaced by a channel-agnostic `threads` table
  (migration `012_threads.sql`, zero data loss) and a shared
  `src/pipeline/thread-store.ts` module
  (`getThread`/`upsertThread`/`patchThreadMetadata`), so a future channel can
  add its own per-thread sessions with no schema change. Internal-only —
  email threading behavior is unchanged. See
  [docs/THREADING.md](docs/THREADING.md).
- **Adapter channel resolution now supports a dynamically-derived channel**
  (`AdapterInstance.ownsChannel`, E28) — outbound delivery, `react_to_message`,
  slash-command replies, pause checks, and the typing/tool-call-status
  endpoints all resolve a Telegram group channel the same way they resolve a
  DM one, with no new per-group registration.
- **`pipeline.routes`/`pipeline.relays` matching also recognizes a group
  derived from a configured channel** (`channelMatches()`, E28) — a
  `match.channel` rule written against a bot's DM channel (e.g.
  `telegram:peggy`) now also matches any group under it
  (`telegram:peggy:group:<chatId>`), so an existing route/relay config keeps
  working for groups with no changes. Fixes a bug where the very first live
  group message after this branch landed fell through to the default
  `claude-code` route instead of the configured `cc-headless` agent, since
  route-resolve previously compared channels with exact string equality.

### Fixed
- **`send_message` had no `topic` param and hard-coded `"general"` in the
  envelope (E28).** Passing a `create_telegram_topic`-returned `thread:<hash>`
  topic — as `metadata.topic` or otherwise — was silently ignored, so the
  message always landed in the group's General topic even though S28.3's
  outbound resolution (`resolveSendTarget` in `src/adapters/telegram.ts`) was
  already correctly wired to `envelope.topic`. `send_message` now accepts an
  optional `topic` (default `"general"`), documented in
  [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md#send_message) alongside the existing
  `schedule_message` `topic` param it mirrors.

## [0.8.0] - 2026-08-12

### Added
- **Pebble Ring webhook channel (E25).** New `POST /api/v1/webhooks/pebble`
  receive-only ingress for the Pebble Ring Index 01's voice-memo webhook
  (`multipart/form-data`: `transcription`, `recordedAt`, `client`). The
  `Authorization: Bearer <token>` header doubles as sender identity —
  resolved directly against `contacts[*].platforms.pebble.token` — with no
  fallback for an unrecognized token (always a hard 401). See
  [docs/PEBBLE_ADAPTER.md](docs/PEBBLE_ADAPTER.md).
- **Channel relay: content-transform routing (E26).** New
  `pipeline.relays[]` config and `channel-relay` pipeline stage (Stage 25):
  a message matching a relay rule is re-submitted as a brand-new inbound
  message on a different channel, with its body rendered through a
  `{{body}}`/`{{sender}}`/`{{channel}}` template, sender preserved. Runs the
  full pipeline again on the new channel (dedup, routing, delivery); the
  original message's pipeline run is aborted. Bounded to 3 hops to guard
  against a misconfigured relay cycle. See
  [docs/CHANNEL_RELAY.md](docs/CHANNEL_RELAY.md).
- **`bus.host` config option.** bus-core's HTTP server bound `127.0.0.1`
  unconditionally; a webhook channel whose sender lives on another device
  (e.g. Pebble via a reverse proxy on a different LAN host) needs it
  reachable from outside loopback. Defaults to `127.0.0.1` (unchanged
  behavior); set to `0.0.0.0` to accept LAN connections — widening this
  exposes every other HTTP route too, so set `bus.auth_token` alongside it
  if anything besides your intended proxy path can reach the port. See
  [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#exposing-bus-core-to-a-reverse-proxy).

### Fixed
- Image/file-only Telegram messages (no caption) were silently dropped before
  reaching the agent's queue, even though the attachment downloaded
  successfully — Stage 10 (`normalize`) rejected any empty `payload.body`
  without checking `metadata.attachments`. The stage now allows an empty body
  when attachments are present, matching the guard already in place in
  `src/http/api.ts`. See [docs/ATTACHMENTS.md](docs/ATTACHMENTS.md).
- `make logs`, `make status`, and `make restart` now scope to the `bus-core`
  pm2 process (via `pm2 logs bus-core` / `pm2 describe bus-core`) instead of
  operating against the whole shared pm2 daemon, which previously mixed in
  processes and logs from unrelated projects. Note `pm2 describe` can print
  secrets from divergent shell env vars to the terminal — see
  [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#daily-operations).

## [0.7.1] - 2026-07-01

### Added
- **Multi-instance `cc-headless` adapter (E23).** `adapters.cc-headless` now
  accepts a named record — the same pattern already used by `adapters.telegram`
  and `adapters.email` — so one bus-core process can run multiple headless
  agents (e.g. `peggy` and `pokeclaude`) concurrently, each with its own
  `agent_id`, poll loop, `working_dir`, and journaling config, fully isolated
  from the others. The single-object config form still works unchanged.
  New `sessions.agent_id` column (migration 011) records which instance owns
  a session so journaling-on-pause and `/clear` route to the correct agent;
  sessions with no `agent_id` (pre-migration, or single-instance deployments)
  fall back to the sole configured instance. See
  [docs/CC_HEADLESS_ADAPTER.md](docs/CC_HEADLESS_ADAPTER.md#multi-instance-deployments).

## [0.7.0] - 2026-07-01

### Added
- **`model` config key for the `cc-headless` adapter.** `adapters.cc-headless.model`
  is passed as `--model` to `claude -p` when set, letting each headless agent
  pin its model explicitly in `config.yaml` instead of relying on the CLI
  default or a per-agent `.claude/settings.json`.
- **`error_passthrough` config key for the `cc-headless` adapter.**
  `adapters.cc-headless.error_passthrough` (default `false`), when enabled,
  appends the raw `claude -p` failure detail (exit code, stderr tail, or
  `claude reported error: ...`, truncated to 500 chars) to `error_reply`
  before delivering it to the user, instead of only logging it server-side.

## [0.6.0] - 2026-07-01

### Added
- **Inbound email attachments (E22).** The `email` adapter now downloads file
  attachments from incoming mail, reaching parity with Telegram. Real
  attachments (`Content-Disposition: attachment`) are surfaced to the agent as
  `[Image: …]` / `[File: … — name]` lines; inline HTML-embedded images
  (signature logos etc.) are persisted but kept out of the agent's context and
  exposed via a new **`fetch_attachment`** MCP tool (backed by
  `GET /api/v1/attachments/:id`) so the agent can pull one in on demand. Reuses
  the existing per-agent `media` config, `attachments` table, and TTL sweeper.
  The shared helpers (`extensionFor`, `resolveMediaConfig`, and a new
  `persistAttachmentBuffer`) moved from `telegram.ts` to a shared
  `src/media/attachments.ts` (re-exported from `telegram.ts` for compatibility).
  Outbound email attachments remain out of scope.

## [0.5.0] - 2026-06-23

### Added
- **Email channel (E21).** New in-process `email` adapter
  (`src/adapters/email.ts`) that receives mail over IMAP IDLE (push) and sends
  replies over SMTP, with defaults tuned for iCloud. Each email **thread** maps to
  its own long-lived session: a stable thread key (root of `References` /
  `In-Reply-To` / own `Message-ID`) is hashed into a reserved `thread:<hash>`
  topic, so the existing `conversation_id` machinery gives one session per thread
  and branches a forward into a new one automatically. Replies thread correctly
  (`In-Reply-To`/`References`/`Re:` subject/original `To`), backed by a new
  `email_threads` table (migration 010). Two gates protect the inbox: a sender
  **allowlist** (`contacts[*].platforms.email.address`, string or list) and an
  **anti-spoofing check** (`require_auth`, default true) that trusts a passing
  `Authentication-Results` header when present and otherwise verifies the
  message's DKIM signature against DNS via `mailauth` — necessary because some
  providers (e.g. iCloud, intra-provider) never stamp that header yet still
  DKIM-sign the mail. Multiple mailboxes run as named instances (`email:peggy`, `email:work`), like
  Telegram. "Longer, more thorough" email replies are a system-prompt concern
  keyed on `{{channel}}` (no renderer change). See `docs/EMAIL_ADAPTER.md` and
  `_bmad-output/epics/E21-email-channel.md`.
- **`send_email` MCP tool (E21).** Lets the agent start a *new* email thread to the
  user (vs. `reply`, which threads into a received message). Defaults the recipient
  to the first allowlisted address (`contacts[*].platforms.email.address`, config
  order) and accepts an explicit `to` only if it is on that allowlist — any other
  address is rejected with nothing sent. The email adapter re-checks the allowlist
  on send for a raw address as defense in depth, so the agent can never email an
  arbitrary recipient. The message is routed to the owning `contact:<id>` (the
  delivery worker only dispatches `contact:`-prefixed recipients) with the exact
  address in `metadata.email_to`. An optional `subject` (carried in
  `metadata.email_subject`) sets the subject line, defaulting to "Message from your
  assistant". Registered automatically whenever an email adapter is configured. See
  `docs/MCP_TOOLS.md`.
- **Rich-text email (E21).** Outbound mail is now sent `multipart/alternative`: the
  agent's Markdown is rendered to a styled HTML part (`src/adapters/email-render.ts`,
  via `markdown-it`) with the original Markdown kept as the plain-text fallback. GFM
  **tables** render with bordered cells, a shaded header, zebra rows, and a
  horizontal-scroll wrapper for mobile; headings, lists, blockquotes, links, inline
  code, and fenced code blocks are all styled. Renders consistently across browser,
  desktop, and mobile clients via fully inlined styles (clients strip `<style>`),
  with a `<style>` block only for dark-mode and mobile media queries, a responsive
  viewport, `color-scheme` hints, and `x-apple-disable-message-reformatting`. Raw
  HTML in the agent's text is escaped (`html: false`) — no injection surface. See
  `docs/EMAIL_ADAPTER.md`.

### Changed
- `topic-classify` now preserves reserved `thread:`-prefixed topics verbatim, and
  `priority-score` excludes them from the non-general topic bonus
  (`THREAD_TOPIC_PREFIX` in `src/pipeline/types.ts`). `contact-resolve` resolves
  email senders to contacts via a case-insensitive address map.
- No typing indicator for email channels: the headless and polling Claude Code
  adapters skip the `/typing` call for `email`/`email:*` channels (the email adapter
  reports `typing: false`, so the server already no-ops — this avoids the wasted
  round-trip).
- Inbound body handling now distinguishes replies from forwards
  (`selectInboundBody`): a threaded reply (has `In-Reply-To`/`References`) still has
  its quoted history stripped (the session holds those turns), but a new thread — a
  first-contact email or a **forward** — keeps its full body. Forwards are tagged
  `metadata.email_is_forward`.

### Fixed
- Forwarded emails no longer lose their content. The inbound body is now resolved by
  classifying the message (`resolveInboundText` + `selectInboundBody`): a forward
  (detected by a `Fwd:` subject or a forwarded-message marker, which also overrides
  any `References` a forwarding client adds) **prefers the HTML conversion** and keeps
  the full body, while a threaded reply uses the text part and strips its quoted
  history. This fixes three compounding bugs: (1) unconditional quote-stripping cut at
  the forwarded `From:`/header block and discarded the payload; (2) a forwarded
  HTML-only mail with an empty `text/plain` part yielded only the
  `[Email with no text body]` placeholder; and (3) an inline HTML forward (Apple
  Mail) whose `text/plain` part held the note + `Begin forwarded message:` headers but
  an **empty forwarded body** delivered the note and marker with nothing after it —
  the forwarded payload (including tables) now comes through via the HTML conversion.

## [0.4.0] - 2026-06-18

### Added
- `/clear` slash command: start a fresh headless session on demand. Closes the
  sender's active session on the originating channel immediately (the next
  message spawns a fresh `claude -p` with no `--resume`), then journals the
  now-closed session in the background by resuming its `claude_session_id` so the
  agent updates its memory files one last time. Channel-scoped and degrades
  gracefully when the headless adapter isn't running. New
  `HeadlessHandle.journalResumeId` hook, exposed to commands via a late-bound
  `headlessControl` holder. See `docs/SLASH_COMMANDS.md`.

### Fixed
- Telegram slash-command autocomplete now reflects the live command registry.
  The adapter registered commands only in the `default` scope, so a stale
  `all_private_chats` set (e.g. `/start, /help, /status` left by BotFather)
  permanently shadowed it in 1:1 chats and new commands never appeared.
  `registerCommands` now writes both the `default` and `all_private_chats` scopes
  and confirms against the private-chat scope on startup.
- Headless adapter (`cc-headless`) now passes `--verbose` alongside
  `--output-format stream-json`, which the Claude CLI requires in `--print`
  mode. Without it every invocation failed fast with `When using --print,
  --output-format=stream-json requires --verbose` and the agent never replied.
- Headless adapter now spawns `claude -p` with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
  so the CLI's native auto-memory no longer loads `MEMORY.md` a second time on top
  of the adapter's own `{{memories}}` injection. Eliminates a duplicate
  per-turn memory block (token waste + confusion) for every headless agent.

## [0.3.0] - 2026-06-18

### Added
- Journaling memory model (E20): the agent's own files (`MEMORY.md` + daily
  journal) are the source of truth. The headless adapter assembles `MEMORY.md`
  and the configured `journal_lookback_days` of daily files into every turn's
  context (`assembleMemoryContext`, `src/adapters/memory-context.ts`), replacing
  the DB memory/summary injection. New `adapters.cc-headless.memory` config block.
- Long-lived headless sessions (E20): headless conversations are never
  force-closed on idle (`ended_at` stays `NULL`) and resume is keyed on
  `conversation_id`, so the same `claude_session_id` continues across pauses.
  Scoped to headless sessions via the `claude_session_id IS NOT NULL`
  discriminator; the MCP `cc.ts` path is unaffected. Context growth is bounded by
  Claude Code auto-compaction.
- Journaling on pause (E20): when a conversation goes idle past a per-channel
  threshold, the bus fires a silent `--resume` journaling turn that asks the
  agent to update its memory files and delivers nothing to the user
  (`SessionTracker.dispatchJournaling` + the adapter's `runJournalingTurn`). New
  `adapters.cc-headless.journaling` config block; migration 009 adds
  `sessions.last_journaled_at`. See `docs/MEMORY_MODEL.md`.

### Changed
- The session idle threshold is now a **journaling** trigger for headless
  sessions, not session teardown. (E20)
- Structured memory extraction is **off by default** (`memory.structured_extraction`,
  default `false`): the summarizer writes neither `memories` nor
  `session_summaries` unless re-enabled. The tables/migrations are left dormant
  and `recall_memory`/`log_memory` are marked legacy (not removed) so MCP-adapter
  deployments are unaffected. (E20)

## [0.2.0] - 2026-06-16

### Added
- Headless Claude Code adapter (`cc-headless`): spawns `claude -p` per message
  batch with per-contact serialization and session continuity via `--resume`
  (`sessions.claude_session_id`, migration 008). System prompt template with
  `{{variable}}` interpolation and `@path` file references; memories and last
  session summary injected directly into the system prompt. (E19)
- `AGENTBUS_TOOLS_ONLY` mode in `cc.ts` so it can serve as the MCP tool
  subprocess without running the polling loop. (E19)
- Reply control for the headless adapter: the agent delivers via the
  `reply`/`send_message` tools (interim updates + final answer) with a stdout
  fallback when no delivery tool is called. (E19.1)
- Typing indicator and configurable `error_reply` on invocation failure for the
  headless adapter; configurable `working_dir` so the agent's own `CLAUDE.md`
  auto-loads into context. (E19.1)
- Semantic-versioning workflow: `CHANGELOG.md`, `release:*` npm scripts, and the
  `/api/v1/health` endpoint now reports the version from `package.json`.

### Fixed
- Double memory injection on new headless sessions: `formatMessagesForSampling`
  gained `includeMemoryContext`; the headless path passes `false` since it
  injects memory via the system prompt. (E19.1)

## [0.1.0] - 2026-05-26

Baseline release. Core bus, pipeline, adapters, memory, scheduling.

### Added
- Bus core: config loader, SQLite client, schema + migrations, message queue,
  adapter registry. (E1)
- MCP server + HTTP API, polling Claude Code adapter, `reply` /
  `get_adapter_status` tools. (E2)
- Telegram adapter: inbound/outbound, typing indicator, reactions, attachments
  (image + document handling). (E3, E10, E17)
- In-process platform-adapter architecture with `DeliveryWorker`. (ARCH)
- Inbound processing pipeline (normalize → contact-resolve → dedup →
  slash-command → topic-classify → priority-score → route-resolve →
  transcript-log → memory-inject). (E5, E9)
- Memory subsystem: transcript logging, session tracker, summarizer, memory
  lifecycle with FTS5; channel-scoped memories and session summaries. (E8, E9)
- MCP tool suite: channels, messaging, memory, sessions, reactions, scheduling.
  (E7, E18)
- Built-in slash commands + plugin command registry. (E6)
- Scheduled messages (cron + one-shot) via background scheduler. (E18)

[Unreleased]: https://github.com/ChrisPatten/agentbus/compare/v0.17.0...HEAD
[0.17.0]: https://github.com/ChrisPatten/agentbus/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/ChrisPatten/agentbus/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/ChrisPatten/agentbus/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/ChrisPatten/agentbus/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/ChrisPatten/agentbus/compare/v0.11.0...v0.13.0
[0.11.0]: https://github.com/ChrisPatten/agentbus/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/ChrisPatten/agentbus/compare/v0.8.0...v0.10.0
[0.8.0]: https://github.com/ChrisPatten/agentbus/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/ChrisPatten/agentbus/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/ChrisPatten/agentbus/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/ChrisPatten/agentbus/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/ChrisPatten/agentbus/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/ChrisPatten/agentbus/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/ChrisPatten/agentbus/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ChrisPatten/agentbus/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ChrisPatten/agentbus/releases/tag/v0.1.0
