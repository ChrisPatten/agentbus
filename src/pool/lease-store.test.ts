import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/schema.js';
import { LeaseStore } from './lease-store.js';
import type { AcquireOptions, AcquireResult } from './types.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function baseOpts(overrides: Partial<AcquireOptions> = {}): AcquireOptions {
  return {
    poolAgentId: 'peggy',
    panes: 1,
    maxPanes: 1,
    growth: 'fixed',
    idleEvictMs: 15 * 60 * 1000,
    ...overrides,
  };
}

/** Narrows an AcquireResult to a specific `kind`, failing the test with a clear message if it doesn't match. */
function assertKind<K extends AcquireResult['kind']>(
  result: AcquireResult,
  kind: K,
): Extract<AcquireResult, { kind: K }> {
  expect(result.kind).toBe(kind);
  if (result.kind !== kind) {
    throw new Error(`expected acquire() kind "${kind}", got "${result.kind}"`);
  }
  return result as Extract<AcquireResult, { kind: K }>;
}

describe('LeaseStore', () => {
  describe('seedPanes', () => {
    it('is idempotent: repeat calls with the same pane list never duplicate or reset existing rows', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      const panes = [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ];

      store.seedPanes('peggy-pool', panes);
      expect(store.list('peggy-pool')).toHaveLength(2);

      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ maxPanes: 2 })), 'bound');

      store.seedPanes('peggy-pool', panes);

      const rows = store.list('peggy-pool');
      expect(rows).toHaveLength(2);
      const mutated = rows.find((r) => r.pane_id === bound.lease.pane_id);
      expect(mutated?.state).toBe('launching');
      expect(mutated?.conversation_id).toBe('conv-1');
    });
  });

  describe('acquire', () => {
    it('reuse: finds an existing leased row for the conversation and touches it instead of re-claiming', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ now: () => t0 })), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);

      const t1 = new Date('2026-01-01T00:05:00.000Z');
      const reused = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ now: () => t1 })), 'reuse');

      expect(reused.lease.pane_id).toBe(bound.lease.pane_id);
      expect(reused.lease.last_activity_at).toBe(t1.toISOString());
      expect(reused.lease.last_activity_at).not.toBe(bound.lease.last_activity_at);

      // Still exactly one row, still leased — not re-claimed.
      const rows = store.list('peggy-pool');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe('leased');
      expect(rows[0]?.last_activity_at).toBe(t1.toISOString());
    });

    it('reuse: also matches a row already "launching" for this conversation (E53 S53.5 concurrency guard) — never claims a second pane', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);
      // Simulate an in-flight relaunch (or an in-flight initial launch):
      // the row is 'launching' again, still for conv-1.
      expect(store.beginRelaunch('peggy-pool', bound.lease.pane_id, 'conv-1')).toBe(true);

      const second = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'reuse');

      expect(second.lease.pane_id).toBe(bound.lease.pane_id);
      // The pool's second pane must still be free — conv-1 was never bound
      // to it while its actual pane was 'launching'.
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-2')?.state).toBe('free');
    });

    it('bound: claims a free pane, transitioning it to launching with the right fields', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ]);

      const now = new Date('2026-01-01T00:00:00.000Z');
      const result = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ maxPanes: 2, now: () => now })), 'bound');

      // Deterministic tie-break: lowest pane_id.
      expect(result.lease.pane_id).toBe('peggy-pool:1');
      expect(result.lease.state).toBe('launching');
      expect(result.lease.conversation_id).toBe('conv-1');
      expect(result.lease.claude_session_id).toBeNull();
      expect(result.lease.leased_at).toBe(now.toISOString());
      expect(result.lease.last_activity_at).toBe(now.toISOString());

      const row = store.findByAgent('peggy-pool', 'agent:peggy-pool-1');
      expect(row?.state).toBe('launching');
      expect(row?.conversation_id).toBe('conv-1');
    });

    it('grow: inserts a new pane when dynamic and under maxPanes, synthesizing pane_id/agent_id', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      // Claim the only free pane first so the second call must grow.
      assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ growth: 'dynamic', maxPanes: 3 })), 'bound');

      const before = store.list('peggy-pool');
      expect(before).toHaveLength(1);

      const result = assertKind(store.acquire('peggy-pool', 'conv-2', baseOpts({ growth: 'dynamic', maxPanes: 3 })), 'grow');

      expect(result.lease.pane_id).toBe('peggy-pool:grow-1');
      // paneIndex = highest index in use (1) + 1 = 2 -> derivePaneAgentId('peggy', 2)
      expect(result.lease.agent_id).toBe('agent:peggy-pool-2');
      expect(result.lease.state).toBe('launching');
      expect(result.lease.conversation_id).toBe('conv-2');
      expect(result.lease.claude_session_id).toBeNull();

      const after = store.list('peggy-pool');
      expect(after).toHaveLength(before.length + 1);
    });

    it('grow is refused under growth: fixed even when maxPanes would allow it, falling through to evict-or-exhausted', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      const now = new Date('2026-01-01T00:00:00.000Z');
      assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ growth: 'fixed', now: () => now })), 'bound');

      const before = store.list('peggy-pool');
      const result = store.acquire(
        'peggy-pool',
        'conv-2',
        baseOpts({ growth: 'fixed', maxPanes: 10, now: () => now }),
      );

      expect(result.kind).toBe('exhausted');
      expect(store.list('peggy-pool')).toEqual(before);
    });

    it('evict: claims the least-recently-active idle leased pane and reports what was displaced', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ]);

      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const b1 = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ maxPanes: 2, now: () => t0 })), 'bound');
      store.confirmReady('peggy-pool', b1.lease.pane_id);
      store.setClaudeSessionId('peggy-pool', b1.lease.pane_id, 'sess-1');

      const t1 = new Date('2026-01-01T00:01:00.000Z');
      const b2 = assertKind(store.acquire('peggy-pool', 'conv-2', baseOpts({ maxPanes: 2, now: () => t1 })), 'bound');
      store.confirmReady('peggy-pool', b2.lease.pane_id);
      store.setClaudeSessionId('peggy-pool', b2.lease.pane_id, 'sess-2');

      // 1 hour later: pane 1 (idle since t0) and pane 2 (idle since t1) are
      // BOTH past a 30-minute idle threshold; pane 1 is the least recently
      // active of the two and must be the one evicted.
      const tNow = new Date('2026-01-01T01:00:00.000Z');
      const idleEvictMs = 30 * 60 * 1000;

      const result = assertKind(
        store.acquire('peggy-pool', 'conv-3', baseOpts({ maxPanes: 2, now: () => tNow, idleEvictMs })),
        'evict',
      );

      expect(result.lease.pane_id).toBe(b1.lease.pane_id);
      expect(result.evicted.conversationId).toBe('conv-1');
      expect(result.evicted.claudeSessionId).toBe('sess-1');
      expect(result.lease.conversation_id).toBe('conv-3');
      expect(result.lease.claude_session_id).toBeNull();
      expect(result.lease.state).toBe('launching');

      // Pane 2 must be untouched.
      const pane2 = store.findByAgent('peggy-pool', 'agent:peggy-pool-2');
      expect(pane2?.state).toBe('leased');
      expect(pane2?.conversation_id).toBe('conv-2');
      expect(pane2?.claude_session_id).toBe('sess-2');
    });

    it('exhausted: all panes leased and none idle past threshold mutates nothing', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      const now = new Date('2026-01-01T00:00:00.000Z');
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ now: () => now })), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);

      const before = store.list('peggy-pool');

      const result = store.acquire(
        'peggy-pool',
        'conv-2',
        baseOpts({ growth: 'fixed', now: () => now, idleEvictMs: 999_999_999 }),
      );

      expect(result.kind).toBe('exhausted');
      expect(store.list('peggy-pool')).toEqual(before);
    });

    it('race safety: two synchronous acquire calls for different conversations never double-claim the one free pane', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      const opts = baseOpts({ growth: 'fixed' });
      const first = store.acquire('peggy-pool', 'conv-1', opts);
      const second = store.acquire('peggy-pool', 'conv-2', opts);

      expect(first.kind).toBe('bound');
      expect(second.kind).toBe('exhausted');
      expect(store.list('peggy-pool')).toHaveLength(1);
    });
  });

  describe('state transition helpers', () => {
    it('confirmReady transitions launching -> leased and no-ops (with a logged error) otherwise', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');

      store.confirmReady('peggy-pool', bound.lease.pane_id);
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.state).toBe('leased');

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // Already leased: no-op, but logs.
      store.confirmReady('peggy-pool', bound.lease.pane_id);
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.state).toBe('leased');
      expect(errSpy).toHaveBeenCalledTimes(1);

      // Doesn't exist: no-op, doesn't throw, logs.
      expect(() => store.confirmReady('peggy-pool', 'does-not-exist')).not.toThrow();
      expect(errSpy).toHaveBeenCalledTimes(2);

      errSpy.mockRestore();
    });

    it('markDead sets state to dead without clearing conversation_id', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');

      store.markDead('peggy-pool', bound.lease.pane_id);

      const row = store.findByAgent('peggy-pool', 'agent:peggy-pool-1');
      expect(row?.state).toBe('dead');
      expect(row?.conversation_id).toBe('conv-1');
    });

    it('release transitions to free and clears conversation_id, claude_session_id, and leased_at', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);
      store.setClaudeSessionId('peggy-pool', bound.lease.pane_id, 'sess-1');

      store.release('peggy-pool', bound.lease.pane_id);

      const row = store.findByAgent('peggy-pool', 'agent:peggy-pool-1');
      expect(row?.state).toBe('free');
      expect(row?.conversation_id).toBeNull();
      expect(row?.claude_session_id).toBeNull();
      expect(row?.leased_at).toBeNull();
    });

    it('markDraining transitions leased -> draining', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);

      store.markDraining('peggy-pool', bound.lease.pane_id);
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.state).toBe('draining');
    });

    it('setModel writes the model column, and null clears it (E53)', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);

      store.setModel('peggy-pool', bound.lease.pane_id, 'claude-sonnet-5');
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.model).toBe('claude-sonnet-5');

      store.setModel('peggy-pool', bound.lease.pane_id, null);
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.model).toBeNull();
    });

    it('release also clears model (E53)', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);
      store.setModel('peggy-pool', bound.lease.pane_id, 'claude-sonnet-5');

      store.release('peggy-pool', bound.lease.pane_id);

      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.model).toBeNull();
    });

    it('a fresh bound/evict claim resets a pane\'s stale model to NULL (E53)', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);
      store.setModel('peggy-pool', bound.lease.pane_id, 'claude-old-model');

      // Force evict-eligible, then claim the pane for a different conversation.
      store.touch('peggy-pool', bound.lease.pane_id, new Date('2000-01-01T00:00:00.000Z'));
      const evicted = assertKind(
        store.acquire('peggy-pool', 'conv-2', baseOpts({ idleEvictMs: 1000, now: () => new Date() })),
        'evict',
      );

      expect(evicted.lease.model).toBeNull();
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.model).toBeNull();
    });

    it('beginRelaunch atomically claims leased -> launching only for the exact conversation, and fails otherwise (E53 S53.5)', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      store.confirmReady('peggy-pool', bound.lease.pane_id);

      // Wrong conversation: fails, row untouched.
      expect(store.beginRelaunch('peggy-pool', bound.lease.pane_id, 'conv-other')).toBe(false);
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.state).toBe('leased');

      // Right conversation, currently leased: succeeds.
      expect(store.beginRelaunch('peggy-pool', bound.lease.pane_id, 'conv-1')).toBe(true);
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.state).toBe('launching');

      // Already launching (a second concurrent call): fails — the row is no
      // longer 'leased'.
      expect(store.beginRelaunch('peggy-pool', bound.lease.pane_id, 'conv-1')).toBe(false);
    });
  });

  describe('lookups', () => {
    it('findByAgent matches only the exact prefixed agent_id', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-1')?.pane_id).toBe('peggy-pool:1');
      expect(store.findByAgent('peggy-pool', 'peggy-pool-1')).toBeNull(); // bare form must not match
      expect(store.findByAgent('peggy-pool', 'agent:peggy-pool-2')).toBeNull();
    });

    it('findByAgentAnyPool finds a row for its agent_id with no pool_id filter', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      expect(store.findByAgentAnyPool('agent:peggy-pool-1')?.pane_id).toBe('peggy-pool:1');
    });

    it('findByAgentAnyPool returns null when no row matches', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      expect(store.findByAgentAnyPool('agent:no-such-agent')).toBeNull();
    });

    it("findByAgentAnyPool does not collide two different pools' distinct agent ids", () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      store.seedPanes('jarvis-pool', [{ paneId: 'jarvis-pool:1', agentId: 'agent:jarvis-pool-1' }]);

      expect(store.findByAgentAnyPool('agent:peggy-pool-1')?.pane_id).toBe('peggy-pool:1');
      expect(store.findByAgentAnyPool('agent:jarvis-pool-1')?.pane_id).toBe('jarvis-pool:1');
    });

    it('findByConversation finds the current row for a conversation, or null', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);

      expect(store.findByConversation('peggy-pool', 'conv-1')).toBeNull();

      const bound = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts()), 'bound');
      expect(store.findByConversation('peggy-pool', 'conv-1')?.pane_id).toBe(bound.lease.pane_id);
    });

    it('list returns every row for the pool', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ]);

      expect(store.list('peggy-pool').map((r) => r.pane_id).sort()).toEqual(['peggy-pool:1', 'peggy-pool:2']);
    });

    it('findIdleOlderThan returns only leased rows idle past the cutoff', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ]);

      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const b1 = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ maxPanes: 2, now: () => t0 })), 'bound');
      store.confirmReady('peggy-pool', b1.lease.pane_id);

      const t1 = new Date('2026-01-01T00:30:00.000Z');
      const b2 = assertKind(store.acquire('peggy-pool', 'conv-2', baseOpts({ maxPanes: 2, now: () => t1 })), 'bound');
      store.confirmReady('peggy-pool', b2.lease.pane_id);

      const cutoff = new Date('2026-01-01T00:15:00.000Z').toISOString();
      const idle = store.findIdleOlderThan('peggy-pool', cutoff);

      expect(idle).toHaveLength(1);
      expect(idle[0]?.pane_id).toBe(b1.lease.pane_id);
    });
  });

  describe('pool isolation', () => {
    it('never lets two different pool_id values see or affect each other rows', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('pool-a', [{ paneId: 'pool-a:1', agentId: 'agent:peggy-pool-1' }]);
      store.seedPanes('pool-b', [{ paneId: 'pool-b:1', agentId: 'agent:peggy-pool-1' }]);

      assertKind(store.acquire('pool-a', 'conv-1', baseOpts()), 'bound');

      expect(store.list('pool-a')).toHaveLength(1);
      expect(store.list('pool-b')).toHaveLength(1);
      expect(store.list('pool-b')[0]?.state).toBe('free');
      expect(store.findByConversation('pool-b', 'conv-1')).toBeNull();
      expect(store.findByAgent('pool-b', 'agent:peggy-pool-1')?.state).toBe('free');
    });
  });

  describe('last_turn_ended_at', () => {
    const T1 = '2026-01-01T00:00:00.000Z';
    const T2 = '2026-01-01T00:05:00.000Z';

    it('markTurnEnded sets last_turn_ended_at and last_activity_at', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('p', [{ paneId: 'p:1', agentId: 'agent:peggy-pool-1' }]);
      store.markTurnEnded('p', 'p:1', T1);
      const row = store.list('p')[0];
      expect(row.last_turn_ended_at).toBe(T1);
      expect(row.last_activity_at).toBe(T1);
    });

    it('markTurnEnded is a no-op for an unknown pane', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('p', [{ paneId: 'p:1', agentId: 'agent:peggy-pool-1' }]);
      store.markTurnEnded('p', 'p:nope', T1);
      expect(store.list('p')).toHaveLength(1);
      expect(store.list('p')[0].last_turn_ended_at).toBeNull();
    });

    it('is cleared when the pane is re-leased (bound) and on release', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('p', [{ paneId: 'p:1', agentId: 'agent:peggy-pool-1' }]);
      const a = assertKind(store.acquire('p', 'conv-a', baseOpts()), 'bound');
      expect(a.lease.last_turn_ended_at).toBeNull();
      store.confirmReady('p', 'p:1');
      store.markTurnEnded('p', 'p:1', T1);
      store.release('p', 'p:1');
      expect(store.list('p')[0].last_turn_ended_at).toBeNull();

      store.markTurnEnded('p', 'p:1', T1);
      assertKind(store.acquire('p', 'conv-b', baseOpts()), 'bound');
      expect(store.list('p')[0].last_turn_ended_at).toBeNull();
    });

    it('is cleared when the pane is evicted to a new conversation', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('p', [{ paneId: 'p:1', agentId: 'agent:peggy-pool-1' }]);
      const now = () => new Date(T2);
      assertKind(store.acquire('p', 'conv-a', baseOpts({ now: () => new Date(T1) })), 'bound');
      store.confirmReady('p', 'p:1');
      store.markTurnEnded('p', 'p:1', T1);
      const ev = assertKind(store.acquire('p', 'conv-b', baseOpts({ now, idleEvictMs: 1000 })), 'evict');
      expect(ev.lease.last_turn_ended_at).toBeNull();
      expect(store.list('p')[0].last_turn_ended_at).toBeNull();
    });
  });

  describe('shrinking (lowered max_panes) and growth naming after gaps', () => {
    /** The live layout this was written for: seeded 1..3 plus grow-1..grow-6 (agent ids pool-4..pool-9). */
    function seedGrown(store: LeaseStore, pool = 'peggy'): void {
      store.seedPanes(pool, [1, 2, 3].map((i) => ({ paneId: `peggy-pool:${i}`, agentId: `agent:peggy-pool-${i}` })));
      store.seedPanes(pool, [1, 2, 3, 4, 5, 6].map((n) => ({ paneId: `${pool}:grow-${n}`, agentId: `agent:peggy-pool-${n + 3}` })));
    }
    const SEEDED = new Set(['peggy-pool:1', 'peggy-pool:2', 'peggy-pool:3']);
    const opts = (o: Partial<AcquireOptions> = {}) => baseOpts({ growth: 'dynamic', panes: 3, maxPanes: 5, ...o });
    const ids = (store: LeaseStore) => store.list('peggy').map((r) => r.pane_id).sort();

    it('beginPrune marks the highest-numbered free grow rows draining, down to the cap, and deletePruned removes them', () => {
      const store = new LeaseStore(makeDb());
      seedGrown(store);
      const marked = store.beginPrune('peggy', 5, SEEDED);
      expect(marked.map((r) => r.pane_id)).toEqual(['peggy:grow-6', 'peggy:grow-5', 'peggy:grow-4', 'peggy:grow-3']);
      expect(marked.every((r) => r.state === 'draining')).toBe(true);
      expect(store.findByPane('peggy', 'peggy:grow-6')?.state).toBe('draining');
      // While marked, nothing can claim them and they still count toward the cap.
      const bound = assertKind(store.acquire('peggy', 'conv-1', opts()), 'bound');
      expect(bound.lease.pane_id).not.toMatch(/grow-[3-6]$/);

      expect(store.deletePruned('peggy', marked.map((r) => r.pane_id))).toHaveLength(4);
      expect(ids(store)).toEqual(['peggy-pool:1', 'peggy-pool:2', 'peggy-pool:3', 'peggy:grow-1', 'peggy:grow-2']);
    });

    it('never prunes leased/launching/draining/dead rows or the seeded slots; stays over the cap when only those remain', () => {
      const store = new LeaseStore(makeDb());
      seedGrown(store);
      // Occupy grow-6 (leased), grow-5 (launching), grow-4 (dead), grow-3 (draining) and a seeded slot.
      const db = (store as unknown as { db: import('better-sqlite3').Database }).db;
      db.prepare(`UPDATE pool_leases SET state='leased', conversation_id='c6' WHERE pane_id='peggy:grow-6'`).run();
      db.prepare(`UPDATE pool_leases SET state='launching', conversation_id='c5' WHERE pane_id='peggy:grow-5'`).run();
      db.prepare(`UPDATE pool_leases SET state='dead' WHERE pane_id='peggy:grow-4'`).run();
      db.prepare(`UPDATE pool_leases SET state='draining', conversation_id='c3' WHERE pane_id='peggy:grow-3'`).run();

      // 9 rows, cap 5 -> 4 excess, but only grow-2 and grow-1 are free and prunable.
      const marked = store.beginPrune('peggy', 5, SEEDED);
      expect(marked.map((r) => r.pane_id)).toEqual(['peggy:grow-2', 'peggy:grow-1']);
      store.deletePruned('peggy', marked.map((r) => r.pane_id));
      expect(store.list('peggy')).toHaveLength(7);
      expect(store.findByPane('peggy', 'peggy:grow-6')?.state).toBe('leased');
      expect(store.findByPane('peggy', 'peggy:grow-3')?.conversation_id).toBe('c3');

      // Cap below the seeded count: seeded slots are kept regardless.
      const db2 = new LeaseStore(makeDb());
      seedGrown(db2);
      db2.deletePruned('peggy', db2.beginPrune('peggy', 1, SEEDED).map((r) => r.pane_id));
      expect(ids(db2)).toEqual(['peggy-pool:1', 'peggy-pool:2', 'peggy-pool:3']);
    });

    it('beginPrune is a no-op at or under the cap', () => {
      const store = new LeaseStore(makeDb());
      seedGrown(store);
      expect(store.beginPrune('peggy', 9, SEEDED)).toEqual([]);
      expect(store.beginPrune('peggy', 12, SEEDED)).toEqual([]);
      expect(store.list('peggy').every((r) => r.state === 'free')).toBe(true);
    });

    it('prunes stale seeded slots above a lowered `panes` after grow rows, highest index first', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('peggy', [1, 2, 3, 4, 5].map((i) => ({ paneId: `peggy-pool:${i}`, agentId: `agent:peggy-pool-${i}` })));
      store.seedPanes('peggy', [{ paneId: 'peggy:grow-1', agentId: 'agent:peggy-pool-6' }]);
      const marked = store.beginPrune('peggy', 3, SEEDED);
      expect(marked.map((r) => r.pane_id)).toEqual(['peggy:grow-1', 'peggy-pool:5', 'peggy-pool:4']);
    });

    it('deletePruned leaves a row that was released or re-claimed after it was marked', () => {
      const store = new LeaseStore(makeDb());
      seedGrown(store);
      const marked = store.beginPrune('peggy', 7, SEEDED); // grow-6, grow-5
      store.release('peggy', 'peggy:grow-6'); // back to free
      expect(store.deletePruned('peggy', marked.map((r) => r.pane_id))).toEqual(['peggy:grow-5']);
      expect(store.findByPane('peggy', 'peggy:grow-6')?.state).toBe('free');
    });

    it('growth after an out-of-order gap picks a grow number and agent id no surviving row uses', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('peggy', [1, 2, 3].map((i) => ({ paneId: `peggy-pool:${i}`, agentId: `agent:peggy-pool-${i}` })));
      // grow-1 (pool-4) was pruned; grow-2 (pool-5) survived.
      store.seedPanes('peggy', [{ paneId: 'peggy:grow-2', agentId: 'agent:peggy-pool-5' }]);
      for (const c of ['c1', 'c2', 'c3', 'c4']) assertKind(store.acquire('peggy', c, opts()), 'bound');

      // Old naming would have produced grow-2 / pool-5 (count of grow rows + 1, total rows + 1): both taken.
      const grown = assertKind(store.acquire('peggy', 'c5', opts()), 'grow');
      expect(grown.lease.pane_id).toBe('peggy:grow-3');
      expect(grown.lease.agent_id).toBe('agent:peggy-pool-6');
      const agentIds = store.list('peggy').map((r) => r.agent_id);
      expect(new Set(agentIds).size).toBe(agentIds.length);
    });

    it('growth never takes an agent id inside the seeded `panes` range, even when those rows are missing', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('peggy', [{ paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' }]);
      assertKind(store.acquire('peggy', 'c1', opts({ panes: 3 })), 'bound');
      const grown = assertKind(store.acquire('peggy', 'c2', opts({ panes: 3 })), 'grow');
      expect(grown.lease.pane_id).toBe('peggy:grow-1');
      expect(grown.lease.agent_id).toBe('agent:peggy-pool-4');
    });

    it('growth counts agent ids stored in bare form too', () => {
      const store = new LeaseStore(makeDb());
      store.seedPanes('peggy', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy:legacy', agentId: 'peggy-pool-2' }, // bare form, not prefixed
      ]);
      assertKind(store.acquire('peggy', 'c1', opts({ panes: 1 })), 'bound');
      assertKind(store.acquire('peggy', 'c2', opts({ panes: 1 })), 'bound');
      const grown = assertKind(store.acquire('peggy', 'c3', opts({ panes: 1 })), 'grow');
      // maxPaneIndex() reads both forms, so pool-2 is seen as taken.
      expect(grown.lease.agent_id).toBe('agent:peggy-pool-3');
    });
  });

  describe('protectedConversationIds (E95 keep_warm)', () => {
    it('evict skips a protected idle pane and takes the next-oldest; exhausted if all protected', () => {
      const db = makeDb();
      const store = new LeaseStore(db);
      store.seedPanes('peggy-pool', [
        { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
        { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
      ]);
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const b1 = assertKind(store.acquire('peggy-pool', 'conv-1', baseOpts({ maxPanes: 2, now: () => t0 })), 'bound');
      store.confirmReady('peggy-pool', b1.lease.pane_id);
      const t1 = new Date('2026-01-01T00:01:00.000Z');
      const b2 = assertKind(store.acquire('peggy-pool', 'conv-2', baseOpts({ maxPanes: 2, now: () => t1 })), 'bound');
      store.confirmReady('peggy-pool', b2.lease.pane_id);

      const tNow = new Date('2026-01-01T01:00:00.000Z');
      const idleEvictMs = 30 * 60 * 1000;
      const ev = assertKind(
        store.acquire('peggy-pool', 'conv-3', baseOpts({
          maxPanes: 2, now: () => tNow, idleEvictMs, protectedConversationIds: new Set(['conv-1']),
        })),
        'evict',
      );
      expect(ev.evicted.conversationId).toBe('conv-2');

      const none = store.acquire('peggy-pool', 'conv-4', baseOpts({
        maxPanes: 2, now: () => tNow, idleEvictMs, protectedConversationIds: new Set(['conv-1', 'conv-3']),
      }));
      expect(none.kind).toBe('exhausted');
    });
  });
});
