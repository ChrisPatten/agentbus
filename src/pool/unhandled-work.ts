/**
 * E52 (S52.2) — "unhandled work" for a leased pool pane.
 *
 * `cc.ts` acks a message when it receives it, so `acked_at` means delivered to
 * the pane, not handled. A delivered message is unhandled until a Stop-hook
 * turn end (`last_turn_ended_at`) follows it.
 */
import type Database from 'better-sqlite3';
import type { PoolLeaseRow } from './types.js';

const stmtCache = new WeakMap<Database.Database, Database.Statement>();

export interface UnhandledWork {
  /** ISO timestamp of the oldest unhandled message, or null when nothing is waiting. */
  since: string | null;
  count: number;
}

/**
 * Messages `cc.ts` acked for this pane after the later of its last turn end and
 * its lease start. Never-acked (pending) messages are undelivered and excluded.
 * `acked_at` is ISO-8601 (`Date.toISOString()`), so string comparison is valid.
 */
export function getUnhandledWork(db: Database.Database, row: PoolLeaseRow): UnhandledWork {
  let stmt = stmtCache.get(db);
  if (!stmt) {
    stmt = db.prepare(
      `SELECT MIN(acked_at) AS since, COUNT(*) AS count FROM message_queue
       WHERE recipient = ? AND acked_at IS NOT NULL AND acked_at > ?`,
    );
    stmtCache.set(db, stmt);
  }
  const floor = [row.last_turn_ended_at ?? '', row.leased_at ?? ''].reduce((a, b) => (a > b ? a : b));
  const r = stmt.get(row.agent_id, floor) as { since: string | null; count: number } | undefined;
  return { since: r?.since ?? null, count: r?.count ?? 0 };
}

/** `getUnhandledWork().since`. */
export function getUnhandledSince(db: Database.Database, row: PoolLeaseRow): string | null {
  return getUnhandledWork(db, row).since;
}
