# AgentBus documentation

Technical reference for operators and contributors. The public landing page lives in `site/`; planning material (epics, PRD, backlogs) lives in `_bmad-output/`.

## Run and operate

| Guide | Covers |
|---|---|
| [DEPLOYMENT.md](DEPLOYMENT.md) | Install, configure, run under pm2, recover, rotate secrets, runbook |
| [VERSIONING.md](VERSIONING.md) | Semantic versioning and the release procedure |
| [GITHUB_PAGES.md](GITHUB_PAGES.md) | The static homepage and its deploy workflow |

## Agent runtime

| Guide | Covers |
|---|---|
| [CC_HEADLESS_ADAPTER.md](CC_HEADLESS_ADAPTER.md) | `claude -p` per batch, session resume, system prompt, memory files, journaling, multi-instance |
| [CC_ADAPTER.md](CC_ADAPTER.md) | The MCP server process: tools-only mode for headless turns, polling mode for a persistent session |
| [RUNTIME_CAPABILITIES.md](RUNTIME_CAPABILITIES.md) | What each runtime supports (system messages, resume, fork, live agent, hooks), static versus live checks, declaring feature requirements |
| [CC_POOL_ADAPTER.md](CC_POOL_ADAPTER.md) | Pool of tmux panes, each an interactive session leased per conversation: lease lifecycle, allocation and eviction, observability, attaching by hand |
| [ADVISORIES.md](ADVISORIES.md) | Owner contacts and bus advisories: lifecycle, severities, delivery paths, the spoof-proof system block, adding a producer |
| [APPROVALS.md](APPROVALS.md) | Answering a blocked pane's permission prompt from Telegram: request lifecycle, staleness rules, setup, adding a backend |
| [JOURNALING.md](JOURNALING.md) | Pluggable journaling: per-agent config and journaler chain, triggers, eligibility, the cursor, harness hooks, `journal_runs`, advisories |
| [MEMORY_MODEL.md](MEMORY_MODEL.md) | Why the agent's own files are the memory system |
| [MEMORY.md](MEMORY.md) | Session tracker settings (`memory` block); the removed legacy memory store |
| [AGENT_MEMORY.md](AGENT_MEMORY.md) | Agent memory layout, native loading, `recent.md`, freshness hook (E67) |
| [AGENT_LEARNING.md](AGENT_LEARNING.md) | Consolidation, feedback events and `/feedback`, self-edit proposals, protected paths (E68) |
| [KNOWLEDGE_STORE.md](KNOWLEDGE_STORE.md) | The agent-managed structured knowledge store (Phase 1, always-on) |

## Channels

| Guide | Covers |
|---|---|
| [TELEGRAM_ADAPTER.md](TELEGRAM_ADAPTER.md) | Bots, groups and forum topics, reactions, live tool-call status, command menus |
| [EMAIL_ADAPTER.md](EMAIL_ADAPTER.md) | IMAP IDLE, SMTP replies, anti-spoofing, threading, Markdown rendering |
| [BLUEBUBBLES_ADAPTER.md](BLUEBUBBLES_ADAPTER.md) | iMessage through BlueBubbles (E106): VM setup, webhook route and registration, contacts allow-list, tapbacks, delivery tracking |
| [PEBBLE_ADAPTER.md](PEBBLE_ADAPTER.md) | Pebble Ring voice-memo webhook |
| [SLACK_ADAPTER.md](SLACK_ADAPTER.md) | Slack channel (outbound POC): DMs through a JWT-authenticated n8n webhook |
| [SIRI_ADAPTER.md](SIRI_ADAPTER.md) | Siri channel: the Peggy iOS app's ask endpoint, prompt contract, tailnet exposure, latency probe |
| [INTERCOM.md](INTERCOM.md) | Intercom surfaces (E90/E91): pairing, static web app, WebSocket protocol, follow engine, glance |
| [SURFACE_API.md](SURFACE_API.md) | Surface API v2 (E96): surfaces and devices, TLS LAN listener, revisioned resources and delta push, actions and jobs, sessions, approvals, answer needed |
| [INTERCOM_WEB.md](INTERCOM_WEB.md) | The Intercom iPhone web app (E93): screens, pairing, connection, demo and mock server |
| [NOTIFICATIONS.md](NOTIFICATIONS.md) | User notifications for Intercom (E89): data model, writers, surface frames, the `notices` resource |
| [ATTACHMENTS.md](ATTACHMENTS.md) | Inbound images and files, per-agent media config, TTL sweep |
| [THREADING.md](THREADING.md) | Thread-scoped sessions shared by email and Telegram topics |
| [CHANNEL_RELAY.md](CHANNEL_RELAY.md) | Re-submit a message on another channel with a templated body |
| [PLUGIN_AUTHORING.md](PLUGIN_AUTHORING.md) | Write a new adapter |

## Interfaces

| Guide | Covers |
|---|---|
| [HTTP_API.md](HTTP_API.md) | Every bus-core route |
| [MCP_TOOLS.md](MCP_TOOLS.md) | Every tool the agent can call |
| [SLASH_COMMANDS.md](SLASH_COMMANDS.md) | Built-in commands and the command registry |
| [SCHEDULING.md](SCHEDULING.md) | Cron and one-shot scheduled messages |
