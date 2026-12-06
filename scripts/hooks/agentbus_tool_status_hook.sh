#!/usr/bin/env bash
# Deployed into a pool agent's own project directory as
# scripts/hooks/agentbus_tool_status_hook.sh (a symlink back to this file is
# the recommended setup — see docs/CC_POOL_ADAPTER.md#live-tool-call-status-stream)
# and wired into that project's .claude/settings.json as both a
# UserPromptSubmit and a PostToolUse hook. Lives in this repo because it's
# AgentBus functionality (E29), even though it runs inside a separate Claude
# Code project's hook process, not inside bus-core itself.
#
# Restores the E29 live tool-call status stream (and the typing indicator)
# for the `claude-code`/MCP adapter model. `cc-headless` gets these for free
# by parsing its spawned `claude -p` process's own stdout stream — an MCP-mode
# session has no equivalent visibility from the bus side, since bus-core only
# ever sees calls to the small set of MCP tools it itself exposes. The fix:
# the REST endpoints behind these features (`/api/v1/adapters/:id/typing` and
# `/tool-status`) are adapter-agnostic, so a Claude Code hook can call them
# directly, using Claude Code's own hook events as the missing signal source.
#
# UserPromptSubmit: parses "New message from <sender> via <channel> ..." out
# of the inbound prompt text (that's literally how AgentBus formats envelopes
# — see CLAUDE.md's Inbound Message Handling section) and caches the
# (channel, contact) pairs found to a per-session state file, then fires the
# typing indicator for each.
#
# PostToolUse: reads that cached state and posts a short status line for the
# tool that just ran, to each cached (channel, contact) pair. Skips the
# delivery tools themselves (reply/send_message) — same as cc-headless's own
# DELIVERY_TOOL_NAMES exclusion — since the draft message they'd be
# annotating is about to be overwritten with the real reply anyway. Skips
# email channels entirely, matching cc-headless's reportToolCall.
#
# Suppresses everything AFTER delivery too (fixed Sep 15, 2026 — Chris
# reported post-reply tool activity, e.g. memory writes done after replying,
# was showing up as live status noise, which cc-headless never did). A
# `reply`/`send_message` call sets a per-session "delivered" sentinel; every
# PostToolUse after that is suppressed until the next UserPromptSubmit
# resets it. cc-headless has no equivalent gap in the first place — E30
# means it isn't supposed to do real work after replying at all — so this
# hook has to recreate the boundary by hand.
#
# E79 — the line posted for each tool is a short fixed phrase ("Checking the
# calendar"), not the tool name and arguments. Phrases come from
# tool-status-phrases.json next to this file (the same file cc-headless
# reads; override with AGENTBUS_TOOL_STATUS_PHRASES), looked up with jq by
# tool name and, for Bash, the command's first word. Nothing from the tool's
# input is ever copied into the line. The agent can also call the
# mcp__agentbus__status tool: this hook posts that text (sanitised, max 40
# chars / 5 words) and then keeps fixed phrases quiet for the rest of the
# turn (turn-long stickiness; reset by the next UserPromptSubmit). The status
# tool never produces a line of its own beyond that text. Set
# AGENTBUS_TOOL_STATUS_MODE=raw to restore the E29 raw lines (name plus
# arguments); keep it in step with tool_status.mode in the bus config.
# Phrase lines are posted with placeholder:true so each replaces the last
# instead of piling up in the draft message.
#
# Best-effort throughout: never blocks or fails the actual tool call. A
# missing state file (e.g. a tool ran outside of any inbound-message turn,
# like an autonomous background sweep) is not an error — the hook just
# has nothing to report to and exits quietly.

set -uo pipefail

AGENTBUS_BASE="${AGENTBUS_URL:-http://127.0.0.1:3000}"

# bus.auth_token support (the convention every AgentBus hook shares, see
# docs/JOURNALING.md#harness-events-and-hooks): the token is AGENTBUS_BUS_TOKEN (cc-pool exports it into
# every pane window it creates; otherwise export it yourself in the shell
# that starts claude), else the older AGENTBUS_TOKEN, else the first line of
# AGENTBUS_TOKEN_FILE. Every POST then carries X-Bus-Token. The header goes
# to curl on stdin (-K -) so the token never shows up in the process list.
# With no token set, the request is exactly what it was before.
TOKEN="${AGENTBUS_BUS_TOKEN:-${AGENTBUS_TOKEN:-}}"
if [[ -z "$TOKEN" && -n "${AGENTBUS_TOKEN_FILE:-}" && -r "${AGENTBUS_TOKEN_FILE}" ]]; then
  TOKEN="$(head -n 1 "$AGENTBUS_TOKEN_FILE" 2>/dev/null | tr -d '[:space:]')"
fi
bus_post() {
  local url="$1" body="$2"
  if [[ -n "$TOKEN" ]]; then
    local t="${TOKEN//\\/\\\\}"
    t="${t//\"/\\\"}"
    printf 'header = "X-Bus-Token: %s"\n' "$t" \
      | curl -s --max-time 3 -K - -X POST "$url" -H 'Content-Type: application/json' -d "$body"
  else
    curl -s --max-time 3 -X POST "$url" -H 'Content-Type: application/json' -d "$body" </dev/null
  fi
}
# STATE_DIR is per-agent by convention (one deployment == one agent's project
# dir with its own hook symlink), not derived from anything at runtime — a
# second agent reusing this script needs its own STATE_DIR value here.
STATE_DIR="/tmp/peggy-agentbus-hook-state"
mkdir -p "$STATE_DIR"

INPUT="$(cat)"
EVENT="$(jq -r '.hook_event_name // empty' <<<"$INPUT")"
SESSION_ID="$(jq -r '.session_id // "unknown"' <<<"$INPUT")"
STATE_FILE="$STATE_DIR/route-${SESSION_ID}.json"
DELIVERED_FLAG="$STATE_DIR/delivered-${SESSION_ID}"
AGENT_STATUS_FLAG="$STATE_DIR/agent-status-${SESSION_ID}"
MODE="${AGENTBUS_TOOL_STATUS_MODE:-phrases}"
STATUS_TOOL="mcp__agentbus__status"

# channel names this repo actually routes email through — kept in sync with
# cc-headless's own `channel === 'email' || channel.startsWith('email:')` skip.
is_email_channel() {
  [[ "$1" == email || "$1" == email:* ]]
}

post_async() {
  # Fire-and-forget: never let a slow/unreachable bus-core add latency to
  # the turn. Backgrounded + short --max-time as a second layer of safety.
  local url="$1" body="$2"
  ( bus_post "$url" "$body" >/dev/null 2>&1 & )
}

case "$EVENT" in
  UserPromptSubmit)
    PROMPT="$(jq -r '.prompt // empty' <<<"$INPUT")"
    [[ -n "$PROMPT" ]] || exit 0

    # Extract every "New message from <sender> via <channel> (topic: <topic>)"
    # triple — a batch turn can carry more than one. Sender/channel/topic
    # tokens are the bus's own identifiers (e.g. "contact:chris",
    # "telegram:peggy", "thread:9cfaf60aed4358c6"): colons, dots, dashes,
    # underscores, alnum. `topic` was added to the formatted line by AgentBus
    # (src/adapters/cc.ts's formatMessagesForSampling, E48-era fix) so this
    # hook can target the actual Telegram forum topic a message came in on
    # instead of always falling back to the group's general area — dedup key
    # includes topic too, so two different topics from the same sender/channel
    # in one batch both get their own typing indicator instead of collapsing
    # into one.
    #
    # The "(topic: ...)" segment is matched as OPTIONAL (not required). A
    # pool pane's cc.ts subprocess is spawned once, at pane launch, and reads
    # whatever agentbus source existed at that moment — it never restarts on
    # its own. A pane launched before the topic segment shipped keeps
    # formatting messages the old way (no "(topic: ...)") for as long as it
    # stays alive, which for a pooled long-lived pane can be days. Requiring
    # the segment meant this hook produced zero matches — and therefore no
    # tool-status updates at all — against every still-running pre-fix pane
    # (discovered 2026-09-20: 4 of 5 live pool panes predated the topic
    # commit and had gone completely silent). Falling back to "general" when
    # the segment is absent matches the pre-fix behavior exactly and keeps
    # this hook working across that version skew without requiring every
    # pool pane to be restarted in lockstep with agentbus deploys.
    PAIRS_JSON="$(python3 -c '
import json, re, sys
prompt = sys.stdin.read()
pairs = re.findall(r"New message from (\S+) via (\S+)(?: \(topic: (\S+)\))?", prompt)
seen = set()
out = []
for sender, channel, topic in pairs:
    topic = topic or "general"
    key = (sender, channel, topic)
    if key in seen:
        continue
    seen.add(key)
    out.append({"contact_id": sender, "channel": channel, "topic": topic})
print(json.dumps(out))
' <<<"$PROMPT")"

    echo "$PAIRS_JSON" > "$STATE_FILE"
    rm -f "$DELIVERED_FLAG" "$AGENT_STATUS_FLAG"

    echo "$PAIRS_JSON" | jq -c '.[]' | while read -r pair; do
      channel="$(jq -r '.channel' <<<"$pair")"
      contact_id="$(jq -r '.contact_id' <<<"$pair")"
      topic="$(jq -r '.topic' <<<"$pair")"
      is_email_channel "$channel" && continue
      body="$(jq -nc --arg cid "$contact_id" --arg topic "$topic" '{contact_id: $cid, topic: $topic}')"
      post_async "$AGENTBUS_BASE/api/v1/adapters/$channel/typing" "$body"
    done
    ;;

  PostToolUse)
    [[ -f "$STATE_FILE" ]] || exit 0

    TOOL_NAME="$(jq -r '.tool_name // "tool"' <<<"$INPUT")"
    case "$TOOL_NAME" in
      mcp__agentbus__reply|mcp__agentbus__send_message)
        touch "$DELIVERED_FLAG"
        exit 0
        ;;
    esac

    # Agent-authored status: same rules as sanitizeStatusText in
    # src/adapters/tool-status.ts. Invalid text (the tool call itself
    # errored) posts nothing and does not make the status sticky.
    # E96: the optional `subject` (what this session is about; same rules as
    # sanitizeSubject: same characters, at most 60) rides along as `subject`
    # with this hook's `session_id`, so the bus can find the conversation from
    # the pane's lease. A subject is posted even after delivery (with no line).
    STATUS_TOOL_TEXT=""
    SUBJECT_TEXT=""
    if [[ "$TOOL_NAME" == "$STATUS_TOOL" ]]; then
      STATUS_TOOL_TEXT="$(jq -r '
        (.tool_input.text // "")
        | if type == "string" then . else "" end
        | gsub("[^\\p{L}\\p{N} \u0027\u2019,.&/-]"; " ")
        | gsub("\\s+"; " ")
        | sub("^ +"; "") | sub(" +$"; "")
        | if (length > 0 and length <= 40 and (split(" ") | length) <= 5) then . else "" end
      ' <<<"$INPUT")"
      [[ -n "$STATUS_TOOL_TEXT" ]] || exit 0
      SUBJECT_TEXT="$(jq -r '
        (.tool_input.subject // "")
        | if type == "string" then . else "" end
        | gsub("[^\\p{L}\\p{N} \u0027\u2019,.&/-]"; " ")
        | gsub("\\s+"; " ")
        | sub("^ +"; "") | sub(" +$"; "")
        | if length <= 60 then . else "" end
      ' <<<"$INPUT")"
    fi

    PLACEHOLDER=false
    STATUS_TEXT=""
    if [[ -f "$DELIVERED_FLAG" ]]; then
      # Already delivered this turn — everything from here on is post-reply
      # work (memory writes, follow-up cleanup, etc.) that should stay silent.
      # Only a status subject still goes through, without a line.
      [[ -n "$SUBJECT_TEXT" ]] || exit 0
    elif [[ "$MODE" != raw ]]; then
      PLACEHOLDER=true
      if [[ "$TOOL_NAME" == "$STATUS_TOOL" ]]; then
        STATUS_TEXT="$STATUS_TOOL_TEXT"
        touch "$AGENT_STATUS_FLAG"
      else
        # An agent-authored status holds for the rest of the turn.
        [[ -f "$AGENT_STATUS_FLAG" ]] && exit 0
        PHRASES_FILE="${AGENTBUS_TOOL_STATUS_PHRASES:-}"
        if [[ -z "$PHRASES_FILE" ]]; then
          HOOK_REAL="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "${BASH_SOURCE[0]}" 2>/dev/null)"
          PHRASES_FILE="$(dirname "${HOOK_REAL:-${BASH_SOURCE[0]}}")/tool-status-phrases.json"
        fi
        BASH_CMD=""
        [[ "$TOOL_NAME" == Bash ]] && BASH_CMD="$(jq -r '.tool_input.command // "" | if type == "string" then . else "" end' <<<"$INPUT")"
        # $cmd is only ever matched against; it is never emitted.
        STATUS_TEXT="$(jq -r --arg name "$TOOL_NAME" --arg cmd "$BASH_CMD" --argjson r "${AGENTBUS_TOOL_STATUS_PICK:-$RANDOM}" '
          . as $t
          | ( ( if $name == "Bash" then
                  first($t.bash[]? | . as $e
                    | select($cmd | test("^(cd\\s+\\S+\\s*(&&|;)\\s*)?(rtk\\s+(proxy\\s+)?)?(\\S+=\\S+\\s+)*(\\S*/)?(" + ($e.commands | map(gsub("[.]"; "\\.")) | join("|")) + ")(\\s|$)"))
                    | $e.text)
                else empty end )
              // $t.tools[$name]
              // first($t.prefixes[]? | . as $p
                    | select($name | startswith($p.prefix))
                    | ($p.tools[($name | ltrimstr($p.prefix))] // $p.default))
              // $t.default
              // "Working on it" )
          | if type == "array" then .[$r % length] else . end
          | .[0:40]
        ' "$PHRASES_FILE" 2>/dev/null)"
        [[ -n "$STATUS_TEXT" ]] || STATUS_TEXT="Working on it"
      fi
    else
      # The status tool has no raw line; in raw mode it only carries a subject.
      if [[ "$TOOL_NAME" == "$STATUS_TOOL" ]]; then
        [[ -n "$SUBJECT_TEXT" ]] || exit 0
      else
      TOOL_INPUT_JSON="$(jq -c '.tool_input // {}' <<<"$INPUT")"
      STATUS_TEXT="$(python3 -c '
import json, sys
name = sys.argv[1]
try:
    inp = json.loads(sys.argv[2])
except Exception:
    inp = {}

def trunc(s, n=80):
    s = str(s)
    return s if len(s) <= n else s[: n - 1] + "…"

short = name.split("__")[-1] if "__" in name else name
command = inp.get("command", "")
file_path = inp.get("file_path", "")
url = inp.get("url", "")
query = inp.get("query", "")
pattern = inp.get("pattern", "")
description = inp.get("description", short)

if name == "Bash":
    text = "Running: " + trunc(command)
elif name == "Read":
    text = "Reading " + trunc(file_path, 60)
elif name in ("Edit", "Write", "NotebookEdit"):
    text = "Editing " + trunc(file_path, 60)
elif name == "WebFetch":
    text = "Fetching " + trunc(url, 60)
elif name == "WebSearch":
    text = "Searching: " + trunc(query, 60)
elif name in ("Grep", "Glob"):
    text = "Searching files: " + trunc(pattern, 60)
elif name == "Agent":
    text = "Delegating: " + trunc(description, 60)
elif name.startswith("mcp__agentbus__"):
    text = "AgentBus: " + short
elif name.startswith("mcp__"):
    text = "Using " + short
else:
    text = "Using " + name

print(trunc(text, 200))
' "$TOOL_NAME" "$TOOL_INPUT_JSON")"
      fi
    fi

    jq -c '.[]' "$STATE_FILE" | while read -r pair; do
      channel="$(jq -r '.channel' <<<"$pair")"
      contact_id="$(jq -r '.contact_id' <<<"$pair")"
      topic="$(jq -r '.topic // "general"' <<<"$pair")"
      is_email_channel "$channel" && continue
      body="$(jq -nc --arg cid "$contact_id" --arg text "$STATUS_TEXT" --arg topic "$topic" --argjson ph "$PLACEHOLDER" --arg subject "$SUBJECT_TEXT" --arg sid "$SESSION_ID" '{contact_id: $cid, text: $text, topic: $topic} + (if $ph then {placeholder: true} else {} end) + (if $subject != "" then {subject: $subject, session_id: $sid} else {} end)')"
      post_async "$AGENTBUS_BASE/api/v1/adapters/$channel/tool-status" "$body"
    done
    ;;
esac

exit 0
