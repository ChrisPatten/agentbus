import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import type Database from 'better-sqlite3';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface Migration {
  version: number;
  description: string;
  sql: string;
}

function loadMigrations(): Migration[] {
  const migrationsDir = join(__dirname, 'migrations');
  return [
    {
      version: 1,
      description: 'Initial schema',
      sql: readFileSync(join(migrationsDir, '001_initial_schema.sql'), 'utf-8'),
    },
    {
      version: 2,
      description: 'Paused adapters',
      sql: readFileSync(join(migrationsDir, '002_paused_adapters.sql'), 'utf-8'),
    },
    {
      version: 3,
      description: 'Memories table + session status columns',
      sql: readFileSync(join(migrationsDir, '003_memories.sql'), 'utf-8'),
    },
    {
      version: 4,
      description: 'Scheduled items',
      sql: readFileSync(join(migrationsDir, '004_scheduled_items.sql'), 'utf-8'),
    },
    {
      version: 5,
      description: 'Scheduled items channel/status index',
      sql: readFileSync(join(migrationsDir, '005_scheduled_items_channel_idx.sql'), 'utf-8'),
    },
    {
      version: 6,
      description: 'Attachments table',
      sql: readFileSync(join(migrationsDir, '006_attachments.sql'), 'utf-8'),
    },
    {
      version: 7,
      description: 'Memory channel scoping',
      sql: readFileSync(join(migrationsDir, '007_memory_channel_scope.sql'), 'utf-8'),
    },
    {
      version: 8,
      description: 'Session claude_session_id column',
      sql: readFileSync(join(migrationsDir, '008_session_claude_id.sql'), 'utf-8'),
    },
    {
      version: 9,
      description: 'Session last_journaled_at column',
      sql: readFileSync(join(migrationsDir, '009_session_last_journaled.sql'), 'utf-8'),
    },
    {
      version: 10,
      description: 'Email threads table',
      sql: readFileSync(join(migrationsDir, '010_email_threads.sql'), 'utf-8'),
    },
    {
      version: 11,
      description: 'Session agent_id column',
      sql: readFileSync(join(migrationsDir, '011_session_agent_id.sql'), 'utf-8'),
    },
    {
      version: 12,
      description: 'Generic thread store',
      sql: readFileSync(join(migrationsDir, '012_threads.sql'), 'utf-8'),
    },
    {
      version: 13,
      description: 'Scheduled items stale_after_ms + dead_letter status',
      sql: readFileSync(join(migrationsDir, '013_scheduled_items_stale_after_ms.sql'), 'utf-8'),
    },
    {
      version: 14,
      description: 'turn_costs table',
      sql: readFileSync(join(migrationsDir, '014_turn_costs.sql'), 'utf-8'),
    },
    {
      version: 15,
      description: 'headless_model_overrides table',
      sql: readFileSync(join(migrationsDir, '015_headless_model_overrides.sql'), 'utf-8'),
    },
    {
      version: 16,
      description: 'Pool leases (interactive Claude Code session pool)',
      sql: readFileSync(join(migrationsDir, '016_pool_leases.sql'), 'utf-8'),
    },
    {
      version: 17,
      description: 'Per-session context-block ledger',
      sql: readFileSync(join(migrationsDir, '017_context_blocks.sql'), 'utf-8'),
    },
    {
      version: 18,
      description: 'Knowledge store (agent-managed structured knowledge)',
      sql: readFileSync(join(migrationsDir, '018_knowledge.sql'), 'utf-8'),
    },
    {
      version: 19,
      description: 'Approval requests (cross-adapter human-in-the-loop, E51)',
      sql: readFileSync(join(migrationsDir, '019_approval_requests.sql'), 'utf-8'),
    },
    {
      version: 20,
      description: 'Pool pane watchdog: pool_leases.last_turn_ended_at + pane_incidents (E52)',
      sql: readFileSync(join(migrationsDir, '020_pane_watchdog.sql'), 'utf-8'),
    },
    {
      version: 21,
      description: 'model_overrides table replaces headless_model_overrides (E53 S53.1)',
      sql: readFileSync(join(migrationsDir, '021_model_overrides.sql'), 'utf-8'),
    },
    {
      version: 22,
      description: 'Scheduled items model column (E53 S53.3)',
      sql: readFileSync(join(migrationsDir, '022_scheduled_items_model.sql'), 'utf-8'),
    },
    {
      version: 23,
      description: 'Pool leases model column (E53 S53.4)',
      sql: readFileSync(join(migrationsDir, '023_pool_leases_model.sql'), 'utf-8'),
    },
    {
      version: 24,
      description: 'Durable app events and read state (E59)',
      sql: readFileSync(join(migrationsDir, '024_app_events.sql'), 'utf-8'),
    },
    {
      version: 25,
      description: 'Bus advisories (E65)',
      sql: readFileSync(join(migrationsDir, '025_advisories.sql'), 'utf-8'),
    },
    {
      version: 26,
      description: 'Pluggable journaling: cursor, state, snapshots, runs (E66)',
      sql: readFileSync(join(migrationsDir, '026_journaling.sql'), 'utf-8'),
    },
    {
      version: 27,
      description: 'Recent-memory freshness per harness session (E67)',
      sql: readFileSync(join(migrationsDir, '027_memory_recent_seen.sql'), 'utf-8'),
    },
    {
      version: 30,
      description: 'Email IMAP catch-up state',
      sql: readFileSync(join(migrationsDir, '030_email_imap_state.sql'), 'utf-8'),
    },
    {
      version: 31,
      description: 'Drop the legacy structured memory store (memories, session_summaries)',
      sql: readFileSync(join(migrationsDir, '031_drop_legacy_memory.sql'), 'utf-8'),
    },
    {
      version: 32,
      description: 'Feedback events for agent learning (E68)',
      sql: readFileSync(join(migrationsDir, '032_feedback_events.sql'), 'utf-8'),
    },
    {
      version: 33,
      description: 'Self-edit proposals (E68)',
      sql: readFileSync(join(migrationsDir, '033_self_edit_proposals.sql'), 'utf-8'),
    },
    {
      version: 34,
      description: 'Feedback kind lapsed-proposal (E68)',
      sql: readFileSync(join(migrationsDir, '034_feedback_lapsed_proposal.sql'), 'utf-8'),
    },
    {
      version: 35,
      description: 'memory_recent_seen.content for recent.md delta injection',
      sql: readFileSync(join(migrationsDir, '035_memory_recent_seen_content.sql'), 'utf-8'),
    },
    {
      version: 36,
      description: 'pending_context_watermarks for E69 pending-context injection',
      sql: readFileSync(join(migrationsDir, '036_pending_context_watermarks.sql'), 'utf-8'),
    },
    {
      version: 37,
      description: 'sessions.end_reason and app_events.rotation for E69 Main rotation dividers',
      sql: readFileSync(join(migrationsDir, '037_session_end_reason.sql'), 'utf-8'),
    },
    {
      version: 38,
      description: 'Choice prompts (E74)',
      sql: readFileSync(join(migrationsDir, '038_choice_prompts.sql'), 'utf-8'),
    },
    {
      version: 39,
      description: 'choice_prompts.commands: per-choice slash-command payloads (E54 on E74)',
      sql: readFileSync(join(migrationsDir, '039_choice_prompt_commands.sql'), 'utf-8'),
    },
    {
      version: 40,
      description: 'outbound_messages registry for edit/pin by bus message id (E81)',
      sql: readFileSync(join(migrationsDir, '040_outbound_messages.sql'), 'utf-8'),
    },
    {
      version: 41,
      description: 'choice_prompts.buttons: per-button style/copy_text/url for buttons v2 (E81)',
      sql: readFileSync(join(migrationsDir, '041_choice_prompt_buttons.sql'), 'utf-8'),
    },
    {
      version: 42,
      description: 'input_prompts for the ask_input tool (E81)',
      sql: readFileSync(join(migrationsDir, '042_input_prompts.sql'), 'utf-8'),
    },
    {
      version: 43,
      description: "app_events rebuilt with the 'choice' kind and choice_prompt_id (E86)",
      sql: readFileSync(join(migrationsDir, '043_app_choice_events.sql'), 'utf-8'),
    },
    {
      version: 44,
      description: 'Intercom pairing codes, durable per-surface events and send idempotency (E90/E91)',
      sql: readFileSync(join(migrationsDir, '044_intercom.sql'), 'utf-8'),
    },
    {
      version: 45,
      description: 'notifications table for Intercom attention items (E89)',
      sql: readFileSync(join(migrationsDir, '045_notifications.sql'), 'utf-8'),
    },
    {
      version: 46,
      description: 'Surface API v2: surfaces, devices, revisioned resources, action jobs, answer-needed (E96)',
      sql: readFileSync(join(migrationsDir, '046_surface_api.sql'), 'utf-8'),
    },
    {
      version: 47,
      description: 'voice_style_injections: once-per-session Intercom voice style guide (E102)',
      sql: readFileSync(join(migrationsDir, '047_voice_style_injections.sql'), 'utf-8'),
    },
    {
      version: 48,
      description: 'notifications: reply, replied_at, reply_via, resolution columns (E105)',
      sql: readFileSync(join(migrationsDir, '048_notification_replies.sql'), 'utf-8'),
    },
    {
      version: 49,
      description: 'BlueBubbles adapter: seen message guids and per-contact chat guids (E106)',
      sql: readFileSync(join(migrationsDir, '049_bluebubbles_state.sql'), 'utf-8'),
    },
    {
      version: 50,
      description: 'BlueBubbles group chats: topic to chat guid and owner contact (E107)',
      sql: readFileSync(join(migrationsDir, '050_bluebubbles_groups.sql'), 'utf-8'),
    },
  ];
}

/**
 * Create the migrations tracking table if it doesn't exist.
 */
function ensureMigrationsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     INTEGER PRIMARY KEY,
      applied_at  TEXT NOT NULL,
      description TEXT NOT NULL
    )
  `);
}

/**
 * Run all pending migrations against the database.
 *
 * Fully idempotent — safe to call on an already-migrated database.
 * Each migration is applied in a transaction; if it fails the transaction is
 * rolled back and the error is re-thrown.
 */
export function runMigrations(db: Database.Database): void {
  ensureMigrationsTable(db);

  const applied = new Set<number>(
    (
      db.prepare('SELECT version FROM schema_migrations').all() as Array<{
        version: number;
      }>
    ).map((r) => r.version)
  );

  const migrations = loadMigrations();

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;

    const apply = db.transaction(() => {
      db.exec(migration.sql);
      db.prepare(
        'INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)'
      ).run(migration.version, new Date().toISOString(), migration.description);
    });

    apply();
  }
}

/**
 * Rebuild FTS5 indices from their source tables.
 *
 * The FTS index uses `content=` mode (external content table) — it stores only
 * the search index, not a copy of the text. Triggers keep it in sync under
 * normal operation, but the index can drift out of sync if:
 *   - The DB file is restored from a backup that pre-dates the FTS index
 *   - A migration runs raw SQL that bypasses the triggers
 *   - SQLite is interrupted mid-write during a bulk insert
 *
 * Trigger via the `--rebuild-fts` CLI flag on startup (handled in index.ts).
 * Safe to run on a live database; FTS REBUILD takes an exclusive lock briefly.
 */
export function rebuildFts(db: Database.Database): void {
  db.exec(`INSERT INTO transcripts_fts (transcripts_fts) VALUES ('rebuild')`);
}
