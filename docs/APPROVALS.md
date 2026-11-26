# Approval requests

Approval requests let a human answer a blocked agent's permission prompt from their phone. When a `cc-pool` pane hits an interactive permission dialog, AgentBus sends the addressed contact a Telegram message with **Approve** and **Deny** buttons. Tapping a button answers the dialog in the pane, the same as pressing the key at the terminal.

Without this, an unattended dialog blocks the pane indefinitely and every message routed to it is lost.

## How it works

```
pane hits a permission dialog
        │
        ▼
PermissionRequest hook            scripts/hooks/agentbus_approval_hook.sh
        │  POST /api/v1/approvals { sessionId, toolName, summary }
        ▼
Reception                         session id → pane → conversation → contact
        │  approval_requests row (status: pending)
        ▼
Notification                      adapter.notifyApproval()
        │  Telegram DM with Approve / Deny buttons
        ▼
Resolution                        tap → resolveApproval()
        │  verify a dialog is still showing, then tmux send-keys
        ▼
pane answers its dialog           row: approved | denied
```

The three layers are independent seams:

- **Reception** is backend-agnostic: any backend can raise a request. `cc-pool` is the only one wired today.
- **Notification** is per user-facing adapter, gated by the `interactiveApproval` capability. Only Telegram implements it.
- **Resolution** is per backend. For `cc-pool` it sends `Enter` (approve) or `Escape` (deny) into the leased pane.

The hook never decides. It prints nothing and exits 0, so the dialog appears and behaves as it would without the hook, and a person at the terminal can still answer it first.

## Request lifecycle

| Status | Meaning |
|---|---|
| `pending` | Waiting for an answer. |
| `approved` / `denied` | Answered. The key was sent and is recorded as `keys_sent` in `raw_context`. |
| `expired` | Nobody answered within 15 minutes. No key is sent; the dialog stays as it was. |
| `stale` | Not answerable, with the reason in `raw_context.stale_reason`. See [Staleness](#staleness). |

The sweep runs on bus-core's 60-second maintenance tick. It expires overdue requests and removes the buttons from any resolved request's Telegram message. A request that is answered after its deadline but before the sweep runs is expired at answer time instead of being sent.

### Staleness

A request becomes `stale`, and no key is sent, when any of these hold at answer time:

- No adapter can notify the contact (raised as `stale` immediately).
- The pane's lease now belongs to a different conversation.
- The pane no longer shows a permission dialog, because someone answered at the terminal or the turn moved on. Sending `Escape` to a pane that isn't at a dialog would interrupt its live turn, so the pane is checked for the dialog footer (`Esc to cancel`) before any key is sent.

Repeated hook firings for the same unanswered prompt (same pane, tool, and summary) collapse into one request and one notification.

## Self-edit proposals (E68)

A second kind of request, raised in-process rather than through `POST /api/v1/approvals`: an agent's proposal to change one of its protected files (`adapter_id` `self-edit`, `tool_name` `propose_change`). See [AGENT_LEARNING.md](AGENT_LEARNING.md#self-edit-proposals).

- **One request per owner** (`agents.<id>.owners`), each addressed to that owner in their default conversation, dispatched through the same `notifyApproval` seam (Telegram). The first answer wins; the other owners' requests are marked `stale` ("answered by …") and their buttons removed by the sweep.
- **Message.** "📝 Proposed change", then the request's `raw_context.details`: who wants to change which file, why, the evidence and a compact unified diff (cut to fit Telegram), and the deadline with its date.
- **Approve/Deny only**, no inline edits. **Expiry: 7 days** (not the 15-minute default).
- **Resolution** is the `self-edit` backend (`ResolveApprovalDeps.backends`, wired to `ProposalService.decide`): approve writes the file (temp file + rename) if its hash still equals the proposal's base hash, else the request and proposal go `stale` ("changed since the proposal"); deny marks the proposal `denied`. A request that doesn't belong to the proposal (raw_context forged elsewhere) is stale.
- `POST /api/v1/approvals` can't raise `self-edit` requests (no target resolves for it).

`raw_context.details` is generic: any backend can put a plain-text body there and `renderApprovalPending` shows it under the summary.

### Denials are feedback (E68)

Every request answered **Deny** (through a Telegram tap, an Intercom device or `POST /api/v1/approvals/:id/resolve`) is recorded as a `denied-approval` feedback event for the agent (a pool pane maps to its pool), in the request's conversation. The conversation's next journal run sees it and may run below `min_human_messages` because of it. The hook is `ResolveApprovalDeps.onResolved`. See [AGENT_LEARNING.md](AGENT_LEARNING.md#feedback-events).

## Telegram behavior

- The notification goes to the contact's **DM**, not the conversation's chat, so a group-topic session's tool summary isn't shown to the rest of the group.
- Only the contact the request is addressed to can answer. A tap from any other sender, including another allow-listed contact, is refused and the request stays pending.
- After an answer, the message is edited to show the outcome and the buttons are removed.
- The message is plain text. Tool summaries can contain shell commands and paths, so they're never parsed as Markdown.

## Approving from a surface (E96)

Pending approvals also appear on Intercom devices (Surface API v2). Every `pending`, unexpired request addressed to a surface's followed contact is published into that surface's `events` resource as an Approval object: `kind: "approval"`, id `approval-<request id>`, with **Approve** (primary) and **Deny** (destructive) one-shot actions and `approval.detail` set to exactly what is being approved (`raw_context.details` when present, else the full shell command from `raw_context.tool_input.command`, else the summary; cut to 2,000 characters). The set is re-synced every 5 seconds and right after a device answers, so a request answered on Telegram or at the terminal disappears from the device.

A tap (`POST /api/v1/surface/actions` or the WS `action` frame, object `events:approval-<id>`, action `approve` or `deny`) calls the same `resolveApproval()` as a Telegram tap, restricted to the surface's followed contact, so staleness checks, the pane keystroke, self-edit backends and the `onResolved` hooks (including denial feedback) behave identically. The row's `resolved_by` is `device:<device id>`. The Telegram message's buttons are removed by the regular sweep, as for any non-Telegram resolution. The device gets `done`, `already_done` (answered elsewhere), `expired`, or `failed` with `not_found` (unknown, or addressed to another contact) or `stale: <reason>`. See [SURFACE_API.md](SURFACE_API.md#approvals).

## Setup

1. Symlink the hook into the pane project's `scripts/hooks/`, next to the other AgentBus hooks:

   ```bash
   ln -s /path/to/agentbus/scripts/hooks/agentbus_approval_hook.sh \
         /path/to/pane-project/scripts/hooks/agentbus_approval_hook.sh
   ```

2. Register it in that project's `.claude/settings.json`:

   ```json
   {
     "hooks": {
       "PermissionRequest": [
         { "hooks": [{ "type": "command", "command": "scripts/hooks/agentbus_approval_hook.sh" }] }
       ]
     }
   }
   ```

3. Restart the pool panes. A running pane doesn't pick up new hook settings until it relaunches.

The hook posts to `http://127.0.0.1:3000`. Edit `AGENTBUS_BASE` in the script if bus-core listens elsewhere.

The hook identifies its pane by Claude session id, not `AGENTBUS_AGENT_ID`. Only the pane's MCP server process has that variable; the shell Claude Code runs hooks in doesn't.

## HTTP API

See [HTTP_API.md](HTTP_API.md#approvals).

## Adding a backend

1. **Target resolution.** Add a branch in `src/approvals/resolve-target.ts` that maps the backend's `agentId` to `{ contactId, channel, conversationId }`.
2. **Resolution.** Add a branch in `deliverDecision()` in `src/approvals/resolve.ts` that turns a decision into whatever unblocks that backend. It must return `{ result: 'stale', reason }` rather than act when the request no longer applies.

## Adding a notification channel

Set `capabilities.interactiveApproval` on the adapter and implement `notifyApproval()` and `finalizeApproval()` from `AdapterInstance`. When a person answers, call `resolveApproval()` from `src/approvals/resolve.ts` with `onlyContactId` set to the answering contact, so an allow-listed sender can't answer someone else's request.

## Limits

- **Keystroke mapping is observed, not documented.** `Enter` for approve relies on the first option being pre-highlighted "Yes", seen in every dialog captured so far. A dialog with a different shape could be answered wrongly. The keys sent are recorded on each row so a wrong mapping is visible.
- **Permission dialogs only.** A pane that hangs with no dialog, such as the usage-limit menu, is left to the [stall watchdog](CC_POOL_ADAPTER.md#stall-watchdog), which alerts but answers nothing.
- **The timeout isn't configurable.** It's `APPROVAL_TIMEOUT_MS` in `src/approvals/types.ts`.

## Troubleshooting

| Symptom | Check |
|---|---|
| No Telegram message when a pane hits a dialog | The hook is registered and the pane was relaunched afterward. `GET /api/v1/approvals` for a row. A `422` in bus-core logs means the session id matched no leased pane. |
| Row is `stale` with "does not support interactiveApproval" | The contact's session channel maps to an adapter without the capability. |
| Row is `stale` with "no permission dialog showing" | The dialog was already answered, or its wording changed. Compare `tmux capture-pane -t <pane> -p` against the `Esc to cancel` footer in `src/pool/pool-manager.ts`. |
| Tap shows "Not authorized" | The tapping account isn't the contact the request was addressed to. |
