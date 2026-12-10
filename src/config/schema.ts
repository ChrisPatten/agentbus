/**
 * Application configuration schema (Zod).
 *
 * The full config is loaded once at startup from a YAML file and an optional
 * .env file, then validated against AppConfigSchema. All pipeline stages and
 * adapters receive the typed AppConfig inferred from this schema.
 *
 * Top-level sections:
 *   bus       — HTTP server and database settings
 *   adapters  — Per-adapter credentials and tuning
 *   contacts  — Known sender → contact mappings
 *   topics    — Recognised topic labels
 *   memory    — Session tracking settings (idle close, close hooks)
 *   pipeline  — Inbound message processing rules
 */
import { z } from 'zod';
import { isAbsolute } from 'node:path';
import { Cron } from 'croner';
import { parseFireAt } from '../scheduler/time.js';

/** Platform identifiers and credentials for a known contact. */
const ContactPlatformsSchema = z.object({
  telegram: z
    .object({
      userId: z.number(),
      username: z.string().optional(),
    })
    .optional(),
  bluebubbles: z
    .object({
      /**
       * The contact's iMessage handle(s): phone numbers (any common format,
       * normalised to E.164) and/or email addresses (lowercased). Forms the
       * inbound allowlist of the BlueBubbles adapter (E106). A string or a list.
       */
      handle: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    })
    .optional(),
  email: z
    .object({
      /**
       * The contact's email address(es). Forms the inbound allowlist: only mail
       * from these addresses (case-insensitive) resolves to this contact. A
       * string or a list of strings.
       */
      address: z.union([z.string(), z.array(z.string()).min(1)]),
    })
    .optional(),
  pebble: z
    .object({
      /**
       * Bearer token this contact's Pebble Ring proxy sends as
       * `Authorization: Bearer <token>`. The token doubles as identity: a
       * matching token resolves the inbound message's sender directly to
       * this contact — there is no separate login step and no fallback
       * identity for an unrecognized token (see E25 hard-reject decision).
       */
      token: z.string().min(1),
    })
    .optional(),
  siri: z
    .object({
      /**
       * Bearer token the Peggy iOS app sends on `POST /api/v1/siri/ask` as
       * `Authorization: Bearer <token>` (E42). Same identity model as pebble:
       * the token resolves straight to this contact, unknown tokens are a hard
       * 401. It is a send-as-contact credential, so it must be long and random
       * (≥ 16 chars; `openssl rand -hex 24` is the documented way to mint one).
       */
      token: z.string().min(16),
    })
    .optional(),
  app: z.object({ token: z.string().min(16) }).optional(),
  slack: z
    .object({
      /**
       * Slack member id (`U…`, or `W…` on Enterprise Grid) that the slack
       * channel DMs for this contact (E76). Copy it from the Slack profile's
       * "Copy member ID".
       */
      user_id: z.string().regex(/^[UW][A-Z0-9]{2,}$/, 'must be a Slack member id like U012ABCDEF'),
    })
    .optional(),
});

/** A named contact that can send messages to the bus. */
const ContactSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  platforms: ContactPlatformsSchema,
});

/**
 * Core bus settings — HTTP port, database location, logging level, and
 * optional API authentication.
 *
 * auth_token: when set, every API request (except GET /api/v1/health) must
 * include a matching `X-Bus-Token` header. Recommended for any deployment
 * where the HTTP port is reachable outside localhost.
 */
const BusConfigSchema = z.object({
  http_port: z.number().int().min(1).max(65535).default(3000),
  /**
   * Interface the HTTP server binds to. Default '127.0.0.1' — loopback only,
   * matching "Not exposed to the public internet" in docs/HTTP_API.md.
   * Set to '0.0.0.0' to accept connections from other hosts on the LAN (e.g.
   * a reverse proxy on a different machine for a webhook channel like
   * Pebble). Widening this also exposes every other HTTP endpoint on the
   * network; set auth_token too if anything beyond localhost can reach it.
   */
  host: z.string().default('127.0.0.1'),
  db_path: z.string(),
  log_level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** If set, all API requests must include a matching X-Bus-Token header */
  auth_token: z.string().optional(),
});

const TelegramAdapterSchema = z.object({
  token: z.string(),
  poll_timeout: z.number().int().positive().default(30),
  plugin: z.string().optional(),
  /** E74 — hours before an unanswered choice-button prompt expires (default 24). */
  choice_ttl_hours: z.number().positive().optional(),
  /**
   * E81 — directories `send_document` may upload from. Symlinks are resolved
   * before the check, so a link out of one of these is rejected. Default: each
   * agent's `data/` directory and its Claude Code scratchpad root.
   */
  send_paths: z.array(z.string().min(1)).optional(),
});

/**
 * BlueBubbles iMessage adapter (E106). A BlueBubbles server in a macOS VM,
 * signed in to the agent's own Apple ID, POSTs webhooks to bus-core
 * (`POST /api/v1/bluebubbles/webhook?token=...`) and bus-core calls its REST API
 * to send. Secrets are read from the environment variables named here, never
 * from config.
 */
const BlueBubblesAdapterSchema = z.object({
  /** Default true when the block is present. */
  enabled: z.boolean().default(true),
  /** Base URL of the BlueBubbles server, e.g. http://192.168.65.2:1234 */
  server_url: z.string().url(),
  /** Environment variable holding the server's API password. */
  password_env: z.string().min(1).default('BLUEBUBBLES_PASSWORD'),
  /** Environment variable holding the shared secret carried in the webhook URL query string. */
  webhook_token_env: z.string().min(1).default('BLUEBUBBLES_WEBHOOK_TOKEN'),
  /** Use the BlueBubbles Private API for sends, tapbacks, typing and read receipts. */
  private_api: z.boolean().default(true),
  /** Webhook calls are accepted only from these IPv4 CIDRs. */
  allowed_source_cidrs: z.array(z.string().min(1)).default(['192.168.65.0/24', '127.0.0.1/32']),
  /** The agent this Apple ID belongs to; the channel is `imessage:<agent>`. */
  agent: z.string().regex(/^[a-z0-9_-]+$/, 'agent may only contain lowercase letters, digits, hyphens and underscores'),
  /** Directories `send_document` may upload from (same rules as telegram `send_paths`). */
  send_paths: z.array(z.string().min(1)).optional(),
  /** Timeout of one REST call, in milliseconds. */
  request_timeout_ms: z.number().int().min(1000).max(120_000).default(15_000),
  /**
   * E107: contact ids whose presence in a group chat lets non-contact
   * participants be admitted as untrusted guests (the iMessage analogue of the
   * email adapter's `guest_inviters`). Empty (default): no guest is ever admitted.
   */
  guest_inviters: z.array(z.string().min(1)).default([]),
  /** E107: group chats. Off (default): every group message is dropped, as in E106. */
  groups: z
    .object({
      enabled: z.boolean().default(false),
      /** Most non-contact participants of one group that may speak as guests. */
      max_guests: z.number().int().min(0).max(200).default(25),
    })
    .prefault({}),
});
export type BlueBubblesAdapterConfig = z.infer<typeof BlueBubblesAdapterSchema>;

/**
 * Email adapter — receives mail over IMAP IDLE and sends replies over SMTP.
 * Defaults target iCloud (imap.mail.me.com / smtp.mail.me.com); set host/port to
 * use any provider. iCloud requires an app-specific password, not the Apple ID
 * password. SMTP credentials default to the IMAP ones (same mailbox account).
 */
const EmailAdapterSchema = z.object({
  imap: z.object({
    host: z.string().default('imap.mail.me.com'),
    port: z.number().int().min(1).max(65535).default(993),
    user: z.string(),
    password: z.string(),
    /** Mailbox/folder to watch for new mail. */
    mailbox: z.string().default('INBOX'),
    /** Implicit TLS (true for port 993). Set false only for STARTTLS servers. */
    secure: z.boolean().default(true),
  }),
  smtp: z
    .object({
      host: z.string().default('smtp.mail.me.com'),
      port: z.number().int().min(1).max(65535).default(587),
      /** SMTP auth user; defaults to imap.user. */
      user: z.string().optional(),
      /** SMTP auth password; defaults to imap.password. */
      password: z.string().optional(),
      /** From header for outbound mail; defaults to imap.user. */
      from: z.string().optional(),
      /** Implicit TLS (true for port 465). 587 uses STARTTLS (secure=false). */
      secure: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * When true (default), mail from an allowlisted address must pass the
   * adapter's own DKIM verification, aligned with its From domain, defeating a
   * spoofed From. `Authentication-Results` headers are never trusted (a sender
   * can write one). Disable only for trusted relays that strip DKIM. Guests are
   * always DKIM-checked, whatever this says.
   */
  require_auth: z.boolean().default(true),
  /**
   * Contact ids whose DKIM-authenticated mail may bring guests into a thread
   * (E21 reply-all): non-contact addresses on such a message's To/Cc line may
   * then reply in that thread and reach the agent, framed as untrusted guests.
   * Empty (default): no guests are ever admitted.
   */
  guest_inviters: z.array(z.string()).default([]),
  plugin: z.string().optional(),
});

const ClaudeCodeAdapterSchema = z.object({
  poll_interval_ms: z.number().int().positive().default(1000),
  sampling_max_tokens: z.number().int().positive().default(8192),
  plugin: z.string().optional(),
});

/** Default journaling instruction (E20; shared by every journaler since E66). */
export const DEFAULT_JOURNALING_PROMPT =
  'Our conversation has paused. Review it and update your memory files ' +
  "(today's daily journal, MEMORY.md, and any relevant topic files) with " +
  'anything durable worth remembering. If something is already in memory ' +
  '(you may have saved it during the conversation), do not record it again: ' +
  'skip it, or correct or update the existing memory where needed. Do NOT ' +
  'message the user — this is an internal journaling turn, not a reply.';

/** E68 — default consolidation schedule: nightly at 03:00 (bus local time unless `timezone` is set). */
export const DEFAULT_CONSOLIDATION_CRON = '0 3 * * *';

/**
 * Per-channel idle gap (ms): a number for every channel, or a record of
 * channel → ms with a required `default` key.
 */
const JournalingThresholdSchema = z.union([
  z.number().int().positive(),
  z.object({ default: z.number().int().positive() }).catchall(z.number().int().positive()),
]);

/**
 * Headless Claude Code adapter — spawns `claude -p` per message batch instead
 * of running a persistent MCP session. Compatible with in-process bus-core.
 */
const CcHeadlessAdapterSchema = z.object({
  agent_id: z.string().default('claude'),
  poll_interval_ms: z.number().int().positive().default(1000),
  system_prompt: z.string(),
  claude_bin: z.string().default('claude'),
  /**
   * Model passed as `--model` to `claude -p` (e.g. `sonnet`, `opus`,
   * `claude-sonnet-4-6`). Omit to let the CLI resolve its own default
   * (CLI default, or `working_dir`'s `.claude/settings.json`).
   */
  model: z.string().optional(),
  /** Maximum simultaneous claude -p children for this instance. */
  max_concurrent_turns: z.number().int().positive().default(5),
  /** Capacity reserved from user turns so scheduled and journal turns can start. */
  reserved_system_slots: z.number().int().nonnegative().default(1),
  /**
   * Working directory for the spawned `claude -p` process. Determines which
   * CLAUDE.md hierarchy is auto-loaded into context (project + parents +
   * ~/.claude) and the base for `@path` expansion in the system prompt.
   * Defaults to the bus-core process cwd.
   */
  working_dir: z.string().optional(),
  /**
   * Message delivered to the user when a `claude -p` invocation fails or
   * returns no result and the agent delivered nothing via the reply tool.
   * Prevents the user from getting pure silence on failure.
   */
  error_reply: z
    .string()
    .default('Sorry — I hit an error processing that. Please try again.'),
  /**
   * When true, appends the raw failure detail (exit code / stderr tail /
   * "claude reported error: ...") to `error_reply` before delivering it to
   * the user. Off by default — raw errors can include internal detail
   * (stderr, file paths) not meant for end users.
   */
  error_passthrough: z.boolean().default(false),
  /**
   * E20 — memory file layout. DEPRECATED since E67: use
   * `agents.<agent-id>.memory` (`journal_lookback_days` is `lookback_days`
   * there). Still read as a fallback for fields the agent block leaves
   * unset; the loader warns when it is set. All paths are resolved relative
   * to `working_dir`.
   */
  memory: z
    .object({
      /** Memory directory, relative to working_dir. */
      dir: z.string().default('memory'),
      /** Index file always loaded into every turn (relative to `dir`). */
      index_file: z.string().default('MEMORY.md'),
      /** Subdirectory holding daily journal files `YYYY-MM-DD.md` (relative to `dir`). */
      daily_subdir: z.string().default('daily'),
      /** How many days of daily journal to load (today + previous N-1). 0 → index only. */
      journal_lookback_days: z.number().int().nonnegative().default(3),
    })
    .prefault({}),
  /**
   * E20 — journaling on pause. When a conversation goes idle past the
   * per-channel threshold, the bus fires a silent `--resume` turn telling the
   * agent to update its memory files. Nothing is delivered to the user.
   *
   * E30 — this is also the debounced memory-sweep mechanism: `threshold_ms`
   * is the idle-debounce leg (resets on every inbound message), and
   * `ceiling_ms` is the hard-ceiling leg (fires even while a conversation
   * stays continuously active, so a long uninterrupted chat still flushes
   * periodically instead of deferring indefinitely). See
   * docs/CC_HEADLESS_ADAPTER.md#memory-logging-e30.
   */
  journaling: z
    .object({
      enabled: z.boolean().default(true),
      /**
       * Per-channel idle gap (ms) that marks a conversation "paused" → journal.
       * Two forms (mirrors `memory.session_close_min_messages`):
       *   - number: applies to every channel
       *   - record: per-channel ms with a required `default` key
       *
       * E30 recommends a short debounce (~3-5 min) here — most turns have
       * nothing new worth journaling, so this only needs to catch a real
       * pause in the conversation, not every reply.
       */
      threshold_ms: JournalingThresholdSchema.default({ default: 1_800_000 }),
      /**
       * E30 — hard ceiling (ms) since the last sweep (or session start, if
       * never journaled), applied globally across channels regardless of
       * idle state. Ensures a continuously-active conversation still
       * journals periodically instead of only on pause. Recommended
       * ~20-30 min. Unset disables the ceiling leg entirely (idle-only
       * behavior, the pre-E30 default).
       */
      ceiling_ms: z.number().int().positive().optional(),
      /** Prompt sent on the silent journaling turn. */
      prompt: z.string().default(DEFAULT_JOURNALING_PROMPT),
    })
    .prefault({}),
}).refine((cfg) => cfg.reserved_system_slots < cfg.max_concurrent_turns, {
  path: ['reserved_system_slots'],
  message: 'reserved_system_slots must be less than max_concurrent_turns',
});

/**
 * Interactive Claude Code session pool over tmux (E48) — a fixed or
 * dynamically-growing set of tmux panes, each running its own interactive
 * `claude` session plus a dedicated `cc.ts` MCP process, leased to
 * conversations on demand by an in-bus pool manager. Complements
 * `cc-headless` (spawns `claude -p` per message batch — no interactive
 * session) and `claude-code` (one persistent session shared by everything).
 * See _bmad-output/epics/E48-cc-session-pool-tmux.md.
 */
const CcPoolAdapterSchema = z.object({
  /**
   * Logical agent id for the pool; routes target
   * `recipientId: agent:<agent_id>`. Individual panes get derived ids
   * (`${agent_id}-pool-${n}`) when they are launched — that derivation
   * happens downstream, not in this schema.
   */
  agent_id: z.string(),
  /** tmux session name holding this pool's panes (one tmux window per pane). */
  tmux_session: z.string(),
  /** Number of panes created at startup. */
  panes: z.number().int().positive().default(2),
  /**
   * `fixed` — exactly `panes` panes for the pool's lifetime.
   * `dynamic` — starts at `panes`, grows on demand up to `max_panes`.
   */
  growth: z.enum(['fixed', 'dynamic']).default('fixed'),
  /**
   * Upper bound on pane count when `growth: 'dynamic'`; ignored when
   * `growth: 'fixed'`. Left optional rather than defaulted here because the
   * effective default equals `panes`, and a static zod `.default()` cannot
   * reference a sibling field's parsed value — downstream code must read
   * this as `cfg.max_panes ?? cfg.panes`.
   */
  max_panes: z.number().int().positive().optional(),
  /**
   * Absolute path to the `claude` CLI binary. Unlike `cc-headless`'s
   * `claude_bin`, this has no default and is required: a bare `claude`
   * typed into a tmux-launched pane resolves through the operator's
   * interactive shell profile, which commonly defines `claude` as a
   * tmux-wrapping shell function/alias rather than the CLI binary itself —
   * see E48 "Prior Art" gotcha 1.
   */
  claude_bin: z.string().refine(isAbsolute, {
    message:
      'claude_bin must be an absolute path (starting with "/") — a bare ' +
      "\"claude\" resolves to the user's shell function/alias rather than " +
      'the CLI binary in a tmux-launched pane, so an absolute path is required',
  }),
  /**
   * Model passed as `--model` to each pane's `claude` invocation. Omit to
   * let the CLI resolve its own default.
   */
  model: z.string().optional(),
  /**
   * Working directory shared by every pane in the pool. Determines which
   * CLAUDE.md hierarchy is auto-loaded into context. Defaults to the
   * bus-core process cwd downstream, same as `cc-headless`.
   */
  working_dir: z.string().optional(),
  /** Extra CLI args appended verbatim to every launch/resume invocation. */
  launch_args: z.array(z.string()).default([]),
  /** Poll interval (ms) passed through to each pane's `cc.ts` MCP process. */
  poll_interval_ms: z.number().int().positive().default(1000),
  /**
   * Unlike `cc-headless` (where `system_prompt` is required and replaces
   * the default prompt), this is optional: interactive pool sessions rely
   * on native CLAUDE.md auto-loading from `working_dir` by default. When
   * given, it is appended via `--append-system-prompt-file` rather than
   * replacing the default.
   */
  system_prompt: z.string().optional(),
  /**
   * E95 — per-conversation model rules. The first rule whose `match` fits an
   * inbound message (channel exact; topic exact with absent === "general";
   * contact optional) pins that conversation's pane model, ranking just below
   * a schedule's own model and above agent/global overrides and `model`.
   * `keep_warm` additionally exempts the conversation's pane from idle
   * eviction and the hard-idle sweep (capped at one slot less than the pool's
   * capacity).
   */
  conversation_models: z
    .array(
      z.object({
        match: z
          .object({
            channel: z.string().min(1),
            topic: z.string().min(1).optional(),
            contact: z.string().min(1).optional(),
          })
          .strict(),
        model: z.string().trim().min(1),
        keep_warm: z.boolean().default(false),
      }).strict(),
    )
    .optional(),
  /** Pane lease lifecycle timing. */
  lease: z
    .object({
      /** Idle time (ms) after which a leased pane becomes evictable. */
      idle_evict_ms: z.number().int().positive().default(1_800_000),
      /**
       * Hard ceiling (ms) since a lease started after which it is
       * proactively released regardless of activity.
       */
      hard_idle_ms: z.number().int().positive().default(21_600_000),
      /** How long (ms) a parked message waits for a free pane before erroring back. */
      park_timeout_ms: z.number().int().positive().default(300_000),
      /**
       * Soft cap on leased panes. When more than this many panes are leased,
       * the ones ranked past it by recent activity are released once idle for
       * `over_cap_idle_ms`. Unset = off. Must be at most the pool's capacity.
       */
      soft_cap_panes: z.number().int().min(1).optional(),
      /**
       * Idle time (ms) after which a leased pane ranked past `soft_cap_panes`
       * is released. Unset = `DEFAULT_OVER_CAP_IDLE_MS` (15 min), applied by
       * PoolManager — optional here so existing lease literals stay valid.
       */
      over_cap_idle_ms: z.number().int().positive().optional(),
    })
    .prefault({}),
  /** What happens to a pane on lease release: clear its screen/context, or kill and relaunch it. */
  on_evict: z.enum(['clear', 'kill']).default('clear'),
  /**
   * Deprecated and ignored. The ack handshake used to give up on the prompt
   * after this long; it now polls until the prompt appears, the pane starts
   * polling the bus, or the 30s launch deadline passes. Kept so existing
   * configs still load.
   */
  launch_ack_delay_ms: z.number().int().nonnegative().default(5000),
  /** Max Enter presses to dismiss the ack prompt once it's confirmed showing, before giving up. */
  launch_ack_max_attempts: z.number().int().positive().default(3),
  /**
   * Text matched (case-insensitively) in capture-pane output to detect the
   * `--dangerously-load-development-channels` confirmation prompt; override
   * if the CLI rewords it. Verified against a real captured prompt (v2.1.274):
   * the dialog's header reads "WARNING: Loading development channels" — the
   * default matches that verbatim, rather than the flag name or a generic
   * word like "experimental" (which never appears anywhere in the real
   * prompt and never matched, so the pane was never actually confirmed —
   * see docs/CC_POOL_ADAPTER.md's Troubleshooting section).
   */
  launch_ack_pattern: z.string().default('loading development channels'),
  /**
   * E54 — regex source (case-insensitive) matched in capture-pane output to
   * detect Claude Code's model-confirmation prompt, which is answered by
   * sending the key `1`. Only consulted when a pane is launched with
   * `--model`. Unset uses DEFAULT_MODEL_CONFIRM_PATTERN in src/pool/pane.ts.
   */
  model_confirm_pattern: z.string().optional(),
  /**
   * Extra env vars set on the tmux window at creation time
   * (`tmux new-window -e`). `TERM`/`COLORTERM` are added unconditionally by
   * later launch code, not defaulted here.
   */
  pane_env: z.record(z.string(), z.string()).default({}),
  /**
   * Stall watchdog (E52). Deliberately no `.default()`: a zod default would
   * make this a required key on `CcPoolInstanceConfig`. Defaults are applied
   * by `resolveWatchdogConfig()` in src/pool/watchdog-config.ts.
   */
  watchdog: z
    .object({
      enabled: z.boolean().optional(),
      observe_only: z.boolean().optional(),
      sample_interval_ms: z.number().int().positive().optional(),
      stall_after_ms: z.number().int().positive().optional(),
      /** Who a stall alert goes to (`contact:<id>`). Alerts need this and `alert_channel`. */
      alert_contact: z.string().min(1).optional(),
      /** Channel the alert is sent on, e.g. `telegram:<name>`. */
      alert_channel: z.string().min(1).optional(),
      /** Alert delay for a stall with no recognized cause. */
      alert_after_ms: z.number().int().positive().optional(),
      /** Alert delay for a recognized screen (the usage-limit menu). */
      pattern_alert_after_ms: z.number().int().nonnegative().optional(),
      /** Least time between two alerts about the same stall. */
      remind_after_ms: z.number().int().positive().optional(),
    })
    .optional(),
});

/**
 * Shared config fragment for logging raw incoming webhook requests to disk —
 * a debugging/audit aid, off by default, since request bodies may contain
 * sensitive content. Reusable by any webhook route (see logWebhookRequest in
 * src/http/webhook-log.ts), not pebble-specific — a future webhook adapter
 * can embed this same schema in its own config block.
 */
const WebhookLoggingConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Base directory; each webhook gets its own `<dir>/<webhook>/<YYYY-MM-DD>.jsonl` file. */
    dir: z.string().default('logs/webhooks'),
  })
  .prefault({});

export type WebhookLoggingConfig = z.infer<typeof WebhookLoggingConfigSchema>;

/**
 * Pebble Ring webhook channel — receive-only HTTP ingress (no host/port/
 * instance fields; there is nothing to poll or connect to). A pure toggle.
 */
const PebbleAdapterSchema = z.object({
  enabled: z.boolean().default(true),
  /** Multipart body-size guard for POST /api/v1/webhooks/pebble. Voice transcripts are short text. */
  max_body_bytes: z.number().int().positive().default(65536),
  /** Log raw incoming webhook requests to disk for debugging/audit (E38). */
  logging: WebhookLoggingConfigSchema,
});

/**
 * Optional re-delivery of a late Siri reply on another channel (E43). Rendered
 * with the shared `{{var}}` renderer; `{{body}}` is Peggy's reply and
 * `{{question}}` the original ask. Accepted by the schema today so the config
 * shape is stable; the adapter acts on it from E43.
 */
const SiriFallbackSchema = z.object({
  channel: z.string().min(1),
  template: z.string().default('Re your Siri question "{{question}}":\n{{body}}'),
});

/**
 * Siri channel adapter (E42 spike, E43 production) — a bidirectional HTTP
 * channel for the Peggy iOS app: `POST /api/v1/siri/ask` submits a question
 * through the normal pipeline and holds the connection open until the agent's
 * reply is delivered to `SiriAdapter.send()`, or `reply_timeout_ms` elapses.
 * Identity comes from `contacts.*.platforms.siri.token` (E25 pattern). See
 * docs/SIRI_ADAPTER.md.
 */
export const SiriAdapterSchema = z.object({
  enabled: z.boolean().default(true),
  /** Server-side cap on how long an ask (or a late-reply poll) may wait. Siri gives an intent ~30 s. */
  reply_timeout_ms: z.number().int().min(1000).max(60000).default(25000),
  /** E43 — retention of durable request/reply records. Accepted, not yet acted on. */
  late_reply_ttl_ms: z.number().int().positive().default(86_400_000),
  /** JSON body-size guard for the ask endpoint. Questions are short text. */
  max_body_bytes: z.number().int().positive().default(8192),
  /** E43 — per-token rate limits. Accepted, not yet enforced. */
  rate_limit: z
    .object({
      per_minute: z.number().int().positive().default(20),
      max_in_flight: z.number().int().positive().default(4),
    })
    .prefault({}),
  /** E43 — late-reply re-delivery. Accepted, not yet acted on. */
  fallback: SiriFallbackSchema.optional(),
  /**
   * E44 only — artificial delay (ms) before `POST /ask` responds, used to find
   * Siri's real wait cutoff on device. The adapter refuses to start when this
   * is > 0 and NODE_ENV=production.
   */
  debug_delay_ms: z.number().int().nonnegative().default(0),
});

export type SiriAdapterConfig = z.infer<typeof SiriAdapterSchema>;

/**
 * Slack channel adapter (E76, S76.0 POC) — outbound only. `send()` POSTs
 * `{slack_user_id, message}` to an n8n webhook, authenticated with an HS256
 * JWT, and n8n posts the DM. See docs/SLACK_ADAPTER.md.
 */
export const SlackAdapterSchema = z.object({
  enabled: z.boolean().default(true),
  /** The n8n webhook's production URL, e.g. https://n8n.example.com/webhook/agentbus/slack-dm. */
  webhook_url: z.string().url().refine((u) => /^https?:\/\//.test(u), 'must be an http(s) URL'),
  /** HS256 passphrase shared with n8n's JWT credential, used as raw UTF-8 bytes. */
  jwt_secret: z.string().min(32),
  /** Lifetime of each per-request token. */
  jwt_ttl_seconds: z.number().int().min(10).max(3600).default(60),
  request_timeout_ms: z.number().int().min(1000).max(60000).default(10000),
});
export type SlackAdapterConfig = z.infer<typeof SlackAdapterSchema>;

export const AppAdapterSchema = z.object({
  enabled: z.boolean().default(true),
  event_retention_days: z.number().int().positive().default(30),
  max_upload_bytes: z.number().int().positive().default(25 * 1024 * 1024),
  ping_interval_ms: z.number().int().min(1000).default(30_000),
  /** E86: hours before an unanswered choice-button prompt in the Mac app expires (default 24). */
  choice_ttl_hours: z.number().positive().optional(),
  /** E69: retire Main's Claude session after this much operator/agent inactivity. 0 disables. */
  main_idle_rotation_ms: z.number().int().min(0).default(43_200_000),
  /** E69: foreign messages injected into the next Main turn as dated context. E82 adds hidden `share_context` notes. */
  pending_context: z.object({
    max_items: z.number().int().positive().default(10),
    max_chars: z.number().int().positive().default(4000),
    /** E82: context-only items (`share_context`) older than this are not injected. 0 disables the cutoff. */
    context_ttl_ms: z.number().int().min(0).default(86_400_000),
  }).prefault({}),
});
export type AppAdapterConfig = z.infer<typeof AppAdapterSchema>;


/**
 * E90/E91 — Intercom: a glanceable surface (iPhone web app, later the Compact
 * ESP32 device) that follows one existing conversation. Each surface has its
 * own long random token, read from the env var named by `token_env` (never
 * written in the YAML). See docs/INTERCOM.md.
 */
export const IntercomFollowSchema = z.object({
  /** Contact id, e.g. `chris`. A `contact:` prefix is accepted and stripped. */
  contact: z.string().min(1).transform((v) => v.replace(/^contact:/, '')),
  /** Channel of the followed conversation, e.g. `telegram:peggy` (the DM) or a group channel. */
  channel: z.string().min(1),
  /** Forum-topic id (`thread:...`). Omit to follow the channel's main conversation. */
  topic: z.string().min(1).optional(),
});
export type IntercomFollowConfig = z.infer<typeof IntercomFollowSchema>;

export const IntercomSurfaceSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'surface id must be lowercase letters, digits, - or _'),
  /**
   * Name of the env var holding this surface's legacy shared token (at least 32 characters).
   * E96: optional. When set, the token becomes the surface's `legacy` device credential at
   * startup, so a phone paired before E96 keeps working. New devices pair with their own credential.
   */
  token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  profile: z.string().min(1).default('round466'),
  follow: IntercomFollowSchema,
  /** E96 — bare agent ids allowed to publish to this surface (Events, slots, widgets). `*` allows any agent. Empty: nobody. */
  publishers: z.array(z.string().min(1)).default([]),
  /** E96 — paired (non-revoked) devices allowed at once. */
  max_devices: z.number().int().min(1).max(50).default(10),
  /** Speak the agent's reply on the device after a push-to-talk message (`adapters.intercom.voice.speech`). False: never on this surface. */
  speech: z.boolean().default(true),
});
export type IntercomSurfaceConfig = z.infer<typeof IntercomSurfaceSchema>;

export const IntercomAdapterSchema = z.object({
  enabled: z.boolean().default(true),
  /** How long the interaction window stays open after the agent's turn ends. */
  interaction_grace_s: z.number().int().min(0).max(3600).default(120),
  /** Post a silent `⌨️ text` echo of each surface message into the followed Telegram chat. */
  echo_to_followed: z.boolean().default(true),
  /** Durable-event replay window per surface. */
  event_retention_days: z.number().int().positive().default(7),
  ping_interval_ms: z.number().int().min(1000).default(30_000),
  /** A socket that sends no valid hello within this time is closed with 4401. */
  hello_timeout_ms: z.number().int().min(100).default(5000),
  /** A running turn with no signal for this long is shown as idle and its window starts closing. */
  activity_stale_s: z.number().int().min(10).default(900),
  pair_ttl_hours: z.number().positive().default(12),
  pair_rate_limit_per_min: z.number().int().positive().default(10),
  calendar: z.object({
    /** Calendar names as `calctl calendars` reports them (case, emoji and punctuation are ignored when matching). */
    calendars: z.array(z.string().min(1)).default([]),
    cache_s: z.number().int().min(0).default(300),
    calctl_path: z.string().min(1).default('calctl'),
    timezone: z.string().min(1).default('America/New_York'),
  }).prefault({}),
  /** Desk mode (E94): the leave-by estimate on the day face. */
  desk: z.object({
    /** Timetable JSON (trains, holidays). Default: integrations/intercom/commute.json in the repo. */
    commute_file: z.string().min(1).optional(),
    /** Office-day plan (Markdown with a fenced `commute-plan` block: office_days, am_train, pm_train, am_travel_min, pm_travel_min, overrides). Re-read when its mtime changes. */
    plan_file: z.string().min(1).default('/Users/chrispatten/workspace/peggy-claude-code/memory/project_commute_plan.md'),
    /** Deprecated and ignored: calendar events no longer produce a leave-by (only trains and surface Events with `travel` do). Still accepted so existing configs load. */
    event_travel_min: z.number().int().min(0).max(240).default(20),
    /** Live MBTA V3 predictions: the "on my way" ETA and `delay_min` on the train departure. Off or unavailable: the scheduled behaviour. */
    mbta: z.object({
      enabled: z.boolean().default(true),
      /** Env var holding the MBTA API key (optional; without it the public 20 requests/min limit applies). */
      api_key_env: z.string().min(1).default('MBTA_API_KEY'),
      route: z.string().min(1).default('CR-Providence'),
      /** Boarding stop and direction (1 = inbound) for the morning train, and for the evening train (0 = outbound). */
      am_stop: z.string().min(1).default('place-NEC-2040'),
      pm_stop: z.string().min(1).default('place-sstat'),
      cache_s: z.number().int().min(5).max(300).default(30),
      /** An "on my way" flag expires after this many minutes even if the API never reports the departure. */
      on_my_way_timeout_min: z.number().int().min(10).max(720).default(180),
    }).prefault({}),
  }).prefault({}),
  /**
   * Push-to-talk (E92 S92.1 / S92.4): a surface streams 16 kHz PCM over its socket (`audio_start`,
   * binary frames, `audio_end`); the bus transcribes it and sends the text into the followed
   * conversation like a typed `send`. See docs/SURFACE_API.md "Push-to-talk audio".
   */
  voice: z.object({
    enabled: z.boolean().default(true),
    /** `auto`: ElevenLabs when its key env var is set, else OpenAI when its key is set, else `command` when `command.argv` is set, else voice is unavailable. */
    engine: z.enum(['auto', 'elevenlabs', 'openai', 'command']).default('auto'),
    /** ElevenLabs: Scribe speech-to-text, and the text-to-speech for spoken replies (`speech`). */
    elevenlabs: z.object({
      api_key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default('ELEVENLABS_API_KEY'),
      base_url: z.string().url().default('https://api.elevenlabs.io'),
      /** Scribe model for `POST /v1/speech-to-text`. */
      stt_model: z.string().min(1).default('scribe_v2'),
      /** Words to bias recognition towards (names, places): sent as `keyterms`. */
      keyterms: z.array(z.string().min(1).max(50)).max(100).default([]),
      /** Text-to-speech model for spoken replies. */
      tts_model: z.string().min(1).default('eleven_flash_v2_5'),
      /** The voice that speaks replies. List the account's voices with GET /v2/voices. */
      voice_id: z.string().regex(/^[A-Za-z0-9]{8,64}$/).default('XrExE9yKIg1WjnnlVkGX'),
      /** Raw PCM sent to devices: 16 kHz matches the Compact's I2S clock (shared with its microphones). */
      output_format: z.enum(['pcm_16000', 'pcm_22050', 'pcm_24000']).default('pcm_16000'),
      /** Optional per-request voice settings; absent keeps the voice's stored ones. */
      stability: z.number().min(0).max(1).optional(),
      similarity_boost: z.number().min(0).max(1).optional(),
      style: z.number().min(0).max(1).optional(),
      speed: z.number().min(0.7).max(1.2).optional(),
    }).prefault({}),
    openai: z.object({
      api_key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default('OPENAI_API_KEY'),
      model: z.string().min(1).default('gpt-4o-mini-transcribe'),
      base_url: z.string().url().default('https://api.openai.com/v1'),
      /** Optional vocabulary hint (names, places) passed as the transcription prompt. */
      prompt: z.string().max(800).optional(),
    }).prefault({}),
    /** A local engine: argv run without a shell; `{wav}` is replaced by the path of a 16-bit mono WAV file, `{lang}` by `language`. The transcript is its stdout. */
    command: z.object({
      argv: z.array(z.string().min(1)).min(1).optional(),
    }).prefault({}),
    /** ISO-639-1 language hint; empty lets the engine detect it. */
    language: z.string().max(8).default('en'),
    /** Audio past this length is dropped (the device stops at the same limit). */
    max_seconds: z.number().int().min(1).max(300).default(60),
    /** Shorter recordings are answered `empty` without transcribing. */
    min_ms: z.number().int().min(0).max(5000).default(300),
    /** A recording whose loudest sample stays under this (of 32,767) is silence: answered `empty`. 0 turns the check off. */
    silence_peak: z.number().int().min(0).max(32767).default(200),
    /** Interim transcripts while the button is held, at most one every this many ms (0 = off). */
    partial_interval_ms: z.number().int().min(0).max(30_000).default(2000),
    /** One transcription may take this long before the recording is answered `failed`. */
    timeout_ms: z.number().int().min(1000).max(300_000).default(20_000),
    /** A recording with no audio for this long is dropped (`failed` / `timeout`). */
    idle_timeout_ms: z.number().int().min(1000).max(120_000).default(15_000),
    /**
     * Speech (E92, E102). The agent speaks through the `speak` tool and is responsible for following the owner's
     * voice style guide: the bus applies no policy limits (no length, count, window, quiet-hours or typed-send
     * rules). It only declines for physical reasons: the device is asleep, its volume is 0, or it is not connected.
     * Old keys `max_seconds`, `timeout_ms`, `max_replies`, `reply_window_s`, `quiet_hours`, `timezone` and
     * `speak_max_chars` are accepted in a config file and ignored.
     */
    speech: z.object({
      enabled: z.boolean().default(true),
      /** Fallback auto-speech only: a plain-text reply this short is spoken whole; a longer one is spoken as its glance line. */
      max_chars: z.number().int().min(20).max(400).default(160),
      /** Technical, not a length cap: a text-to-speech stream that sends no bytes for this long is abandoned. */
      stall_timeout_s: z.number().int().min(2).max(300).default(20),
      /** Audio is sent at about real time, at most this many seconds ahead of playback (the device buffers about 32 s and drops the rest). */
      lead_s: z.number().min(1).max(25).default(8),
      /** Speak the reply's glance or short body when the agent never called `speak` for a voice message. Off by default. */
      fallback: z.boolean().default(false),
      /** Seconds after the first reply of a voice message to wait for a `speak` call before the fallback speaks. 0 = at once. */
      fallback_grace_s: z.number().min(0).max(30).default(3),
      /** Markdown voice style guide, re-read from disk each time. Injected into an agent session once per (session, content hash) on its first voice message. Empty: off. */
      style_file: z.string().default(''),
    }).prefault({}),
  }).prefault({}),
  /**
   * Compact Capture: long recordings from a surface (BOOT double-press on the Compact). The device streams numbered
   * IMA ADPCM chunks (`capture_start` / `capture_chunk` / `capture_end`, docs/INTERCOM.md "Capture"); the bus keeps
   * them in a durable spool, acknowledges each one, and on the end assembles a WAV, transcribes it with the
   * push-to-talk engine (`voice`) and sends a `[capture]` message into the surface's followed conversation.
   */
  capture: z.object({
    enabled: z.boolean().default(true),
    /** Chunk spool until a recording is assembled. Empty: `capture-spool` beside the bus database. */
    spool_dir: z.string().default(''),
    /** Finished recordings: `<out_dir>/<YYYY-MM-DD>/<id>.wav`, `.txt` and `.json`. Empty: `captures` beside the bus database. */
    out_dir: z.string().default(''),
    /** Local date for the folder and the times in the message. */
    timezone: z.string().default('America/New_York'),
    /** Audio past this length is refused (the Compact stops at 2 h). */
    max_seconds: z.number().int().min(60).max(4 * 3600).default(7200),
    /** A recording with no frames for this long and no `capture_end` is assembled from what arrived (marked partial). */
    stale_after_s: z.number().int().min(300).max(7 * 86400).default(6 * 3600),
    /** Transcribe the assembled recording (with `engine`). */
    transcribe: z.boolean().default(true),
    /**
     * Capture's own engine. `voice` (default): the push-to-talk engine. `elevenlabs` / `openai`: that API (key env
     * and model from `voice.*`). `command`: a local program (`command.argv`), e.g. `scripts/whisper-local.py`
     * (whisper.cpp). Push-to-talk keeps its own engine either way.
     */
    engine: z.enum(['voice', 'elevenlabs', 'openai', 'command']).default('voice'),
    /**
     * The local engine for `engine: command`: argv run without a shell, `{wav}` replaced by the WAV path and `{lang}`
     * by `voice.language`. `output: json` (default): stdout is `{text, segments:[{start,end,text,speaker?}], language?,
     * engine?}` and the whole recording goes in one run; `text`: stdout is plain text and the audio goes in
     * `segment_s` pieces.
     */
    command: z.object({
      argv: z.array(z.string().min(1)).min(1).optional(),
      output: z.enum(['json', 'text']).default('json'),
    }).prefault({}),
    /** Engines without long-form support get the audio in pieces this long (ElevenLabs Scribe gets it whole, diarized). */
    segment_s: z.number().int().min(60).max(1500).default(600),
    /** One transcription request may take this long. whisper.cpp large-v3-turbo on an M2 runs about 12x real time (2 h ≈ 10 min). */
    timeout_s: z.number().int().min(30).max(4 * 3600).default(900),
    /** Send the `[capture]` message to the followed conversation once the files are written. */
    wake: z.boolean().default(true),
  }).prefault({}),
  surfaces: z.array(IntercomSurfaceSchema).default([]),
}).superRefine((cfg, ctx) => {
  if (cfg.capture.engine === 'command' && !cfg.capture.command.argv) {
    ctx.addIssue({ code: 'custom', message: 'capture.engine "command" needs capture.command.argv', path: ['capture', 'command', 'argv'] });
  }
  const seen = new Set<string>();
  cfg.surfaces.forEach((s, i) => {
    if (seen.has(s.id)) ctx.addIssue({ code: 'custom', message: `Duplicate intercom surface id "${s.id}"`, path: ['surfaces', i, 'id'] });
    seen.add(s.id);
  });
});
export type IntercomAdapterConfig = z.infer<typeof IntercomAdapterSchema>;

/**
 * E89 — user notifications: durable "needs you soon" items raised by agents,
 * schedules and scripts and shown on Intercom surfaces. Opt-in. See docs/NOTIFICATIONS.md.
 */
export const NotificationsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Resolved and expired rows are deleted after this many days. */
  retention_days: z.number().int().positive().default(14),
  /** Names of env vars whose values are accepted as `Authorization: Bearer` tokens on /api/v1/notifications (each at least 16 characters). */
  api_tokens_env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
  /** Hand every new or changed notification to the followed conversation as hidden pending context. */
  context_to_followed: z.boolean().default(true),
  /** Writes per source per minute before the API answers 429. */
  rate_limit_per_min: z.number().int().positive().default(30),
});
export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>;

/**
 * E96 — Surface API v2: a second listener for `/api/v1/surface/*` and the static
 * web app, bound to the LAN with TLS. bus-core's own routes stay on `bus.host:bus.http_port`.
 * Surfaces themselves are still declared under `adapters.intercom.surfaces`. See docs/SURFACE_API.md.
 */
export const SurfaceApiConfigSchema = z.object({
  /** Start the separate surface listener. The `/api/v1/surface/*` routes are also mounted on the main port (localhost) either way. */
  enabled: z.boolean().default(false),
  host: z.string().min(1).default('0.0.0.0'),
  port: z.number().int().min(1).max(65535).default(3443),
  /** PEM files. Required when `enabled` (plain HTTP on the LAN is refused). Generate with `scripts/surface-cert.ts`. */
  tls: z.object({ cert: z.string().min(1), key: z.string().min(1) }).optional(),
  /** Per-resource replay log kept for delta resume, in revisions. Older revs get a `reset`. */
  log_retention_revs: z.number().int().min(10).max(10_000).default(500),
  /** Rapid changes to one resource are coalesced into at most one delta per this window. */
  delta_coalesce_ms: z.number().int().min(0).max(5000).default(250),
  /** Idempotency keys for actions are remembered this long. */
  action_key_ttl_hours: z.number().positive().default(48),
  /** E100: a terminal Event (answered, expired, withdrawn, cleared) stays in `events` as a tombstone this long after it ended. */
  event_tombstone_hours: z.number().positive().max(168).default(24),
  /** Largest asset the publishing upload accepts, in bytes (images for Event details, QR codes). */
  asset_max_bytes: z.number().int().min(1024).max(16_777_216).default(1_048_576),
  /** `POST /actions` and WS `action` frames per device per minute. */
  action_rate_limit_per_min: z.number().int().positive().default(30),
  sessions: z.object({
    /** A session with no activity for this long drops out of the sessions resource (unless it needs you). */
    activity_timeout_min: z.number().int().min(1).default(30),
    /** Include system sessions (scheduled routines, bus and agent-to-agent conversations) in the sessions resource. */
    include_system: z.boolean().default(false),
  }).prefault({}),
}).superRefine((cfg, ctx) => {
  if (cfg.enabled && !cfg.tls) ctx.addIssue({ code: 'custom', message: 'surface_api.tls (cert, key) is required when surface_api.enabled is true', path: ['tls'] });
});
export type SurfaceApiConfig = z.infer<typeof SurfaceApiConfigSchema>;

const AdaptersConfigSchema = z.object({
  telegram: z.union([TelegramAdapterSchema, z.record(z.string(), TelegramAdapterSchema)]).optional(),
  email: z.union([EmailAdapterSchema, z.record(z.string(), EmailAdapterSchema)]).optional(),
  bluebubbles: BlueBubblesAdapterSchema.optional(),
  'claude-code': ClaudeCodeAdapterSchema.optional(),
  'cc-headless': z.union([CcHeadlessAdapterSchema, z.record(z.string(), CcHeadlessAdapterSchema)]).optional(),
  'cc-pool': z.union([CcPoolAdapterSchema, z.record(z.string(), CcPoolAdapterSchema)]).optional(),
  pebble: PebbleAdapterSchema.optional(),
  siri: SiriAdapterSchema.optional(),
  app: AppAdapterSchema.optional(),
  intercom: IntercomAdapterSchema.optional(),
  slack: SlackAdapterSchema.optional(),
});

const MemoryConfigSchema = z.object({
  summarizer_interval_ms: z.number().int().positive().default(60000),
  session_idle_threshold_ms: z.number().int().positive().default(1800000),
  // Retired keys (context_window_hours, memory_inject_exclude, claude_api_model,
  // summary_max_tokens, structured_extraction) are not in the schema: zod
  // drops them, and the loader warns (RETIRED_MEMORY_KEYS in loader.ts).
  /**
   * Shell command(s) to run when a session is closed due to inactivity.
   * Executed via /bin/sh -c, so shell syntax is supported.
   *
   * Two forms:
   *   - string: runs for every channel
   *   - record: runs the command for the matching channel only; channels not
   *     listed are silently skipped
   *
   * Env vars available to the command:
   *   AGENTBUS_SESSION_ID    — full session UUID
   *   AGENTBUS_CHANNEL       — e.g. "claude-code", "telegram"
   *   AGENTBUS_CONTACT_ID    — contact identifier
   *   AGENTBUS_MESSAGE_COUNT — number of messages in the session
   *
   * Examples:
   *   # Global (all channels):
   *   on_session_close: "tmux send-keys -t my-pane '/clear' Enter"
   *
   *   # Per-channel:
   *   on_session_close:
   *     claude-code: "tmux send-keys -t pane-cc '/clear' Enter"
   *     telegram:    "tmux send-keys -t pane-tg '/clear' Enter"
   */
  on_session_close: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  /**
   * Minimum number of messages a session must have before it is eligible for
   * idle-expiration. Sessions below this threshold are left open even after
   * `session_idle_threshold_ms` has elapsed.
   *
   * Accepts the same two forms as `on_session_close`:
   *   - number: applies to all channels (default: 0 — no guard)
   *   - record: per-channel threshold; channels not listed default to 0
   *
   * Examples:
   *   session_close_min_messages: 1          # global: require at least 1 message
   *   session_close_min_messages:
   *     claude-code: 1
   *     telegram: 3
   */
  session_close_min_messages: z
    .union([z.number().int().min(0), z.record(z.string(), z.number().int().min(0))])
    .default(0),
});

/**
 * Per-agent media handling settings. Controls where inbound images are saved
 * on disk and how long files are retained before the TTL sweeper deletes them.
 *
 *   download_path — directory where attachments for this agent are written;
 *                   created at startup if it does not exist
 *   ttl_seconds   — retention window; defaults to 1 hour
 */
const AgentMediaSchema = z.object({
  download_path: z.string().min(1).refine(isAbsolute, {
    message: 'download_path must be an absolute path',
  }),
  ttl_seconds: z.number().int().positive().default(3600),
});

/**
 * An owner contact (E65): a person who receives bus advisories about this
 * agent, on one channel. `contact_id` is a bare key of `contacts`; `channel`
 * is the exact channel their conversation arrives on (e.g. "telegram",
 * "telegram:peggy", "app"). Owners are used for advisories (and E68
 * proposals) only — they are not a trust tier.
 */
const AgentOwnerSchema = z.object({
  channel: z.string().min(1),
  contact_id: z.string().min(1).refine((id) => !id.startsWith('contact:'), {
    message: 'contact_id must be a bare contact key (drop the "contact:" prefix)',
  }),
});

/** Journalers that can carry out a journal run (E66). See docs/JOURNALING.md. */
export const JOURNALER_IDS = ['system-message', 'cc-headless', 'script'] as const;
export type JournalerId = (typeof JOURNALER_IDS)[number];

/**
 * Per-agent journaling (E66 S66.1): when the bus journals this agent's
 * conversations (triggers) and who does it (the journaler chain). Replaces
 * the `adapters.cc-headless.journaling` block, which still works as a
 * deprecated alias for agents without this block.
 */
const AgentJournalingSchema = z.object({
  enabled: z.boolean().default(true),
  /**
   * Journalers to try, in order. The bus moves to the next one when a
   * journaler can't run or fails. Entries the agent's runtime can never
   * support are skipped. Default: every journaler, in the order below, with
   * `script` only when `script.command` is set.
   */
  chain: z.array(z.enum(JOURNALER_IDS)).min(1).optional(),
  /** Pause trigger: idle gap before a conversation is evaluated. Default 30 min. */
  threshold_ms: JournalingThresholdSchema.default({ default: 1_800_000 }),
  /** Ceiling trigger: max time since the last journal (or session start). Unset → no ceiling. */
  ceiling_ms: z.number().int().positive().optional(),
  /** New human messages needed before a non-final trigger journals. */
  min_human_messages: z.number().int().positive().default(2),
  /** Per-run timeout for journalers that wait on the agent. */
  timeout_ms: z.number().int().positive().default(300_000),
  /** Model for journal runs. Default: the agent's runtime model. */
  model: z.string().min(1).optional(),
  /** Journaling instruction. Default: the built-in prompt. */
  prompt: z.string().min(1).optional(),
  'system-message': z
    .object({
      timeout_ms: z.number().int().positive().optional(),
      model: z.string().min(1).optional(),
      prompt: z.string().min(1).optional(),
    })
    .optional(),
  'cc-headless': z
    .object({
      model: z.string().min(1).optional(),
      prompt: z.string().min(1).optional(),
    })
    .optional(),
  script: z
    .object({
      /** Executable run directly (no shell). Absolute, or resolved against the agent's working_dir. */
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      timeout_ms: z.number().int().positive().optional(),
      env: z.record(z.string(), z.string()).default({}),
      model: z.string().min(1).optional(),
    })
    .optional(),
  /**
   * E68 S68.1 — consolidation: a periodic agent-level pass that turns the
   * daily journals into lasting memory. Runs on its own cron (not the
   * scheduler), through the same journaler chain, and is skipped when no
   * session journal completed since the last pass. See docs/AGENT_LEARNING.md.
   */
  consolidation: z
    .object({
      enabled: z.boolean().default(true),
      /** Cron expression (5 or 6 fields). Default nightly at 03:00. */
      cron: z.string().min(1).default(DEFAULT_CONSOLIDATION_CRON),
      /** IANA time zone for `cron`. Default: the bus host's local time zone. */
      timezone: z.string().min(1).optional(),
      /** Consolidation instruction. Default: the built-in prompt. */
      prompt: z.string().min(1).optional(),
      /** Line budget for MEMORY.md. Capped at the native 200-line load limit. */
      max_memory_lines: z.number().int().positive().max(200).default(200),
      /** Per-run timeout. Default: the journaling timeout_ms. */
      timeout_ms: z.number().int().positive().optional(),
    })
    .optional(),
}).superRefine((j, ctx) => {
  const chain = j.chain ?? [];
  const seen = new Set<string>();
  chain.forEach((id, i) => {
    if (seen.has(id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate journaler "${id}" in chain`, path: ['chain', i] });
    }
    seen.add(id);
  });
  if (chain.includes('script') && !j.script) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'chain includes "script" but journaling.script.command is not set',
      path: ['script'],
    });
  }
  if (j.consolidation) {
    try {
      new Cron(j.consolidation.cron, { paused: true, ...(j.consolidation.timezone ? { timezone: j.consolidation.timezone } : {}) }).stop();
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `invalid consolidation cron/timezone: ${err instanceof Error ? err.message : String(err)}`,
        path: ['consolidation', 'cron'],
      });
    }
  }
});

export type AgentJournalingConfig = z.infer<typeof AgentJournalingSchema>;

/**
 * Per-agent memory layout (E67 S67.1): where the agent's memory files live
 * and how the bus builds `recent.md` from the daily journals. Shared by
 * journaling (the memory dir handed to journalers) and loading (native auto
 * memory's `autoMemoryDirectory`, or bus injection on runtimes without
 * native memory). Every field is optional; unset fields fall back to the
 * deprecated `adapters.cc-headless.memory` block, then to the defaults.
 * See docs/AGENT_MEMORY.md.
 */
const AgentMemorySchema = z.object({
  /** Memory directory: relative to the agent's working_dir, or absolute. Default `memory`. */
  dir: z.string().min(1).optional(),
  /** Index file inside `dir`. Default `MEMORY.md`. */
  index_file: z.string().min(1).optional(),
  /** Subdirectory of `dir` with the daily journals `YYYY-MM-DD.md`. Default `daily`. */
  daily_subdir: z.string().min(1).optional(),
  /** Days of daily journals in `recent.md` (today and the previous N-1, local dates). Default 3; 0 = none. */
  lookback_days: z.number().int().nonnegative().optional(),
  /** Character budget for the whole `recent.md`. Default 20000. */
  recent_budget_chars: z.number().int().min(500).optional(),
  /**
   * Load memory natively (Claude Code auto memory pointed at `dir`) on
   * runtimes that support it. Default true. false keeps bus injection of
   * the index and `recent.md` (cc-headless only).
   */
  native: z.boolean().optional(),
});

export type AgentMemoryConfig = z.infer<typeof AgentMemorySchema>;

/**
 * Per-agent configuration, keyed by recipient id (e.g. "agent:claude").
 * Additional agent-scoped settings live here under the same key: E65 adds
 * `owners`; E66 adds `journaling`, E67 `memory`, E68 `protected_paths`.
 */
const AgentConfigSchema = z.object({
  media: AgentMediaSchema.optional(),
  owners: z.array(AgentOwnerSchema).optional(),
  journaling: AgentJournalingSchema.optional(),
  memory: AgentMemorySchema.optional(),
  /**
   * E68 S68.4 — files and directories (trailing `/`) the agent may not edit
   * itself; it proposes changes with `propose_change` and an owner approves.
   * Relative to the agent's working_dir, or absolute. Replaces the default
   * list: `CLAUDE.md`, the files the runtime's `system_prompt` imports with
   * `@path`, `skills/` and `.claude/`. The memory dir is never protected.
   * See docs/AGENT_LEARNING.md#protected-paths.
   */
  protected_paths: z.array(z.string().min(1)).optional(),
  /**
   * E83 — pending context (E69) and shared context (E82) for this agent. The
   * limits fall back, field by field, to `adapters.app.pending_context`.
   * `channels` lists the exact channels whose `general` conversation is a
   * primary conversation, like the Mac app's Main (for example
   * `telegram:peggy`, the agent's Telegram DM): context sent into it from
   * elsewhere reaches the agent's next turn. Opt-in; empty by default.
   */
  pending_context: z.object({
    max_items: z.number().int().positive().optional(),
    max_chars: z.number().int().positive().optional(),
    context_ttl_ms: z.number().int().min(0).optional(),
    channels: z.array(z.string().min(1)).default([]),
  }).optional(),
});

/**
 * A topic-classification rule. Rules are evaluated in order; the first match
 * wins. A rule can match by keyword list, regex pattern, or both (keyword
 * checked first). Patterns are compiled once at factory construction time to
 * avoid per-message RegExp allocation and ReDoS risk.
 */
const TopicRuleSchema = z.object({
  topic: z.string(),
  keywords: z.array(z.string()).optional(),
  pattern: z.string().optional(),
});

/**
 * Numeric weights used by Stage 60 (priority-score) to compute a 0–100
 * priority score. Scores ≥ 70 → urgent; ≥ 40 → high; < 40 → normal.
 */
const PriorityWeightsSchema = z.object({
  base_score: z.number().default(0),
  /** Bonus applied when the message topic is any non-'general' value */
  topic_bonus: z.number().default(40),
  vip_sender_bonus: z.number().default(20),
  urgency_keyword_bonus: z.number().default(15),
});

/** A single delivery destination: which adapter to use and which recipient ID to address. */
const RouteTargetSchema = z.object({
  adapterId: z.string(),
  recipientId: z.string(),
});

/**
 * A routing rule. match fields are AND-ed; omitted fields match anything.
 * An empty match ({}) is a catch-all — if it appears before the last rule,
 * route-resolve emits a construction-time warning.
 * also_notify fans the message out to additional targets alongside target.
 */
const RouteRuleSchema = z.object({
  match: z.object({
    sender: z.string().optional(),
    channel: z.string().optional(),
    topic: z.string().optional(),
  }),
  target: RouteTargetSchema,
  also_notify: z.array(RouteTargetSchema).optional(),
});

/**
 * A relay target: a different channel a message should be re-arrived on,
 * plus a template rendered over its body. `{{body}}`, `{{sender}}`, and
 * `{{channel}}` (the *source* channel) placeholders are substituted by the
 * `channel-relay` stage (Stage 25) using the same `{{variable}}` renderer
 * `prompt-renderer.ts` uses for cc-headless system prompts.
 */
const RelayTargetSchema = z.object({
  channel: z.string(),
  template: z.string().default('{{body}}'),
});

/**
 * A relay rule (E26). Unlike a route rule — which picks a delivery target for
 * an already-arrived message — a relay rule re-submits the message as a
 * brand-new inbound arrival on a different channel, with its body rewritten.
 * match fields are AND-ed the same way RouteRuleSchema.match is; an empty
 * match ({}) is a catch-all — if it appears before the last rule,
 * channel-relay emits a construction-time warning.
 */
const RelayRuleSchema = z.object({
  match: z.object({
    sender: z.string().optional(),
    channel: z.string().optional(),
    topic: z.string().optional(),
  }),
  target: RelayTargetSchema,
});

/**
 * Controls every aspect of inbound message processing: deduplication window,
 * unrouted-message behaviour, topic classification rules, priority scoring
 * weights, and routing/relay rules. All fields have sensible defaults so an
 * empty pipeline: {} block is valid.
 */
const PipelineConfigSchema = z.object({
  stages: z.array(z.string()).optional(),
  dedup_window_ms: z.number().int().positive().default(30000),
  drop_unrouted: z.boolean().default(false),
  topic_rules: z.array(TopicRuleSchema).default([]),
  priority_weights: PriorityWeightsSchema.default({ base_score: 0, topic_bonus: 40, vip_sender_bonus: 20, urgency_keyword_bonus: 15 }),
  urgency_keywords: z.array(z.string()).default(['urgent', 'asap', 'emergency', 'critical']),
  vip_contacts: z.array(z.string()).default([]),
  routes: z.array(RouteRuleSchema).default([]),
  relays: z.array(RelayRuleSchema).default([]),
});

/**
 * A static schedule entry defined in config.yaml.
 * Either `cron` or `fire_at` must be provided (not both).
 */
const ScheduleEntrySchema = z
  .object({
    id: z.string().min(1),
    cron: z.string().optional(),
    fire_at: z.string().optional(),
    timezone: z.string().default('UTC'),
    channel: z.string(),
    sender: z.string(),
    prompt: z.string(),
    label: z.string().optional(),
    // No default here (E53 D1) — undefined means "the scheduler decides",
    // which for a cron entry is sched:<label-slug>; see default-topic.ts.
    topic: z.string().min(1).optional(),
    priority: z.enum(['normal', 'high', 'urgent']).default('normal'),
    max_fires: z.number().int().positive().optional(),
    /** Model this job's pane should launch with, e.g. "haiku" (E53). Unset = pool/override default. */
    model: z.string().min(1).max(100).optional(),
  })
  .refine((d) => !!(d.cron ?? d.fire_at), {
    message: 'Each schedule entry must specify either cron or fire_at',
  })
  .refine(
    (d) => {
      if (!d.fire_at) return true;
      try {
        parseFireAt(d.fire_at, d.timezone);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'fire_at must be a valid ISO 8601 timestamp, and timezone a valid IANA time zone' },
  );

/**
 * E79 — live tool-status line style. `phrases` (default) shows short fixed
 * phrases such as "Checking the calendar"; `raw` restores the E29 lines that
 * name the tool and its arguments. `phrases_file` overrides the bundled
 * scripts/hooks/tool-status-phrases.json for cc-headless (the pool hook reads
 * AGENTBUS_TOOL_STATUS_PHRASES / AGENTBUS_TOOL_STATUS_MODE instead).
 */
const ToolStatusConfigSchema = z.object({
  mode: z.enum(['phrases', 'raw']).default('phrases'),
  phrases_file: z.string().optional(),
});

const SchedulerConfigSchema = z.object({
  tick_interval_ms: z.number().int().positive().default(30000),
  enabled: z.boolean().default(true),
});

/**
 * One `/model` catalog entry (E54). Mirrors `ModelEntry` in
 * src/models/catalog.ts; entries here are merged over the built-in catalog,
 * replacing a built-in entry with the same `id`.
 */
const ModelEntrySchema = z.object({
  /** Concrete model id passed to `--model`, e.g. "claude-opus-5-5". */
  id: z.string().min(1).max(100),
  /** Model family, lower-case, e.g. "opus". */
  family: z.string().min(1).max(50).transform((f) => f.toLowerCase()),
  /** Dotted numeric version, e.g. "5.5". */
  version: z.string().regex(/^\d+(\.\d+)*$/, 'version must be dotted numbers, e.g. "5.5"'),
  /** Display label, e.g. "Opus 5.5". */
  label: z.string().min(1).max(100),
  /** Hidden from the picker; still resolvable by exact id or version. */
  deprecated: z.boolean().optional(),
});

const ModelsConfigSchema = z.object({
  /** Extra or overriding catalog entries for `/model` (E54). */
  catalog: z.array(ModelEntrySchema).optional(),
});

/**
 * Root application config schema. Validated at startup; an error here is
 * fatal. All stage factories, adapters, and the HTTP server receive the
 * resulting AppConfig object.
 *
 * contacts validation: enforces that each contact's `id` field matches its
 * map key so lookups and cross-references are unambiguous.
 */
export const AppConfigSchema = z.object({
  bus: BusConfigSchema,
  tool_status: ToolStatusConfigSchema.default({ mode: 'phrases' }),
  adapters: AdaptersConfigSchema,
  notifications: NotificationsConfigSchema.optional(),
  surface_api: SurfaceApiConfigSchema.prefault({}),
  contacts: z.record(z.string(), ContactSchema).default({}).superRefine((contacts, ctx) => {
    for (const [key, contact] of Object.entries(contacts)) {
      if (contact.id !== key) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Contact id "${contact.id}" must match its record key "${key}"`,
          path: [key, 'id'],
        });
      }
    }

    // Pebble and Siri bearer tokens double as sender identity — a token shared
    // by two contacts would make sender resolution ambiguous, so duplicates are
    // rejected per platform.
    for (const platform of ['pebble', 'siri', 'app'] as const) {
      const byToken = new Map<string, string>();
      for (const [key, contact] of Object.entries(contacts)) {
        const token = contact.platforms[platform]?.token;
        if (!token) continue;
        const owner = byToken.get(token);
        if (owner) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate ${platform} token — also used by contact "${owner}"`,
            path: [key, 'platforms', platform, 'token'],
          });
        } else {
          byToken.set(token, key);
        }
      }
    }

    // A Slack member id maps outbound DMs to one contact; two contacts on the
    // same id would make delivery and the transcript ambiguous.
    const bySlackId = new Map<string, string>();
    for (const [key, contact] of Object.entries(contacts)) {
      const userId = contact.platforms.slack?.user_id;
      if (!userId) continue;
      const owner = bySlackId.get(userId);
      if (owner) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate slack user_id — also used by contact "${owner}"`,
          path: [key, 'platforms', 'slack', 'user_id'],
        });
      } else {
        bySlackId.set(userId, key);
      }
    }
  }),
  topics: z.array(z.string()).default(['general']),
  agents: z.record(z.string(), AgentConfigSchema).default({}),
  memory: MemoryConfigSchema,
  scheduler: SchedulerConfigSchema.default({ tick_interval_ms: 30000, enabled: true }),
  schedules: z.array(ScheduleEntrySchema).default([]).superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const { id } = entries[i]!;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate schedule id "${id}" — each schedule must have a unique id`,
          path: [i, 'id'],
        });
      }
      seen.add(id);
    }
  }),
  models: ModelsConfigSchema.optional(),
  pipeline: PipelineConfigSchema.default({
    dedup_window_ms: 30000,
    drop_unrouted: false,
    topic_rules: [],
    priority_weights: { base_score: 0, topic_bonus: 40, vip_sender_bonus: 20, urgency_keyword_bonus: 15 },
    urgency_keywords: ['urgent', 'asap', 'emergency', 'critical'],
    vip_contacts: [],
    routes: [],
    relays: [],
  }),
}).superRefine((cfg, ctx) => {
  // E65 — owner contacts must name a configured contact, once per channel.
  for (const [agentKey, agent] of Object.entries(cfg.agents)) {
    const seen = new Set<string>();
    (agent.owners ?? []).forEach((owner, i) => {
      if (!cfg.contacts[owner.contact_id]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Owner contact "${owner.contact_id}" is not defined under contacts`,
          path: ['agents', agentKey, 'owners', i, 'contact_id'],
        });
      }
      const key = `${owner.contact_id}\u0000${owner.channel}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate owner ${owner.contact_id} on ${owner.channel}`,
          path: ['agents', agentKey, 'owners', i],
        });
      }
      seen.add(key);
    });
  }
});

/** Fully-typed application configuration */
export type AppConfig = z.infer<typeof AppConfigSchema>;

/** Normalised config for a single Telegram bot instance. */
export interface TelegramInstanceConfig {
  /** Bot name used as the adapter id suffix, or null for the legacy single-bot form. */
  name: string | null;
  token: string;
  poll_timeout: number;
  plugin?: string;
  choice_ttl_hours?: number;
  send_paths?: string[];
}

/**
 * Normalises `config.adapters.telegram` into a flat list of instances.
 *
 * Accepts both forms:
 *   - Legacy single-bot: `{ token, poll_timeout?, plugin? }` → one instance with name=null
 *   - Named record: `{ peggy: { token, ... }, jarvis: { token, ... } }` → one instance per key
 *
 * Throws if any tokens are duplicated across instances.
 */
export function getTelegramInstances(config: AppConfig): TelegramInstanceConfig[] {
  const telegram = config.adapters.telegram;
  if (!telegram) return [];

  // Discriminate: single-bot form has 'token' as a string at the top level.
  if (typeof (telegram as { token?: unknown }).token === 'string') {
    const t = telegram as { token: string; poll_timeout: number; plugin?: string; choice_ttl_hours?: number; send_paths?: string[] };
    return [{ name: null, token: t.token, poll_timeout: t.poll_timeout, plugin: t.plugin, choice_ttl_hours: t.choice_ttl_hours, send_paths: t.send_paths }];
  }

  // Named-record form.
  const record = telegram as Record<string, { token: string; poll_timeout: number; plugin?: string; choice_ttl_hours?: number; send_paths?: string[] }>;
  const seen = new Set<string>();
  const instances: TelegramInstanceConfig[] = [];

  const VALID_INSTANCE_NAME_RE = /^[a-z0-9_-]+$/;

  for (const [name, cfg] of Object.entries(record)) {
    if (!VALID_INSTANCE_NAME_RE.test(name)) {
      throw new Error(
        `Invalid Telegram instance name "${name}" — only lowercase letters, digits, hyphens, and underscores are allowed`,
      );
    }
    if (seen.has(cfg.token)) {
      throw new Error(
        `Duplicate Telegram bot token for instance "${name}" — each bot must have a unique token`,
      );
    }
    seen.add(cfg.token);
    instances.push({ name, token: cfg.token, poll_timeout: cfg.poll_timeout, plugin: cfg.plugin, choice_ttl_hours: cfg.choice_ttl_hours, send_paths: cfg.send_paths });
  }

  return instances;
}

/** Validated config for a single email adapter (one mailbox). */
export type EmailAdapterConfig = z.infer<typeof EmailAdapterSchema>;

/** Normalised config for a single email account instance. */
export interface EmailInstanceConfig extends EmailAdapterConfig {
  /** Account name used as the adapter id suffix, or null for the single-account form. */
  name: string | null;
}

/**
 * Normalises `config.adapters.email` into a flat list of instances.
 *
 * Accepts both forms, mirroring getTelegramInstances():
 *   - Single account: `{ imap, smtp, ... }` → one instance with name=null (id "email")
 *   - Named record: `{ peggy: { imap, ... }, work: { imap, ... } }` → one per key
 *     (ids "email:peggy", "email:work")
 *
 * Throws on an invalid instance name or a duplicate IMAP account across instances.
 */
export function getEmailInstances(config: AppConfig): EmailInstanceConfig[] {
  const email = config.adapters.email;
  if (!email) return [];

  // Discriminate: the single-account form has the `imap` block at the top level.
  if ('imap' in email && typeof (email as { imap?: unknown }).imap === 'object') {
    return [{ name: null, ...(email as EmailAdapterConfig) }];
  }

  const record = email as Record<string, EmailAdapterConfig>;
  const seen = new Set<string>();
  const instances: EmailInstanceConfig[] = [];

  const VALID_INSTANCE_NAME_RE = /^[a-z0-9_-]+$/;

  for (const [name, cfg] of Object.entries(record)) {
    if (!VALID_INSTANCE_NAME_RE.test(name)) {
      throw new Error(
        `Invalid email instance name "${name}" — only lowercase letters, digits, hyphens, and underscores are allowed`,
      );
    }
    const accountKey = `${cfg.imap.host}:${cfg.imap.user.toLowerCase()}`;
    if (seen.has(accountKey)) {
      throw new Error(
        `Duplicate email account "${cfg.imap.user}" on "${cfg.imap.host}" for instance "${name}" — each mailbox must be unique`,
      );
    }
    seen.add(accountKey);
    instances.push({ name, ...cfg });
  }

  return instances;
}

/** Resolved config for a single headless Claude Code adapter instance. */
export type CcHeadlessAdapterConfig = z.infer<typeof CcHeadlessAdapterSchema>;

/** Normalised config for a single `cc-headless` agent instance. */
export interface CcHeadlessInstanceConfig extends CcHeadlessAdapterConfig {
  /** Instance name used as the adapter id suffix, or null for the legacy single-instance form. */
  name: string | null;
}

/**
 * Normalises `config.adapters['cc-headless']` into a flat list of instances.
 *
 * Accepts both forms, mirroring getTelegramInstances()/getEmailInstances():
 *   - Legacy single-instance: `{ agent_id, system_prompt, ... }` → one instance with name=null
 *   - Named record: `{ peggy: { agent_id, ... }, pokeclaude: { agent_id, ... } }` → one per key
 *
 * Throws on an invalid instance name or a duplicate `agent_id` across instances
 * — `agent_id` is the key both the poll fetch and journaling routing scope on,
 * so it must be unique.
 */
export function getCcHeadlessInstances(config: AppConfig): CcHeadlessInstanceConfig[] {
  const headless = config.adapters['cc-headless'];
  if (!headless) return [];

  // Discriminate: the single-instance form has `system_prompt` (required) at the top level.
  if (typeof (headless as { system_prompt?: unknown }).system_prompt === 'string') {
    return [{ name: null, ...(headless as CcHeadlessAdapterConfig) }];
  }

  const record = headless as Record<string, CcHeadlessAdapterConfig>;
  const seen = new Set<string>();
  const instances: CcHeadlessInstanceConfig[] = [];

  const VALID_INSTANCE_NAME_RE = /^[a-z0-9_-]+$/;

  for (const [name, cfg] of Object.entries(record)) {
    if (!VALID_INSTANCE_NAME_RE.test(name)) {
      throw new Error(
        `Invalid cc-headless instance name "${name}" — only lowercase letters, digits, hyphens, and underscores are allowed`,
      );
    }
    if (seen.has(cfg.agent_id)) {
      throw new Error(
        `Duplicate cc-headless agent_id "${cfg.agent_id}" for instance "${name}" — each headless agent must have a unique agent_id`,
      );
    }
    seen.add(cfg.agent_id);
    instances.push({ name, ...cfg });
  }

  return instances;
}

/** Resolved config for a single `cc-pool` adapter instance. */
export type CcPoolAdapterConfig = z.infer<typeof CcPoolAdapterSchema>;

/** Normalised config for a single `cc-pool` instance. */
export interface CcPoolInstanceConfig extends CcPoolAdapterConfig {
  /** Instance name used as the adapter id suffix, or null for the single-instance form. */
  name: string | null;
}

/**
 * Normalises `config.adapters['cc-pool']` into a flat list of instances.
 *
 * Accepts both forms, mirroring getCcHeadlessInstances():
 *   - Single-instance: `{ agent_id, tmux_session, ... }` → one instance with name=null
 *   - Named record: `{ 'peggy-pool': { agent_id, ... }, ... }` → one per key
 *
 * Throws on an invalid instance name, a duplicate `agent_id` across instances
 * (the pool's routing target must be unique), a duplicate `tmux_session`
 * across instances (two pools cannot share one tmux session), or on
 * `growth: 'fixed'` combined with an explicit `max_panes` below `panes`
 * (fixed pools ignore `max_panes`, so a value below `panes` can only be an
 * operator mistake worth catching at load time).
 */
export function getCcPoolInstances(config: AppConfig): CcPoolInstanceConfig[] {
  const pool = config.adapters['cc-pool'];
  if (!pool) return [];

  const checkGrowth = (cfg: CcPoolAdapterConfig, name: string | null) => {
    const label = name === null ? 'cc-pool config' : `cc-pool instance "${name}"`;
    if (cfg.growth === 'fixed' && cfg.max_panes !== undefined && cfg.max_panes < cfg.panes) {
      throw new Error(
        `${label} has growth: 'fixed' with max_panes (${cfg.max_panes}) below panes ` +
          `(${cfg.panes}) — fixed pools ignore max_panes, so remove it or set it to at least panes`,
      );
    }
    const softCap = cfg.lease?.soft_cap_panes;
    const capacity = cfg.growth === 'dynamic' ? (cfg.max_panes ?? cfg.panes) : cfg.panes;
    if (softCap !== undefined && softCap > capacity) {
      throw new Error(
        `${label} has lease.soft_cap_panes (${softCap}) above the pool's capacity (${capacity}: ` +
          `${cfg.growth === 'dynamic' ? 'max_panes' : 'panes'}) — it can never be exceeded, so lower it or remove it`,
      );
    }
  };

  // Discriminate: the single-instance form has `agent_id` (required) at the top level.
  if (typeof (pool as { agent_id?: unknown }).agent_id === 'string') {
    const cfg = pool as CcPoolAdapterConfig;
    checkGrowth(cfg, null);
    return [{ name: null, ...cfg }];
  }

  const record = pool as Record<string, CcPoolAdapterConfig>;
  const seenAgentIds = new Set<string>();
  const seenTmuxSessions = new Set<string>();
  const instances: CcPoolInstanceConfig[] = [];

  const VALID_INSTANCE_NAME_RE = /^[a-z0-9_-]+$/;

  for (const [name, cfg] of Object.entries(record)) {
    if (!VALID_INSTANCE_NAME_RE.test(name)) {
      throw new Error(
        `Invalid cc-pool instance name "${name}" — only lowercase letters, digits, hyphens, and underscores are allowed`,
      );
    }
    if (seenAgentIds.has(cfg.agent_id)) {
      throw new Error(
        `Duplicate cc-pool agent_id "${cfg.agent_id}" for instance "${name}" — each pool must have a unique agent_id`,
      );
    }
    seenAgentIds.add(cfg.agent_id);
    if (seenTmuxSessions.has(cfg.tmux_session)) {
      throw new Error(
        `Duplicate cc-pool tmux_session "${cfg.tmux_session}" for instance "${name}" — each pool must have a unique tmux_session`,
      );
    }
    seenTmuxSessions.add(cfg.tmux_session);
    checkGrowth(cfg, name);
    instances.push({ name, ...cfg });
  }

  return instances;
}

/**
 * Resolve the per-channel journaling threshold (ms) from a `threshold_ms`
 * config value. Mirrors `SessionTracker.minMessagesForChannel`:
 *   - flat number: applies to every channel
 *   - record: channel-specific value, falling back to the required `default`
 */
export function journalingThresholdForChannel(
  threshold: number | Record<string, number>,
  channel: string,
): number {
  if (typeof threshold === 'number') return threshold;
  return threshold[channel] ?? threshold['default'];
}
