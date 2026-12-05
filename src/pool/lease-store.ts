/**
 * S48.3 — SQLite-backed lease store for the interactive Claude Code session
 * pool (E48).
 *
 * Owns the `pool_leases` table (migration 016) and every state transition a
 * pane's lease can go through. See src/pool/types.ts for the full contract —
 * `PaneState`, `PoolLeaseRow`, `AcquireResult`, `AcquireOptions` — and in
 * particular its module doc comment for the agent-id prefix convention and
 * the `claude_session_id` transient-cache-vs-`sessions`-durable-record split.
 *
 * All operations are synchronous (better-sqlite3 is sync by design), which is
 * what makes `acquire()`'s atomicity guarantee possible: since there is no
 * `await` anywhere in this file, two "concurrent" calls from application code
 * can never actually interleave mid-transaction — the first call's
 * `db.transaction()` fully commits before the second call's code can run.
 */
import type Database from 'better-sqlite3';
import {
  type AcquireOptions,
  type AcquireResult,
  type PoolLeaseRow,
  derivePaneAgentId,
  toBareAgentId,
  toPrefixedAgentId,
} from './types.js';

export class LeaseStore {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  /**
   * Idempotent startup seed: ensure a `free` row exists for every given
   * (paneId, agentId) pair in this pool. Existing rows (any state) are left
   * untouched — this only inserts rows that don't exist yet. Used both at
   * first startup (fixed pool sizing) and by reconciliation (S48.7, later
   * story). `agentId` is stored verbatim into the `agent_id` column — the
   * caller is responsible for passing the PREFIXED form (per types.ts's
   * convention).
   */
  seedPanes(poolId: string, panes: Array<{ paneId: string; agentId: string }>): void {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO pool_leases (pool_id, pane_id, agent_id, state)
       VALUES (?, ?, ?, 'free')`,
    );
    const seed = this.db.transaction((rows: Array<{ paneId: string; agentId: string }>) => {
      for (const { paneId, agentId } of rows) {
        insert.run(poolId, paneId, agentId);
      }
    });
    seed(panes);
  }

  /**
   * The core allocation decision + atomic claim. See the big doc comment on
   * `AcquireResult` in types.ts for the full contract. Runs as a single
   * `db.transaction()` so two calls issued back-to-back with no intervening
   * `await` can never both claim the same pane — see the module doc above.
   *
   * Resolution order (first match wins): reuse an existing `leased` row for
   * this conversation -> claim a `free` pane -> grow (if `dynamic` and under
   * `maxPanes`) -> evict the least-recently-active idle `leased` pane -> give
   * up (`exhausted`).
   */
  acquire(poolId: string, conversationId: string, opts: AcquireOptions): AcquireResult {
    const run = this.db.transaction((): AcquireResult => {
      const now = opts.now?.() ?? new Date();
      const nowIso = now.toISOString();

      // 1. Reuse: an existing live lease for this exact conversation. Also
      // matches a row already 'launching' for this same conversation_id
      // (E53 S53.5) — a second concurrent acquire() call for a conversation
      // whose pane is mid-launch (a brand-new conversation's first message,
      // or a model-mismatch relaunch already in flight — see
      // PoolManager.resolveRoute()'s reuse branch and LeaseStore.beginRelaunch())
      // must not claim a SECOND pane for the same conversation while the
      // first is still being set up.
      const reuseRow = this.db
        .prepare(
          `SELECT * FROM pool_leases WHERE pool_id = ? AND conversation_id = ? AND state IN ('leased', 'launching')`,
        )
        .get(poolId, conversationId) as PoolLeaseRow | undefined;
      if (reuseRow) {
        this.db
          .prepare(`UPDATE pool_leases SET last_activity_at = ? WHERE pool_id = ? AND pane_id = ?`)
          .run(nowIso, poolId, reuseRow.pane_id);
        return { kind: 'reuse', lease: { ...reuseRow, last_activity_at: nowIso } };
      }

      // 2. Bound: claim a free pane. Tie-break deterministically (lowest
      // pane_id) so tests are stable.
      const freeRow = this.db
        .prepare(`SELECT * FROM pool_leases WHERE pool_id = ? AND state = 'free' ORDER BY pane_id ASC LIMIT 1`)
        .get(poolId) as PoolLeaseRow | undefined;
      if (freeRow) {
        this.db
          .prepare(
            `UPDATE pool_leases
             SET state = 'launching', conversation_id = ?, claude_session_id = NULL, model = NULL,
                 leased_at = ?, last_activity_at = ?, last_turn_ended_at = NULL
             WHERE pool_id = ? AND pane_id = ? AND state = 'free'`,
          )
          .run(conversationId, nowIso, nowIso, poolId, freeRow.pane_id);
        const bound: PoolLeaseRow = {
          ...freeRow,
          state: 'launching',
          conversation_id: conversationId,
          claude_session_id: null,
          model: null,
          leased_at: nowIso,
          last_activity_at: nowIso,
          last_turn_ended_at: null,
        };
        return { kind: 'bound', lease: bound };
      }

      // 3. Grow: insert a brand-new pane row, only for `dynamic` pools under
      // their `maxPanes` ceiling. `acquire()` doesn't know tmux naming
      // conventions (that's a later story) — it only synthesizes the DB-side
      // pane_id/agent_id, from the rows read in THIS transaction, so repeated
      // growth is race-safe. Rows can be deleted out of order (`beginPrune()`
      // when `max_panes` is lowered), so neither is derived from a row count:
      // the grow number is the highest existing `grow-N` suffix + 1, and the
      // pane index behind the agent id is past every index already in use
      // (and past the seeded `panes` range), so neither can collide with a
      // surviving row.
      if (opts.growth === 'dynamic') {
        const rows = this.db
          .prepare(`SELECT pane_id, agent_id FROM pool_leases WHERE pool_id = ?`)
          .all(poolId) as Array<{ pane_id: string; agent_id: string }>;
        if (rows.length < opts.maxPanes) {
          const newPaneId = `${poolId}:grow-${maxGrowNumber(poolId, rows.map((r) => r.pane_id)) + 1}`;
          const usedAgentIds = new Set(rows.map((r) => r.agent_id));
          let paneIndex = Math.max(opts.panes, maxPaneIndex(opts.poolAgentId, rows.map((r) => r.agent_id))) + 1;
          let newAgentId = toPrefixedAgentId(derivePaneAgentId(opts.poolAgentId, paneIndex));
          // Belt and braces: an agent id stored in a form maxPaneIndex() didn't parse.
          while (usedAgentIds.has(newAgentId)) {
            paneIndex++;
            newAgentId = toPrefixedAgentId(derivePaneAgentId(opts.poolAgentId, paneIndex));
          }

          this.db
            .prepare(
              `INSERT INTO pool_leases
                 (pool_id, pane_id, agent_id, conversation_id, claude_session_id, model, state, leased_at, last_activity_at)
               VALUES (?, ?, ?, ?, NULL, NULL, 'launching', ?, ?)`,
            )
            .run(poolId, newPaneId, newAgentId, conversationId, nowIso, nowIso);

          const grown: PoolLeaseRow = {
            pool_id: poolId,
            pane_id: newPaneId,
            agent_id: newAgentId,
            conversation_id: conversationId,
            claude_session_id: null,
            model: null,
            state: 'launching',
            leased_at: nowIso,
            last_activity_at: nowIso,
            last_turn_ended_at: null,
          };
          return { kind: 'grow', lease: grown };
        }
      }

      // 4. Evict: the least-recently-active `leased` pane that's been idle
      // past `idleEvictMs`, if any. Capture what it held BEFORE the claim
      // overwrites it.
      const cutoffIso = new Date(now.getTime() - opts.idleEvictMs).toISOString();
      const protectedIds = opts.protectedConversationIds;
      const evictRow = this.db
        .prepare(
          `SELECT * FROM pool_leases
           WHERE pool_id = ? AND state = 'leased'
             AND last_activity_at IS NOT NULL AND last_activity_at < ?
           ORDER BY last_activity_at ASC, pane_id ASC`,
        )
        .all(poolId, cutoffIso)
        .find((r) => !protectedIds?.has((r as PoolLeaseRow).conversation_id ?? '')) as PoolLeaseRow | undefined;
      if (evictRow) {
        // Invariant: a 'leased' row always has a non-null conversation_id
        // (acquire() never sets state='leased'/'launching' without one).
        const evicted = {
          conversationId: evictRow.conversation_id as string,
          claudeSessionId: evictRow.claude_session_id,
        };
        this.db
          .prepare(
            `UPDATE pool_leases
             SET state = 'launching', conversation_id = ?, claude_session_id = NULL, model = NULL,
                 leased_at = ?, last_activity_at = ?, last_turn_ended_at = NULL
             WHERE pool_id = ? AND pane_id = ? AND state = 'leased'`,
          )
          .run(conversationId, nowIso, nowIso, poolId, evictRow.pane_id);
        const claimed: PoolLeaseRow = {
          ...evictRow,
          state: 'launching',
          conversation_id: conversationId,
          claude_session_id: null,
          model: null,
          leased_at: nowIso,
          last_activity_at: nowIso,
          last_turn_ended_at: null,
        };
        return { kind: 'evict', lease: claimed, evicted };
      }

      // 5. Nothing available.
      return { kind: 'exhausted' };
    });

    return run();
  }

  /**
   * Shrink step 1 (dynamic pools whose `max_panes` was lowered): pick the
   * `free` rows to remove so the pool has at most `maxRows` rows, and mark
   * them 'draining' in one transaction so `acquire()` can no longer claim
   * them while the caller kills their windows. Returns the rows marked.
   *
   * Only `free` rows are taken; `leased`/`launching`/`draining`/`dead` rows
   * are never touched, so if those alone exceed the cap the pool stays over
   * it until they free up and a later call prunes them. Rows in `keepPaneIds`
   * (the seeded `1..panes` slots, which `seedPanes()` would only re-insert)
   * are never taken. Order: `grow-N` rows, highest N first, then any other
   * row (a seeded slot above a lowered `panes`), highest index first.
   *
   * The marked rows keep counting toward the pool's size and grow numbering
   * until `deletePruned()` removes them, so a pane id being pruned can't be
   * handed out again by growth in the meantime.
   */
  beginPrune(poolId: string, maxRows: number, keepPaneIds: ReadonlySet<string> = new Set()): PoolLeaseRow[] {
    const run = this.db.transaction((): PoolLeaseRow[] => {
      const rows = this.list(poolId);
      const excess = rows.length - Math.max(0, maxRows);
      if (excess <= 0) return [];
      const candidates = rows
        .filter((r) => r.state === 'free' && !keepPaneIds.has(r.pane_id))
        .sort((a, b) => {
          const ga = growNumber(poolId, a.pane_id);
          const gb = growNumber(poolId, b.pane_id);
          if (ga !== null || gb !== null) return (gb ?? -1) - (ga ?? -1);
          return trailingNumber(b.pane_id) - trailingNumber(a.pane_id) || b.pane_id.localeCompare(a.pane_id);
        })
        .slice(0, excess);
      const mark = this.db.prepare(
        `UPDATE pool_leases SET state = 'draining' WHERE pool_id = ? AND pane_id = ? AND state = 'free'`,
      );
      const marked: PoolLeaseRow[] = [];
      for (const row of candidates) {
        if (mark.run(poolId, row.pane_id).changes > 0) marked.push({ ...row, state: 'draining' });
      }
      return marked;
    });
    return run();
  }

  /**
   * Shrink step 2: delete rows `beginPrune()` marked, once their windows are
   * gone. Only a row still 'draining' with no conversation is deleted — one
   * something else has since released or claimed is left alone. Returns the
   * pane ids actually deleted.
   */
  deletePruned(poolId: string, paneIds: readonly string[]): string[] {
    const del = this.db.prepare(
      `DELETE FROM pool_leases WHERE pool_id = ? AND pane_id = ? AND state = 'draining' AND conversation_id IS NULL`,
    );
    const run = this.db.transaction((ids: readonly string[]) => ids.filter((id) => del.run(poolId, id).changes > 0));
    return run(paneIds);
  }

  /**
   * state 'launching' -> 'leased'. No-op (does not throw) if the row is
   * already 'leased' or doesn't exist in that state.
   */
  confirmReady(poolId: string, paneId: string): void {
    const result = this.db
      .prepare(`UPDATE pool_leases SET state = 'leased' WHERE pool_id = ? AND pane_id = ? AND state = 'launching'`)
      .run(poolId, paneId);
    if (result.changes === 0) {
      console.error(
        `[LeaseStore] confirmReady: pane "${paneId}" in pool "${poolId}" was not in 'launching' state (no-op)`,
      );
    }
  }

  /**
   * Any state -> 'dead'. Does not clear conversation_id (a dead pane's
   * conversation still needs its claude_session_id recoverable from the
   * `sessions` table by a later story — don't destroy data here).
   */
  markDead(poolId: string, paneId: string): void {
    this.db.prepare(`UPDATE pool_leases SET state = 'dead' WHERE pool_id = ? AND pane_id = ?`).run(poolId, paneId);
  }

  /**
   * 'leased'/'draining'/'dead' -> 'free'. Clears conversation_id AND
   * claude_session_id (the durable copy lives in `sessions`, owned by a
   * later story, not this one). Also clears leased_at.
   */
  release(poolId: string, paneId: string): void {
    this.db
      .prepare(
        `UPDATE pool_leases
         SET state = 'free', conversation_id = NULL, claude_session_id = NULL, model = NULL, leased_at = NULL,
             last_turn_ended_at = NULL
         WHERE pool_id = ? AND pane_id = ?`,
      )
      .run(poolId, paneId);
  }

  /**
   * 'leased' -> 'draining' (used when an in-flight turn must finish before
   * the pane can be reused — later story wires this up).
   */
  markDraining(poolId: string, paneId: string): void {
    this.db.prepare(`UPDATE pool_leases SET state = 'draining' WHERE pool_id = ? AND pane_id = ?`).run(poolId, paneId);
  }

  /**
   * E66 — 'leased' -> 'draining' with the conversation detached,
   * only while still held by `conversationId`. `acquire()` never selects a
   * draining row, so the conversation's next message gets another pane while
   * this one is cleared; `release()` frees it afterwards. Returns whether the
   * row was detached.
   */
  detach(poolId: string, paneId: string, conversationId: string): boolean {
    return this.db
      .prepare(
        `UPDATE pool_leases SET state = 'draining', conversation_id = NULL, claude_session_id = NULL, last_turn_ended_at = NULL
         WHERE pool_id = ? AND pane_id = ? AND conversation_id = ? AND state = 'leased'`,
      )
      .run(poolId, paneId, conversationId).changes > 0;
  }

  /** Bump last_activity_at to now (or `now` param if given, for tests). */
  touch(poolId: string, paneId: string, now?: Date): void {
    const nowIso = (now ?? new Date()).toISOString();
    this.db
      .prepare(`UPDATE pool_leases SET last_activity_at = ? WHERE pool_id = ? AND pane_id = ?`)
      .run(nowIso, poolId, paneId);
  }

  /**
   * Record that the pane's Claude turn finished (Stop hook). Sets
   * last_turn_ended_at and last_activity_at. No-op when the pane doesn't exist.
   */
  markTurnEnded(poolId: string, paneId: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare(`UPDATE pool_leases SET last_turn_ended_at = ?, last_activity_at = ? WHERE pool_id = ? AND pane_id = ?`)
      .run(nowIso, nowIso, poolId, paneId);
  }

  setClaudeSessionId(poolId: string, paneId: string, claudeSessionId: string): void {
    this.db
      .prepare(`UPDATE pool_leases SET claude_session_id = ? WHERE pool_id = ? AND pane_id = ?`)
      .run(claudeSessionId, poolId, paneId);
  }

  /**
   * E53 S53.4/S53.5 — record the model the pane's current Claude session was
   * (re)launched with. `null` clears it (CLI default / no --model). Called by
   * `PoolManager.resolveRoute()` alongside `confirmReady()`, on both a fresh
   * bound/grow/evict launch and an in-place model-mismatch relaunch.
   */
  setModel(poolId: string, paneId: string, model: string | null): void {
    this.db.prepare(`UPDATE pool_leases SET model = ? WHERE pool_id = ? AND pane_id = ?`).run(model, poolId, paneId);
  }

  /**
   * E53 S53.5 — the concurrency guard for an in-place model-switch relaunch
   * on `reuse`. Atomically transitions a row from `leased` to `launching`
   * ONLY if it is still `leased` for exactly this `conversationId` at the
   * moment of the call, returning whether the transition happened.
   *
   * This reuses the same 'launching' state `acquire()`'s `bound`/`grow`/
   * `evict` claims already use, and — combined with `acquire()`'s `reuse`
   * query above now also matching a `launching` row for the same
   * conversation — is what prevents two concurrent `resolveRoute()` calls
   * for the same conversation from both relaunching the pane, or from a
   * second call routing to (or claiming) a different pane while the first
   * call's relaunch is in flight: the loser's `beginRelaunch()` call returns
   * `false` (the row is no longer `leased` by the time it runs) and it
   * simply returns the pane's existing agent id unchanged, leaving the
   * winner's relaunch to finish and `confirmReady()` the row back to
   * `leased` on its own.
   */
  beginRelaunch(poolId: string, paneId: string, conversationId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE pool_leases SET state = 'launching'
         WHERE pool_id = ? AND pane_id = ? AND conversation_id = ? AND state = 'leased'`,
      )
      .run(poolId, paneId, conversationId);
    return result.changes > 0;
  }

  findByConversation(poolId: string, conversationId: string): PoolLeaseRow | null {
    const row = this.db
      .prepare(`SELECT * FROM pool_leases WHERE pool_id = ? AND conversation_id = ?`)
      .get(poolId, conversationId) as PoolLeaseRow | undefined;
    return row ?? null;
  }

  /**
   * `agentId` is the PREFIXED form (e.g. "agent:peggy-pool-2") per types.ts's
   * convention — matches the `agent_id` column directly, no transformation.
   */
  findByAgent(poolId: string, agentId: string): PoolLeaseRow | null {
    const row = this.db
      .prepare(`SELECT * FROM pool_leases WHERE pool_id = ? AND agent_id = ?`)
      .get(poolId, agentId) as PoolLeaseRow | undefined;
    return row ?? null;
  }

  /**
   * Same as `findByAgent`, but without a `pool_id` filter — for callers (e.g.
   * the outbound stale-sender guard in src/http/api.ts, E48 S48.6) that only
   * have an `agentId` (from `envelope.sender`) and no way to know which
   * pool's id to scope the lookup to. `agentId` is the PREFIXED form, same
   * convention as `findByAgent`. Agent ids are expected-unique across pools
   * by construction (each pool derives its panes' ids from its own distinct
   * `agent_id` prefix — see derivePaneAgentId in types.ts), but this query
   * does not assume that: if somehow more than one row matches, it returns
   * the first.
   */
  findByAgentAnyPool(agentId: string): PoolLeaseRow | null {
    const row = this.db
      .prepare(`SELECT * FROM pool_leases WHERE agent_id = ? LIMIT 1`)
      .get(agentId) as PoolLeaseRow | undefined;
    return row ?? null;
  }

  /**
   * E53 (follow-up fix) — look up a row by its exact `pane_id`, for
   * `PoolManager.awaitInFlightThenResolve()`'s re-read after waiting out an
   * in-flight launch/relaunch. `pane_id` is already scoped to one pool by
   * construction (it's derived from `pool_id`/`tmux_session`), but the
   * `pool_id` filter is still applied for defense in depth and consistency
   * with every other lookup in this class.
   */
  findByPane(poolId: string, paneId: string): PoolLeaseRow | null {
    const row = this.db
      .prepare(`SELECT * FROM pool_leases WHERE pool_id = ? AND pane_id = ?`)
      .get(poolId, paneId) as PoolLeaseRow | undefined;
    return row ?? null;
  }

  list(poolId: string): PoolLeaseRow[] {
    return this.db
      .prepare(`SELECT * FROM pool_leases WHERE pool_id = ? ORDER BY pane_id ASC`)
      .all(poolId) as PoolLeaseRow[];
  }

  /**
   * Rows in this pool with state='leased' and last_activity_at older than
   * `cutoffIso`. Used by a later story's hard-idle sweep.
   */
  findIdleOlderThan(poolId: string, cutoffIso: string): PoolLeaseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM pool_leases
         WHERE pool_id = ? AND state = 'leased'
           AND last_activity_at IS NOT NULL AND last_activity_at < ?
         ORDER BY last_activity_at ASC`,
      )
      .all(poolId, cutoffIso) as PoolLeaseRow[];
  }
}

// ── Pane numbering helpers ───────────────────────────────────────────────────

/** "peggy:grow-7" (pool "peggy") -> 7; null for any other pane id. */
function growNumber(poolId: string, paneId: string): number | null {
  const prefix = `${poolId}:grow-`;
  if (!paneId.startsWith(prefix)) return null;
  const rest = paneId.slice(prefix.length);
  return /^\d+$/.test(rest) ? Number(rest) : null;
}

/** Highest `grow-N` number among `paneIds`, 0 when there is none. */
function maxGrowNumber(poolId: string, paneIds: readonly string[]): number {
  return paneIds.reduce((max, id) => Math.max(max, growNumber(poolId, id) ?? 0), 0);
}

/** Highest pane index N among agent ids of the form `derivePaneAgentId(poolAgentId, N)`, 0 when there is none. */
function maxPaneIndex(poolAgentId: string, agentIds: readonly string[]): number {
  const prefix = derivePaneAgentId(poolAgentId, 0).replace(/0$/, '');
  return agentIds.reduce((max, id) => {
    const bare = toBareAgentId(id);
    if (!bare.startsWith(prefix)) return max;
    const rest = bare.slice(prefix.length);
    return /^\d+$/.test(rest) ? Math.max(max, Number(rest)) : max;
  }, 0);
}

/** Trailing integer of a pane id ("peggy-pool:4" -> 4), -1 when there is none. */
function trailingNumber(paneId: string): number {
  const m = /(\d+)$/.exec(paneId);
  return m ? Number(m[1]) : -1;
}
