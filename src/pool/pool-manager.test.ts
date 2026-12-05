import { describe, it, expect, vi, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/schema.js';
import {
  PoolManager,
  createPoolManagers,
  findPoolManagerForAgent,
  type PaneLauncher,
  type PoolResolvedModel,
} from './pool-manager.js';
import type { LaunchParams } from './pane.js';
import type { AppConfig, CcPoolAdapterConfig, CcPoolInstanceConfig } from '../config/schema.js';
import { MessageQueue } from '../core/queue.js';
import type { MessageEnvelope } from '../types/envelope.js';
import { setModelOverride, resolveModel as resolveModelFromStore } from '../adapters/model-override-loader.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** Mirrors pane.test.ts's own makeCfg — a fully-populated CcPoolInstanceConfig fixture. */
function makeCfg(overrides: Partial<CcPoolInstanceConfig> = {}): CcPoolInstanceConfig {
  return {
    name: null,
    agent_id: 'peggy',
    tmux_session: 'peggy-pool',
    panes: 2,
    growth: 'fixed',
    max_panes: 2,
    claude_bin: '/usr/local/bin/claude',
    model: undefined,
    working_dir: '/work/dir',
    launch_args: [],
    poll_interval_ms: 1000,
    system_prompt: undefined,
    lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 21_600_000, park_timeout_ms: 300_000 },
    on_evict: 'clear',
    launch_ack_delay_ms: 500,
    launch_ack_max_attempts: 3,
    launch_ack_pattern: 'experimental',
    pane_env: {},
    ...overrides,
  };
}

/** Same shape as makeCfg but without `name` — matches what getCcPoolInstances() consumes per named-record entry. */
function makeAdapterEntry(overrides: Partial<CcPoolAdapterConfig> = {}): CcPoolAdapterConfig {
  const { name: _name, ...rest } = makeCfg(overrides);
  return rest;
}

/** No explicit return-type annotation — keeps `.mock` accessible with the right tuple types (mirrors pane.test.ts's makeTmux rationale). */
function makeFakeLauncher() {
  return {
    launch: vi.fn(async (_params: LaunchParams) => {}),
    release: vi.fn(async (_paneId: string, _onEvict: 'clear' | 'kill') => {}),
  };
}

function makeManager(cfgOverrides: Partial<CcPoolInstanceConfig> = {}, db: Database.Database = makeDb()) {
  const cfg = makeCfg(cfgOverrides);
  const paneLauncher = makeFakeLauncher();
  const manager = new PoolManager({ transcriptExists: () => true, cfg, db, busBaseUrl: 'http://127.0.0.1:3000', paneLauncher });
  return { manager, paneLauncher, db, cfg };
}

/** A TmuxController-shaped fake — only paneAlive/capturePane are exercised by
 *  reconcileLiveness(), the rest exist so the object structurally satisfies
 *  PoolManagerDeps.tmux. No explicit return-type annotation, matching
 *  makeFakeLauncher()'s own rationale above (keeps `.mock` accessible). */
function makeFakeTmux() {
  return {
    ensureSession: vi.fn(async (_session: string, _cwd: string) => {}),
    listWindows: vi.fn(async (_session: string) => []),
    createWindow: vi.fn(async (_session: string, name: string, _cwd: string, _env?: Record<string, string>) =>
      `${_session}:${name}`,
    ),
    killWindow: vi.fn(async (_target: string) => {}),
    sendKeys: vi.fn(async (_target: string, _keys: string) => {}),
    sendCommand: vi.fn(async (_target: string, _line: string) => {}),
    paneAlive: vi.fn(async (_target: string) => true),
    paneCommand: vi.fn(async (_target: string) => null as string | null),
    capturePane: vi.fn(async (_target: string, _lines?: number) => ''),
  };
}

/** A fake fetch — mirrors pane.test.ts's own loosely-typed Response fake.
 *  notifySystem() never inspects the resolved value, so `{ ok: true }` is
 *  enough. Cast at the injection site with `as unknown as typeof fetch`,
 *  matching pane.test.ts's exact convention. */
function makeFakeFetch() {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({ ok: true }) as unknown as Response);
}

/** A minimal MessageEnvelope parked (or about to be parked) under some pool's
 *  parkedRecipientId(). Callers override `recipient`/`metadata` as needed. */
function parkEnvelope(conversationId: string): MessageEnvelope {
  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    channel: 'telegram',
    topic: 'general',
    sender: 'contact:bob',
    recipient: '',
    reply_to: null,
    priority: 'normal',
    payload: { type: 'text', body: 'hello' },
    metadata: { conversation_id: conversationId },
  };
}

/** Peeks at still-pending rows for a recipient via raw SQL — deliberately
 *  NOT queue.dequeue(), which would mark them 'processing' and make them
 *  unavailable to the drainParked() call a test wants to run next. */
function readPendingByRecipient(
  db: Database.Database,
  recipient: string,
): Array<{ id: string; metadata: Record<string, unknown> }> {
  const rows = db
    .prepare(`SELECT id, metadata FROM message_queue WHERE recipient = ? AND status = 'pending'`)
    .all(recipient) as Array<{ id: string; metadata: string }>;
  return rows.map((r) => ({ id: r.id, metadata: JSON.parse(r.metadata) as Record<string, unknown> }));
}

describe('PoolManager', () => {
  describe('ensureStarted', () => {
    it('seeds exactly cfg.panes free rows with correctly-derived pane/agent ids', async () => {
      const { manager } = makeManager({ panes: 3, tmux_session: 'peggy-pool', agent_id: 'peggy' });

      await manager.ensureStarted();

      const rows = manager.leaseStore.list(manager.poolId);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.state === 'free')).toBe(true);
      const byPane = new Map(rows.map((r) => [r.pane_id, r]));
      expect(byPane.get('peggy-pool:1')?.agent_id).toBe('agent:peggy-pool-1');
      expect(byPane.get('peggy-pool:2')?.agent_id).toBe('agent:peggy-pool-2');
      expect(byPane.get('peggy-pool:3')?.agent_id).toBe('agent:peggy-pool-3');
    });

    it('is idempotent: calling twice never duplicates or resets existing rows', async () => {
      const { manager } = makeManager({ panes: 2 });
      await manager.ensureStarted();

      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-x', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      expect(bound.kind).toBe('bound');

      await manager.ensureStarted();

      const rows = manager.leaseStore.list(manager.poolId);
      expect(rows).toHaveLength(2);
      const claimed = rows.find((r) => r.conversation_id === 'conv-x');
      expect(claimed?.state).toBe('launching');
    });
  });

  describe('shrinkToCap (lowered max_panes)', () => {
    function makeGrown(cfgOverrides: Partial<CcPoolInstanceConfig> = {}) {
      const db = makeDb();
      const cfg = makeCfg({ panes: 3, growth: 'dynamic', max_panes: 5, ...cfgOverrides });
      const tmux = makeFakeTmux();
      const manager = new PoolManager({
        transcriptExists: () => true, cfg, db, busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher: makeFakeLauncher(), tmux, fetchFn: makeFakeFetch() as unknown as typeof fetch,
      });
      // The live layout: seeded 1..3 plus grow-1..grow-6 left over from max_panes: 10.
      manager.leaseStore.seedPanes(manager.poolId, [1, 2, 3, 4, 5, 6].map((n) => ({
        paneId: `${manager.poolId}:grow-${n}`, agentId: `agent:peggy-pool-${n + 3}`,
      })));
      return { manager, tmux, db };
    }

    it('ensureStarted prunes free grow rows down to max_panes, highest first, and kills their windows', async () => {
      const { manager, tmux, db } = makeGrown();
      db.prepare(`UPDATE pool_leases SET state='leased', conversation_id='c2' WHERE pane_id=?`).run(`${manager.poolId}:grow-2`);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await manager.ensureStarted();

      const ids = manager.leaseStore.list(manager.poolId).map((r) => r.pane_id).sort();
      expect(ids).toEqual(['peggy-pool:1', 'peggy-pool:2', 'peggy-pool:3', `${manager.poolId}:grow-1`, `${manager.poolId}:grow-2`]);
      expect(tmux.killWindow.mock.calls.map((c) => c[0])).toEqual(
        [6, 5, 4, 3].map((n) => `${manager.poolId}:grow-${n}`),
      );
      expect(log.mock.calls.some((c) => String(c[0]).includes('pruned 4 free pane(s)') && String(c[0]).includes('grow-6'))).toBe(true);
      log.mockRestore();
    });

    it('leaves busy rows alone and prunes them on a later pass once they are free', async () => {
      const { manager, db } = makeGrown();
      for (const n of [3, 4, 5, 6]) {
        db.prepare(`UPDATE pool_leases SET state='leased', conversation_id=? WHERE pane_id=?`).run(`c${n}`, `${manager.poolId}:grow-${n}`);
      }
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.ensureStarted();
      // Only grow-1 and grow-2 were free: 9 - 2 = 7 rows, still over the cap of 5.
      expect(manager.leaseStore.list(manager.poolId)).toHaveLength(7);

      manager.leaseStore.release(manager.poolId, `${manager.poolId}:grow-6`);
      manager.leaseStore.release(manager.poolId, `${manager.poolId}:grow-3`);
      await manager.shrinkToCap();
      const ids = manager.leaseStore.list(manager.poolId).map((r) => r.pane_id);
      expect(ids).toHaveLength(5);
      expect(ids).not.toContain(`${manager.poolId}:grow-6`);
      expect(ids).not.toContain(`${manager.poolId}:grow-3`);
      vi.restoreAllMocks();
    });

    it('keeps a row (back to free) when its window kill fails, and does not run under growth: fixed', async () => {
      const { manager, tmux } = makeGrown({ max_panes: 8 });
      tmux.killWindow.mockRejectedValueOnce(new Error('tmux exploded'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.ensureStarted();
      const grow6 = manager.leaseStore.findByPane(manager.poolId, `${manager.poolId}:grow-6`);
      expect(grow6?.state).toBe('free');
      expect(manager.leaseStore.list(manager.poolId)).toHaveLength(9);
      await manager.shrinkToCap(); // retried on the next pass
      expect(manager.leaseStore.list(manager.poolId)).toHaveLength(8);

      const fixed = makeGrown({ growth: 'fixed', max_panes: 5 });
      await fixed.manager.ensureStarted();
      expect(fixed.manager.leaseStore.list(fixed.manager.poolId)).toHaveLength(9);
      expect(fixed.tmux.killWindow).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    });

    it('reconcileLiveness does not treat a row mid-prune as a dead draining pane', async () => {
      const { manager, tmux, db } = makeGrown();
      tmux.paneAlive.mockResolvedValue(false);
      let reconciled: Promise<void> | null = null;
      tmux.killWindow.mockImplementationOnce(async () => {
        // Runs while grow-6 is marked 'draining' for the prune.
        reconciled = manager.reconcileLiveness();
        await reconciled;
      });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.ensureStarted();
      expect(reconciled).not.toBeNull();
      expect(db.prepare(`SELECT 1 FROM pool_leases WHERE pane_id=?`).get(`${manager.poolId}:grow-6`)).toBeUndefined();
      expect(tmux.capturePane).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    });
  });

  describe('resolveRoute', () => {
    it('reuse: returns the existing lease agent id without launching', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 2 });
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      manager.leaseStore.confirmReady(manager.poolId, bound.lease.pane_id);

      const result = await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });

      expect(result).toBe(bound.lease.agent_id);
      expect(paneLauncher.launch).not.toHaveBeenCalled();
    });

    it('bound (E83): the message-less placeholder row share_context created gets a fresh --session-id, not a resume, and keeps the row', async () => {
      const { manager, paneLauncher, db } = makeManager({ panes: 2 });
      await manager.ensureStarted();
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO conversation_registry(id,contact_id,channel,topic,first_seen,last_seen) VALUES ('conv-dm','alice','telegram:peggy','general',?,?)`).run(now, now);
      db.prepare(`INSERT INTO sessions(id,conversation_id,channel,contact_id,started_at,last_activity,message_count,agent_id)
        VALUES ('placeholder','conv-dm','telegram:peggy','alice',?,?,0,'agent:peggy')`).run(now, now);

      const result = await manager.resolveRoute('conv-dm', { contact_id: 'alice', channel: 'telegram:peggy' });

      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(false);
      expect(launchArgs.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result).toBe('agent:peggy-pool-1');
      expect(db.prepare(`SELECT claude_session_id FROM sessions WHERE id = 'placeholder'`).get()).toEqual({ claude_session_id: launchArgs.sessionId });
      expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
    });

    it('bound (new conversation, no prior session): launches fresh with a generated session id and persists it', async () => {
      const { manager, paneLauncher, cfg } = makeManager({ panes: 2 });
      await manager.ensureStarted();

      const result = await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });

      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(false);
      expect(launchArgs.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(launchArgs.paneAgentId).toBe('peggy-pool-1');
      expect(launchArgs.paneId).toBe('peggy-pool:1');
      expect(launchArgs.promptContext).toEqual({ contact_id: 'alice', channel: 'telegram' });
      expect(launchArgs.ensureWindow).toEqual({ cwd: cfg.working_dir, env: cfg.pane_env });

      expect(result).toBe('agent:peggy-pool-1');

      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(lease?.state).toBe('leased');
      expect(lease?.claude_session_id).toBe(launchArgs.sessionId);
    });

    it('E53 (follow-up fix): a second resolveRoute() for a brand-new conversation mid-initial-launch waits for it instead of binding a second pane', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 2 });
      await manager.ensureStarted();

      let releaseLaunch: () => void = () => {};
      const launchGate = new Promise<void>((resolve) => {
        releaseLaunch = resolve;
      });
      paneLauncher.launch.mockImplementationOnce(async () => {
        await launchGate;
      });

      const firstCall = manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });
      for (let i = 0; i < 20 && paneLauncher.launch.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);

      const secondCall = manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });
      let secondSettledEarly = false;
      secondCall.then(() => {
        secondSettledEarly = true;
      });
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      expect(secondSettledEarly).toBe(false);
      // Still only one launch — the second call never bound its own (free)
      // pane while the first was still 'launching'.
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);

      releaseLaunch();
      const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

      expect(firstResult).toBe('agent:peggy-pool-1');
      expect(secondResult).toBe('agent:peggy-pool-1');
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      // The pool's second pane must still be free.
      expect(manager.leaseStore.findByAgent(manager.poolId, 'agent:peggy-pool-2')?.state).toBe('free');
    });

    it('bound: posts a "One moment" placeholder tool-status line before launching', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 2 });
      const paneLauncher = makeFakeLauncher();
      const fetchFn = makeFakeFetch();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      await manager.ensureStarted();

      await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram', topic: 'thread:abc' });

      const placeholderCalls = fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/tool-status'));
      expect(placeholderCalls).toHaveLength(1);
      const [url, init] = placeholderCalls[0]! as [string, { body: string }];
      expect(url).toBe('http://127.0.0.1:3000/api/v1/adapters/telegram/tool-status');
      expect(JSON.parse(init.body)).toEqual({
        contact_id: 'alice',
        text: 'One moment…',
        topic: 'thread:abc',
        placeholder: true,
      });
    });

    it('background: scheduler-fired cold start never posts the placeholder', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 2 });
      const paneLauncher = makeFakeLauncher();
      const fetchFn = makeFakeFetch();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      await manager.ensureStarted();

      await manager.resolveRoute('conv-bg', { contact_id: 'alice', channel: 'telegram', background: true });

      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      expect(fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/tool-status'))).toHaveLength(0);
    });

    it('reuse: never posts the cold-start placeholder — there is no launch to cover', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 2 });
      const paneLauncher = makeFakeLauncher();
      const fetchFn = makeFakeFetch();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      manager.leaseStore.confirmReady(manager.poolId, bound.lease.pane_id);
      fetchFn.mockClear();

      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });

      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('bound (conversation with a prior sessions.claude_session_id): resumes with that same session id', async () => {
      const { manager, paneLauncher, db } = makeManager({ panes: 2 });
      await manager.ensureStarted();

      const priorClaudeId = 'prior-claude-session-id';
      const sessionRowId = 'sess-fixture-1';
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity, message_count, claude_session_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(sessionRowId, 'conv-resume', 'telegram', 'alice', now, now, priorClaudeId);

      const result = await manager.resolveRoute('conv-resume', { contact_id: 'alice', channel: 'telegram' });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(true);
      expect(launchArgs.sessionId).toBe(priorClaudeId);
      expect(result).toBe('agent:peggy-pool-1');

      const updated = db.prepare(`SELECT claude_session_id FROM sessions WHERE id = ?`).get(sessionRowId) as {
        claude_session_id: string;
      };
      expect(updated.claude_session_id).toBe(priorClaudeId);
    });

    it('exhausted: returns the parked id and never touches the launcher', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, growth: 'fixed' });
      await manager.ensureStarted();
      const first = await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      expect(first).toBe('agent:peggy-pool-1');
      paneLauncher.launch.mockClear();
      paneLauncher.release.mockClear();

      const second = await manager.resolveRoute('conv-2', { contact_id: 'bob', channel: 'telegram' });

      expect(second).toBe(manager.parkedRecipientId());
      expect(paneLauncher.launch).not.toHaveBeenCalled();
      expect(paneLauncher.release).not.toHaveBeenCalled();
    });

    it('evict: releases the displaced pane before launching the new conversation, and fully replaces the lease', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 1 });
      const callOrder: string[] = [];
      const paneLauncher: PaneLauncher = {
        launch: vi.fn(async (_params: LaunchParams) => {
          callOrder.push('launch');
        }),
        release: vi.fn(async (_paneId: string, _onEvict: 'clear' | 'kill') => {
          callOrder.push('release');
        }),
      };
      const manager = new PoolManager({ transcriptExists: () => true, cfg, db, busBaseUrl: 'http://127.0.0.1:3000', paneLauncher });
      await manager.ensureStarted();

      const first = await manager.resolveRoute('conv-old', { contact_id: 'alice', channel: 'telegram' });
      expect(first).toBe('agent:peggy-pool-1');
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-old');
      // Force this pane's last_activity_at into the distant past so it becomes evict-eligible
      // deterministically, without depending on real wall-clock time elapsing.
      manager.leaseStore.touch(manager.poolId, pane!.pane_id, new Date('2000-01-01T00:00:00.000Z'));
      callOrder.length = 0;
      (paneLauncher.launch as ReturnType<typeof vi.fn>).mockClear();
      (paneLauncher.release as ReturnType<typeof vi.fn>).mockClear();

      const second = await manager.resolveRoute('conv-new', { contact_id: 'bob', channel: 'telegram' });

      expect(second).toBe('agent:peggy-pool-1');
      expect(callOrder).toEqual(['release', 'launch']);
      expect(paneLauncher.release).toHaveBeenCalledWith(pane!.pane_id, 'clear');

      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-old')).toBeNull();
      const newLease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(newLease?.pane_id).toBe(pane!.pane_id);
      expect(newLease?.state).toBe('leased');
    });

    it('evict: a failed release on the displaced pane does not block seating the new conversation', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1 });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-old', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-old');
      manager.leaseStore.touch(manager.poolId, pane!.pane_id, new Date('2000-01-01T00:00:00.000Z'));
      paneLauncher.release.mockRejectedValueOnce(new Error('tmux is on fire'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await manager.resolveRoute('conv-new', { contact_id: 'bob', channel: 'telegram' });

      expect(result).toBe('agent:peggy-pool-1');
      const newLease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(newLease?.state).toBe('leased');
      expect(errSpy).toHaveBeenCalled();

      errSpy.mockRestore();
    });

    it('concurrency guard (round 2), evict path: a second resolveRoute() for the same new conversation does not settle while the evicted pane\'s release() is still pending', async () => {
      // Same gap as the relaunch path (round 1 only tracked launch()), but
      // for an 'evict' claim: the displaced occupant's release() — which,
      // for the default on_evict: 'clear', never even kills the process —
      // runs before the new conversation's launch, and the old occupant's
      // Claude session/cc.ts is alive throughout it.
      const { manager, paneLauncher } = makeManager({ panes: 1 });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-old', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-old');
      manager.leaseStore.touch(manager.poolId, pane!.pane_id, new Date('2000-01-01T00:00:00.000Z'));
      paneLauncher.launch.mockClear();
      paneLauncher.release.mockClear();

      let releaseRelease: () => void = () => {};
      const releaseGate = new Promise<void>((resolve) => {
        releaseRelease = resolve;
      });
      paneLauncher.release.mockImplementationOnce(async () => {
        await releaseGate;
      });

      const firstCall = manager.resolveRoute('conv-new', { contact_id: 'bob', channel: 'telegram' });
      for (let i = 0; i < 20 && paneLauncher.release.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(paneLauncher.launch).not.toHaveBeenCalled();

      const secondCall = manager.resolveRoute('conv-new', { contact_id: 'bob', channel: 'telegram' });
      let secondSettledEarly = false;
      secondCall.then(() => {
        secondSettledEarly = true;
      });
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      expect(secondSettledEarly).toBe(false);
      expect(paneLauncher.launch).not.toHaveBeenCalled();

      releaseRelease();
      const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

      expect(firstResult).toBe('agent:peggy-pool-1');
      expect(secondResult).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      const newLease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(newLease?.state).toBe('leased');
    });

    it('launch failure: marks the pane dead, returns the parked id, and does not reject', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1 });
      await manager.ensureStarted();
      paneLauncher.launch.mockRejectedValueOnce(new Error('boom'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(
        manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' }),
      ).resolves.toBe(manager.parkedRecipientId());

      const lease = manager.leaseStore.list(manager.poolId)[0];
      expect(lease?.state).toBe('dead');

      errSpy.mockRestore();
    });
  });

  // ── E53 S53.4 — model resolution on a fresh launch ─────────────────────────

  describe('resolveRoute — model resolution (E53 S53.4)', () => {
    it('bound: passes the resolved model to launch() and persists it to pool_leases.model', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-config-model' });
      await manager.ensureStarted();

      const result = await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.model).toBe('claude-config-model');
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(lease?.model).toBe('claude-config-model');
      expect(result).toBe('agent:peggy-pool-1');
    });

    it('bound: a schedule model (scheduleModel) outranks the pool config model', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-config-model' });
      await manager.ensureStarted();

      await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram', scheduleModel: 'haiku' });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.model).toBe('haiku');
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(lease?.model).toBe('haiku');
    });

    it('bound: no model resolves at all (no schedule model, no cfg.model) launches with model undefined and persists NULL', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: undefined });
      await manager.ensureStarted();

      await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.model).toBeUndefined();
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(lease?.model).toBeNull();
    });

    it('uses an injected resolveModel dep instead of the default schedule/cfg.model fallback', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 1, model: 'claude-config-model' });
      const paneLauncher = makeFakeLauncher();
      const resolveModel = vi.fn(
        (scheduleModel: string | null): PoolResolvedModel =>
          scheduleModel
            ? { model: `override-for-${scheduleModel}`, source: 'schedule' }
            : { model: 'agent-override-model', source: 'agent-override' },
      );
      const manager = new PoolManager({ transcriptExists: () => true, cfg, db, busBaseUrl: 'http://127.0.0.1:3000', paneLauncher, resolveModel });
      await manager.ensureStarted();

      await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });

      expect(resolveModel).toHaveBeenCalledWith(null);
      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.model).toBe('agent-override-model');
    });
  });

  // ── E53 startup warning ─────────────────────────────────────────────────────

  describe('startup warning for a pool with no model configured (E53)', () => {
    it('warns once at construction when cfg.model is unset', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      makeManager({ model: undefined });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]![0]).toContain("No 'model' configured");
      warnSpy.mockRestore();
    });

    it('does not warn when cfg.model is set', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      makeManager({ model: 'claude-sonnet-5' });
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  // ── E53 S53.5 — model change on reuse (a leased pane) ───────────────────────

  describe('resolveRoute — model change on reuse (E53 S53.5)', () => {
    /** Bind + confirmReady + setModel a pane for `conversationId`, with an
     *  optional prior model persisted, then clear the launcher mocks so
     *  later assertions only see calls made during the test's own act. */
    async function leaseWithModel(
      manager: PoolManager,
      paneLauncher: ReturnType<typeof makeFakeLauncher>,
      conversationId: string,
      priorModel: string | null,
    ) {
      const result = await manager.resolveRoute(conversationId, { contact_id: 'alice', channel: 'telegram' });
      const lease = manager.leaseStore.findByConversation(manager.poolId, conversationId)!;
      manager.leaseStore.setModel(manager.poolId, lease.pane_id, priorModel);
      paneLauncher.launch.mockClear();
      paneLauncher.release.mockClear();
      return { result, paneId: lease.pane_id, claudeSessionId: lease.claude_session_id! };
    }

    it('mismatch between turns: relaunches in place with --resume on the same session and the new model', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      const { paneId, claudeSessionId } = await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');

      const result = await manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });

      expect(result).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).toHaveBeenCalledWith(paneId, 'kill');
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(true);
      expect(launchArgs.sessionId).toBe(claudeSessionId);
      expect(launchArgs.model).toBe('claude-new-model');

      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(lease?.state).toBe('leased');
      expect(lease?.model).toBe('claude-new-model');
    });

    it('mismatch mid-turn (unhandled work present): does not relaunch, defers to the next message', async () => {
      const { manager, paneLauncher, db } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      const { paneId } = await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');

      // Simulate an unhandled, acked message for this pane: acked_at after
      // the lease's leased_at, no last_turn_ended_at recorded since.
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      db.prepare(
        `INSERT INTO message_queue (id, recipient, channel, topic, sender, priority, payload, metadata, status, created_at, updated_at, acked_at)
         VALUES ('msg-1', ?, 'telegram', 'general', 'contact:alice', 'normal', '{}', '{}', 'delivered', datetime('now'), datetime('now'), ?)`,
      ).run(lease.agent_id, new Date(Date.now() + 1000).toISOString());

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const result = await manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });

      expect(result).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).not.toHaveBeenCalled();
      expect(paneLauncher.launch).not.toHaveBeenCalled();
      const stillLease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(stillLease?.state).toBe('leased');
      expect(stillLease?.model).toBe('claude-old-model');
      expect(logSpy).toHaveBeenCalled();
      logSpy.mockRestore();
      void paneId;
    });

    it('match: resolved model equals pool_leases.model — no relaunch', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-same-model' });
      await manager.ensureStarted();
      await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-same-model');

      const result = await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });

      expect(result).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).not.toHaveBeenCalled();
      expect(paneLauncher.launch).not.toHaveBeenCalled();
    });

    it('null lease.model with a defined resolved model: treated as unknown, relaunches between turns', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-config-model' });
      await manager.ensureStarted();
      const { paneId, claudeSessionId } = await leaseWithModel(manager, paneLauncher, 'conv-1', null);

      const result = await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });

      expect(result).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).toHaveBeenCalledWith(paneId, 'kill');
      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(true);
      expect(launchArgs.sessionId).toBe(claudeSessionId);
      expect(launchArgs.model).toBe('claude-config-model');
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(lease?.model).toBe('claude-config-model');
    });

    it('no resolved model at all (undefined): never relaunches, regardless of lease.model', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: undefined });
      await manager.ensureStarted();
      await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');

      const result = await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });

      expect(result).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).not.toHaveBeenCalled();
      expect(paneLauncher.launch).not.toHaveBeenCalled();
    });

    it('concurrency guard: a second resolveRoute() for the same conversation while a relaunch is in flight does not double-relaunch, and does not resolve before the relaunch finishes', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      const { paneId } = await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');

      // Hold launch() open until the test releases it, simulating an
      // in-flight relaunch that the second concurrent call arrives during.
      let releaseLaunch: () => void = () => {};
      const launchGate = new Promise<void>((resolve) => {
        releaseLaunch = resolve;
      });
      paneLauncher.launch.mockImplementationOnce(async () => {
        await launchGate;
      });

      const firstCall = manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });
      // beginRelaunch()'s atomic DB claim runs synchronously, before the
      // first call's execution ever reaches an `await` — by the time
      // `resolveRoute(...)` above returns control to this line, the row is
      // already 'launching'. Poll microtask flushes (rather than assume a
      // fixed count) until the first call's own launch() call is actually
      // pending, so the second call below genuinely races an in-flight
      // relaunch rather than a not-yet-started one.
      for (let i = 0; i < 20 && paneLauncher.launch.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);

      // The second call must not trigger its own release()/launch() — but it
      // also must NOT resolve while the first call's relaunch is still in
      // flight (the bug this follow-up fixes: enqueuing a message before the
      // old session is actually killed). Race it against a sentinel that
      // resolves first if `secondCall` settles too early.
      const secondCall = manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });
      let secondSettledEarly = false;
      secondCall.then(() => {
        secondSettledEarly = true;
      });
      // A handful of microtask flushes — long enough for secondCall to have
      // settled already if it were (wrongly) resolving immediately, but
      // nothing here ever advances real time, so it can't be a false pass
      // due to a timer racing ahead.
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      expect(secondSettledEarly).toBe(false);
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(paneLauncher.release).toHaveBeenCalledWith(paneId, 'kill');
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);

      releaseLaunch();
      const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

      expect(firstResult).toBe('agent:peggy-pool-1');
      expect(secondResult).toBe('agent:peggy-pool-1');
      // Still only the one release()/launch() pair — the second call never
      // triggered its own.
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);

      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(lease?.state).toBe('leased');
      expect(lease?.model).toBe('claude-new-model');
    });

    it('concurrency guard (round 2): the in-flight entry covers release() too — a second resolveRoute() does not settle while the relaunch\'s release() is still pending', async () => {
      // Round 1 of this fix only tracked the launch() call itself, leaving a
      // gap: the pane's row is already 'launching' (and the OLD Claude
      // session is still alive) for the ENTIRE release() call too, before
      // any launch is even attempted. This test gates release(), not
      // launch(), to prove that gap is closed.
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      const { paneId } = await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');

      let releaseRelease: () => void = () => {};
      const releaseGate = new Promise<void>((resolve) => {
        releaseRelease = resolve;
      });
      paneLauncher.release.mockImplementationOnce(async () => {
        await releaseGate;
      });

      const firstCall = manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });
      // beginRelaunch()'s atomic DB claim, and trackPaneOperation()'s map
      // registration, both run synchronously before any await — poll until
      // release() has actually been called (i.e. we're inside the gated
      // window) rather than assuming a fixed number of microtask flushes.
      for (let i = 0; i < 20 && paneLauncher.release.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(paneLauncher.launch).not.toHaveBeenCalled(); // release() hasn't even resolved yet

      const secondCall = manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });
      let secondSettledEarly = false;
      secondCall.then(() => {
        secondSettledEarly = true;
      });
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      expect(secondSettledEarly).toBe(false);
      expect(paneLauncher.launch).not.toHaveBeenCalled();

      releaseRelease();
      const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

      expect(firstResult).toBe('agent:peggy-pool-1');
      expect(secondResult).toBe('agent:peggy-pool-1');
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      void paneId;
    });

    it('concurrency guard: if the in-flight relaunch fails, a second resolveRoute() waiting on it gets parked too', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      let rejectLaunch: (err: Error) => void = () => {};
      const launchGate = new Promise<void>((_resolve, reject) => {
        rejectLaunch = reject;
      });
      paneLauncher.launch.mockImplementationOnce(async () => {
        await launchGate;
      });

      const firstCall = manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });
      for (let i = 0; i < 20 && paneLauncher.launch.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }

      const secondCall = manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });

      rejectLaunch(new Error('boom'));
      const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

      expect(firstResult).toBe(manager.parkedRecipientId());
      expect(secondResult).toBe(manager.parkedRecipientId());
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(lease?.state).toBe('dead');
      errSpy.mockRestore();
    });

    it('relaunch failure: marks the pane dead and returns the parked id, following the existing launch-failure path', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');
      paneLauncher.launch.mockRejectedValueOnce(new Error('boom'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });

      expect(result).toBe(manager.parkedRecipientId());
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(lease?.state).toBe('dead');
      errSpy.mockRestore();
    });

    it('missing transcript: launches a fresh session instead of --resume', async () => {
      const { manager, paneLauncher, db } = makeManager();
      (manager as unknown as { transcriptExistsFn: () => boolean }).transcriptExistsFn = () => false;
      await manager.ensureStarted();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity, message_count, claude_session_id)
         VALUES ('sess-stale', 'conv-stale', 'telegram', 'alice', ?, ?, 1, 'stale-claude-id')`,
      ).run(now, now);

      await manager.resolveRoute('conv-stale', { contact_id: 'alice', channel: 'telegram' });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(false);
      expect(launchArgs.sessionId).not.toBe('stale-claude-id');
    });

    it('bad-resume-id fix: falls back to sessions.claude_session_id when pool_leases.claude_session_id is missing', async () => {
      const { manager, paneLauncher, db } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      const { paneId } = await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');
      // Simulate the pane's transient cache going missing while the durable
      // sessions record still has the real id (the exact inconsistency the
      // old `lease.claude_session_id ?? randomUUID()` would have papered
      // over with a doomed-to-fail random UUID resume). resolveRoute() never
      // creates a `sessions` row itself when none exists (that's Stage 80's
      // job in the real pipeline — see persistSessionId()'s own doc comment
      // and pool-manager.test.ts's other `bound (conversation with a prior
      // sessions.claude_session_id)` fixture for the same pattern), so this
      // test inserts one by hand, mirroring what a real second message would
      // find already in place.
      const durableSessionId = manager.leaseStore.findByPane(manager.poolId, paneId)!.claude_session_id!;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity, message_count, claude_session_id)
         VALUES ('sess-fixture-durable', 'conv-1', 'telegram', 'alice', ?, ?, 1, ?)`,
      ).run(now, now, durableSessionId);
      db.prepare(`UPDATE pool_leases SET claude_session_id = NULL WHERE pool_id = ? AND pane_id = ?`).run(
        manager.poolId,
        paneId,
      );

      await manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(true);
      expect(launchArgs.sessionId).toBe(durableSessionId);
    });

    it('bad-resume-id fix: launches fresh (never --resume a random id) when neither pool_leases nor sessions has a claude_session_id', async () => {
      const { manager, paneLauncher, db } = makeManager({ panes: 1, model: 'claude-old-model' });
      await manager.ensureStarted();
      const { paneId } = await leaseWithModel(manager, paneLauncher, 'conv-1', 'claude-old-model');
      db.prepare(`UPDATE pool_leases SET claude_session_id = NULL WHERE pool_id = ? AND pane_id = ?`).run(
        manager.poolId,
        paneId,
      );
      // A `sessions` row exists (as it would by the conversation's second
      // real message, once Stage 80 has run) but with no claude_session_id
      // recorded yet either — the genuine "neither has one" case.
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity, message_count, claude_session_id)
         VALUES ('sess-fixture-empty', 'conv-1', 'telegram', 'alice', ?, ?, 1, NULL)`,
      ).run(now, now);

      await manager.resolveRoute('conv-1', {
        contact_id: 'alice',
        channel: 'telegram',
        scheduleModel: 'claude-new-model',
      });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.resume).toBe(false);
      expect(launchArgs.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      // The freshly-minted id is persisted to both records, same as the
      // bound path does for a genuinely new conversation.
      const lease = manager.leaseStore.findByPane(manager.poolId, paneId);
      expect(lease?.claude_session_id).toBe(launchArgs.sessionId);
      const sessionRow = db
        .prepare(`SELECT claude_session_id FROM sessions WHERE conversation_id = ?`)
        .get('conv-1') as { claude_session_id: string | null };
      expect(sessionRow.claude_session_id).toBe(launchArgs.sessionId);
    });
  });

  describe('applyModelNow (E54 /model)', () => {
  function setup(initial: string | undefined) {
    let model = initial;
    const cfg = makeCfg({ panes: 1, model: initial });
    const db = makeDb();
    const paneLauncher = makeFakeLauncher();
    const manager = new PoolManager({
      transcriptExists: () => true,
      cfg,
      db,
      busBaseUrl: 'http://127.0.0.1:3000',
      paneLauncher,
      resolveModel: () => ({ model, source: model ? 'agent-override' : 'cli-default' }),
    });
    return { manager, paneLauncher, db, setModel: (m: string) => (model = m) };
  }
  const ctx = { contact_id: 'alice', channel: 'telegram' };

  async function lease(manager: PoolManager, paneLauncher: ReturnType<typeof makeFakeLauncher>) {
    await manager.ensureStarted();
    await manager.resolveRoute('conv-1', ctx);
    paneLauncher.launch.mockClear();
    paneLauncher.release.mockClear();
  }

  it('without an in-pane switcher, relaunches the live pane on the new model right away and reports switched', async () => {
    const { manager, paneLauncher, setModel } = setup('claude-old-model');
    await lease(manager, paneLauncher);
    setModel('claude-new-model');

    const outcome = await manager.applyModelNow('conv-1', ctx);

    expect(outcome).toEqual({ status: 'switched', paneId: 'peggy-pool:1', model: 'claude-new-model', method: 'relaunch' });
    expect(paneLauncher.release).toHaveBeenCalledWith('peggy-pool:1', 'kill');
    expect(paneLauncher.launch.mock.calls[0]![0]).toMatchObject({ resume: true, model: 'claude-new-model' });
    expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-1')?.model).toBe('claude-new-model');
  });

  function withSwitcher(paneLauncher: ReturnType<typeof makeFakeLauncher>, result: { status: 'switched' } | { status: 'failed'; reason: string }) {
    const switchModel = vi.fn(async (_paneId: string, _model: string) => result);
    (paneLauncher as unknown as { switchModel: typeof switchModel }).switchModel = switchModel;
    return switchModel;
  }

  it('prefers switching in place: types into the pane, keeps the session, no kill or relaunch', async () => {
    const { manager, paneLauncher, setModel } = setup('claude-old-model');
    await lease(manager, paneLauncher);
    const switchModel = withSwitcher(paneLauncher, { status: 'switched' });
    setModel('claude-new-model');

    const outcome = await manager.applyModelNow('conv-1', ctx);

    expect(outcome).toEqual({ status: 'switched', paneId: 'peggy-pool:1', model: 'claude-new-model', method: 'in-pane' });
    expect(switchModel).toHaveBeenCalledWith('peggy-pool:1', 'claude-new-model');
    expect(paneLauncher.release).not.toHaveBeenCalled();
    expect(paneLauncher.launch).not.toHaveBeenCalled();
    const row = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
    expect(row).toMatchObject({ state: 'leased', model: 'claude-new-model' });
  });

  it('falls back to a relaunch when the in-place switch fails, and says why', async () => {
    const { manager, paneLauncher, setModel } = setup('claude-old-model');
    await lease(manager, paneLauncher);
    withSwitcher(paneLauncher, { status: 'failed', reason: 'the "Switch model?" prompt did not appear' });
    setModel('claude-new-model');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await manager.applyModelNow('conv-1', ctx);

    expect(outcome).toMatchObject({ status: 'switched', method: 'relaunch', inPaneFailure: 'the "Switch model?" prompt did not appear' });
    expect(paneLauncher.release).toHaveBeenCalledWith('peggy-pool:1', 'kill');
    expect(paneLauncher.launch.mock.calls[0]![0]).toMatchObject({ resume: true, model: 'claude-new-model' });
    warn.mockRestore();
  });

  it('never types into a pane with a turn in flight: deferred, switcher untouched', async () => {
    const { manager, paneLauncher, setModel, db } = setup('claude-old-model');
    await lease(manager, paneLauncher);
    const switchModel = withSwitcher(paneLauncher, { status: 'switched' });
    setModel('claude-new-model');
    const row = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
    db.prepare(
      `INSERT INTO message_queue (id, recipient, channel, topic, sender, priority, payload, metadata, status, created_at, updated_at, acked_at)
       VALUES ('msg-1', ?, 'telegram', 'general', 'contact:alice', 'normal', '{}', '{}', 'delivered', datetime('now'), datetime('now'), ?)`,
    ).run(row.agent_id, new Date(Date.now() + 1000).toISOString());

    expect(await manager.applyModelNow('conv-1', ctx)).toEqual({ status: 'deferred' });
    expect(switchModel).not.toHaveBeenCalled();
    expect(paneLauncher.launch).not.toHaveBeenCalled();
  });

  it('reports no-pane when nothing holds a pane for the conversation, and unchanged when the model matches', async () => {
    const { manager, paneLauncher } = setup('claude-old-model');
    await manager.ensureStarted();
    expect(await manager.applyModelNow('nobody', ctx)).toEqual({ status: 'no-pane' });
    await lease(manager, paneLauncher);
    expect(await manager.applyModelNow('conv-1', ctx)).toEqual({ status: 'unchanged' });
    expect(paneLauncher.launch).not.toHaveBeenCalled();
  });

  it('reports failed with the launch error (e.g. the unanswered model prompt) instead of hanging', async () => {
    const { manager, paneLauncher, setModel } = setup('claude-old-model');
    await lease(manager, paneLauncher);
    setModel('claude-new-model');
    paneLauncher.launch.mockRejectedValueOnce(new Error('Pane launch failed: the model confirmation prompt in x was still showing'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const outcome = await manager.applyModelNow('conv-1', ctx);

    expect(outcome).toMatchObject({ status: 'failed', paneId: 'peggy-pool:1' });
    expect(outcome.status === 'failed' && outcome.reason).toContain('model confirmation prompt');
    errSpy.mockRestore();
  });
});

describe('journaling release hook (E66 S66.9)', () => {
    it('evict: fires the hook, then releases and seats the new conversation without waiting for it', async () => {
      const db = makeDb();
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true, cfg: makeCfg({ panes: 1 }), db, busBaseUrl: 'http://127.0.0.1:3000', paneLauncher });
      const order: string[] = [];
      let finishJournal: () => void = () => {};
      manager.setReleaseHook((e) => {
        order.push(`hook:${e.reason}:${e.conversationId}`);
        return new Promise<void>((resolve) => { finishJournal = resolve; }); // a journal run that never ends here
      });
      paneLauncher.release.mockImplementation(async () => { order.push('release'); });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-old', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-old')!;
      manager.leaseStore.touch(manager.poolId, pane.pane_id, new Date('2000-01-01T00:00:00.000Z'));
      expect(await manager.resolveRoute('conv-new', { contact_id: 'bob', channel: 'telegram' })).toBe('agent:peggy-pool-1');
      expect(order).toEqual(['hook:evict:conv-old', 'release']);
      expect(paneLauncher.release).toHaveBeenCalledWith(pane.pane_id, 'clear');
      finishJournal();
    });

    it('hard-idle: keeps the pane when the conversation came back while the hook waited', async () => {
      const { manager, paneLauncher, db } = makeManager({
        panes: 1, lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 5_000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      manager.leaseStore.touch(manager.poolId, pane.pane_id, new Date(Date.now() - 10_000));
      paneLauncher.release.mockClear();
      db.prepare(`INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity) VALUES ('s-1','conv-1','telegram','alice','x','x')`).run();
      manager.setReleaseHook(async (e) => {
        expect(e.reason).toBe('release');
        db.prepare(`INSERT INTO transcripts (id, message_id, conversation_id, session_id, created_at, channel, contact_id, direction, body, metadata)
          VALUES ('t1','m1','conv-1','s-1',?, 'telegram','alice','inbound','back again','{}')`).run(new Date(Date.now() + 5).toISOString());
      });

      await manager.sweepHardIdle();

      expect(paneLauncher.release).not.toHaveBeenCalled();
      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-1')?.state).toBe('leased');
    });
  });

  describe('clearConversation (E66 S66.9, /clear)', () => {
    it('detaches the pane at once, then clears and frees it; the next message gets a fresh session', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1 });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      let finishRelease: () => void = () => {};
      paneLauncher.release.mockImplementation(() => new Promise<void>((resolve) => { finishRelease = resolve; }));

      const cleared = manager.clearConversation('conv-1');
      expect(cleared?.paneId).toBe(pane.pane_id);
      // Detached immediately: the conversation no longer owns the pane.
      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-1')).toBeNull();
      expect(manager.leaseStore.findByPane(manager.poolId, pane.pane_id)?.state).toBe('draining');
      await new Promise((r) => setTimeout(r, 0));
      expect(paneLauncher.release).toHaveBeenCalledWith(pane.pane_id, 'clear');
      finishRelease();
      await cleared!.done;
      expect(manager.leaseStore.findByPane(manager.poolId, pane.pane_id)?.state).toBe('free');

      paneLauncher.launch.mockClear();
      expect(await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' })).toBe('agent:peggy-pool-1');
      const params = paneLauncher.launch.mock.calls[0]![0];
      expect(params.resume).toBe(false); // no open session row: a fresh Claude session
    });

    it('returns null when no pane is leased to the conversation', () => {
      const { manager } = makeManager();
      expect(manager.clearConversation('nope')).toBeNull();
    });
  });

  describe('killConversation (E80, /pool kill)', () => {
    it('detaches, kills (not clears) and frees the pane; the next message gets a fresh window and resumes the session', async () => {
      const { manager, paneLauncher, db } = makeManager({ panes: 1, on_evict: 'clear' });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      db.prepare(`INSERT INTO sessions (id, contact_id, channel, conversation_id, started_at, last_activity, claude_session_id)
                  VALUES ('s1', 'alice', 'telegram', 'conv-1', ?, ?, ?)`)
        .run(new Date().toISOString(), new Date().toISOString(), 'sess-uuid');

      const killed = manager.killConversation('conv-1');
      expect(killed?.paneId).toBe(pane.pane_id);
      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-1')).toBeNull();
      expect(manager.leaseStore.findByPane(manager.poolId, pane.pane_id)?.state).toBe('draining');
      await killed!.done;
      expect(paneLauncher.release).toHaveBeenCalledWith(pane.pane_id, 'kill');
      expect(manager.leaseStore.findByPane(manager.poolId, pane.pane_id)?.state).toBe('free');

      paneLauncher.launch.mockClear();
      expect(await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' })).toBe('agent:peggy-pool-1');
      expect(paneLauncher.launch).toHaveBeenCalledTimes(1);
      expect(paneLauncher.launch.mock.calls[0]![0].resume).toBe(true);
      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-1')?.state).toBe('leased');
    });

    it('returns null when no pane serves the conversation and touches nothing', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 1 });
      await manager.ensureStarted();
      expect(manager.killConversation('nope')).toBeNull();
      expect(paneLauncher.release).not.toHaveBeenCalled();
    });

    it('mid-turn: acks the in-flight message (no replay), re-parks pending ones, leaves other conversations alone', async () => {
      const { manager, db } = makeManager({ panes: 2 });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      await manager.resolveRoute('conv-2', { contact_id: 'bob', channel: 'telegram' });
      const pane1 = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      const pane2 = manager.leaseStore.findByConversation(manager.poolId, 'conv-2')!;
      const queue = new MessageQueue(db);
      const inFlight = queue.enqueue({ ...parkEnvelope('conv-1'), recipient: pane1.agent_id });
      queue.dequeue(pane1.agent_id); // now 'processing'
      const pending = queue.enqueue({ ...parkEnvelope('conv-1'), recipient: pane1.agent_id });
      const other = queue.enqueue({ ...parkEnvelope('conv-2'), recipient: pane2.agent_id });

      const killed = manager.killConversation('conv-1');
      expect(killed?.inFlight).toBe(true);
      await killed!.done;

      const status = (id: string) => (db.prepare(`SELECT status, recipient FROM message_queue WHERE id = ?`).get(id) as { status: string; recipient: string });
      expect(status(inFlight).status).toBe('delivered');
      expect(status(pending)).toEqual({ status: 'pending', recipient: manager.parkedRecipientId() });
      expect(status(other)).toEqual({ status: 'pending', recipient: pane2.agent_id });
      // recoverStuck must not resurrect the in-flight message.
      expect(queue.recoverStuck(0)).toBe(0);
      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-2')?.state).toBe('leased');
    });

    it('reports inFlight=false when no turn was running', async () => {
      const { manager } = makeManager({ panes: 1 });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      const killed = manager.killConversation('conv-1');
      expect(killed?.inFlight).toBe(false);
      await killed!.done;
    });
  });

  describe('createPoolManagers', () => {
    it('returns one PoolManager per configured cc-pool instance, keyed by prefixed agent id', () => {
      const db = makeDb();
      const config = {
        adapters: {
          'cc-pool': {
            peggy: makeAdapterEntry({ agent_id: 'peggy', tmux_session: 'peggy-pool' }),
            jarvis: makeAdapterEntry({ agent_id: 'jarvis', tmux_session: 'jarvis-pool' }),
          },
        },
      } as unknown as AppConfig;

      const managers = createPoolManagers(config, db, 'http://127.0.0.1:3000');

      expect(managers.size).toBe(2);
      expect(managers.has('agent:peggy')).toBe(true);
      expect(managers.has('agent:jarvis')).toBe(true);
      expect(managers.get('agent:peggy')?.poolId).toBe('peggy');
      expect(managers.get('agent:jarvis')?.poolId).toBe('jarvis');
    });

    it('E53: wires a resolveModel that honors an agent-scoped override, scoped to the right agent only', () => {
      const db = makeDb();
      setModelOverride(db, 'claude-peggy-override', 'agent:peggy');
      const config = {
        adapters: {
          'cc-pool': {
            peggy: makeAdapterEntry({ agent_id: 'peggy', tmux_session: 'peggy-pool', model: 'claude-config-model' }),
            jarvis: makeAdapterEntry({ agent_id: 'jarvis', tmux_session: 'jarvis-pool', model: 'claude-config-model' }),
          },
        },
      } as unknown as AppConfig;

      const managers = createPoolManagers(config, db, 'http://127.0.0.1:3000');

      // peggy has an agent-scoped override — it wins over cfg.model.
      expect(managers.get('agent:peggy')!.resolveModelFn(null)).toEqual({
        model: 'claude-peggy-override',
        source: 'agent-override',
      });
      // jarvis has no override of its own — falls through to its cfg.model.
      expect(managers.get('agent:jarvis')!.resolveModelFn(null)).toEqual({
        model: 'claude-config-model',
        source: 'config',
      });
      // A schedule model still outranks the override for either pool.
      expect(managers.get('agent:peggy')!.resolveModelFn('claude-schedule-model')).toEqual({
        model: 'claude-schedule-model',
        source: 'schedule',
      });
    });

    it('E53: wires a resolveModel that falls back to a global override when no agent-scoped one exists', () => {
      const db = makeDb();
      setModelOverride(db, 'claude-global-override', null);
      const config = {
        adapters: {
          'cc-pool': { peggy: makeAdapterEntry({ agent_id: 'peggy', tmux_session: 'peggy-pool', model: 'claude-config-model' }) },
        },
      } as unknown as AppConfig;

      const managers = createPoolManagers(config, db, 'http://127.0.0.1:3000');

      expect(managers.get('agent:peggy')!.resolveModelFn(null)).toEqual({
        model: 'claude-global-override',
        source: 'global-override',
      });
    });

    it('E53: an agent override reaches the actual launch line through the wired resolveModel path', async () => {
      // Replicates createPoolManagers()'s own wiring (db + agentId +
      // configModel) but with an injected fake paneLauncher, so this
      // exercises the exact production resolver end to end — through
      // resolveRoute() and into what's passed to launch() — without needing
      // a real tmux/claude process.
      const db = makeDb();
      setModelOverride(db, 'claude-peggy-override', 'agent:peggy');
      const cfg = makeCfg({ panes: 1, agent_id: 'peggy', model: 'claude-config-model' });
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        resolveModel: (scheduleModel) =>
          resolveModelFromStore({ scheduleModel, db, agentId: 'agent:peggy', configModel: cfg.model }),
      });
      await manager.ensureStarted();

      await manager.resolveRoute('conv-new', { contact_id: 'alice', channel: 'telegram' });

      const launchArgs = paneLauncher.launch.mock.calls[0]![0];
      expect(launchArgs.model).toBe('claude-peggy-override');
      const lease = manager.leaseStore.findByConversation(manager.poolId, 'conv-new');
      expect(lease?.model).toBe('claude-peggy-override');
    });
  });

  describe('reconcileLiveness', () => {
    function makeManagerWithTmux(cfgOverrides: Partial<CcPoolInstanceConfig> = {}) {
      const db = makeDb();
      const cfg = makeCfg({ panes: 2, ...cfgOverrides });
      const paneLauncher = makeFakeLauncher();
      const tmux = makeFakeTmux();
      const fetchFn = makeFakeFetch();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        tmux,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      return { manager, paneLauncher, tmux, fetchFn, db, cfg };
    }

    it('leased row, paneAlive() true: left completely untouched', async () => {
      const { manager, tmux, fetchFn } = makeManagerWithTmux();
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      manager.leaseStore.confirmReady(manager.poolId, bound.lease.pane_id);
      tmux.paneAlive.mockResolvedValue(true);

      await manager.reconcileLiveness();

      expect(tmux.paneAlive).toHaveBeenCalledWith(bound.lease.pane_id);
      expect(tmux.capturePane).not.toHaveBeenCalled();
      const row = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(row?.state).toBe('leased');
      expect(row?.conversation_id).toBe('conv-1');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('leased row, paneAlive() false: released (state free, conversation_id null), notifySystem fired once', async () => {
      const { manager, tmux, fetchFn } = makeManagerWithTmux();
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      manager.leaseStore.confirmReady(manager.poolId, bound.lease.pane_id);
      tmux.paneAlive.mockResolvedValue(false);
      tmux.capturePane.mockResolvedValue('some prior pane output');

      await manager.reconcileLiveness();

      // release() clears conversation_id, so it's no longer findable by the old conversation id.
      expect(manager.leaseStore.findByConversation(manager.poolId, 'conv-1')).toBeNull();
      const freed = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === bound.lease.pane_id);
      expect(freed?.state).toBe('free');
      expect(freed?.conversation_id).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('orphaned launching row (no in-flight launch): window killed, released back to free', async () => {
      const { manager, tmux } = makeManagerWithTmux();
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      // Row is 'launching' and nothing registered an in-flight launch for it.

      await manager.reconcileLiveness();

      expect(tmux.killWindow).toHaveBeenCalledWith(bound.lease.pane_id);
      const freed = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === bound.lease.pane_id);
      expect(freed?.state).toBe('free');
      expect(freed?.conversation_id).toBeNull();
    });

    it('free row: tmux.paneAlive() is never called', async () => {
      const { manager, tmux } = makeManagerWithTmux();
      await manager.ensureStarted(); // both seeded panes remain 'free'

      await manager.reconcileLiveness();

      expect(tmux.paneAlive).not.toHaveBeenCalled();
    });

    it('dead row: revived — killWindow attempted, released back to free, WITHOUT ever calling paneAlive on it', async () => {
      const { manager, tmux } = makeManagerWithTmux();
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      manager.leaseStore.markDead(manager.poolId, bound.lease.pane_id);

      await manager.reconcileLiveness();

      expect(tmux.paneAlive).not.toHaveBeenCalledWith(bound.lease.pane_id);
      expect(tmux.killWindow).toHaveBeenCalledWith(bound.lease.pane_id);
      const revived = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === bound.lease.pane_id);
      expect(revived?.state).toBe('free');
      expect(revived?.conversation_id).toBeNull();
    });

    it('dead row: a killWindow rejection does not prevent the row from being released', async () => {
      const { manager, tmux } = makeManagerWithTmux();
      await manager.ensureStarted();
      const bound = manager.leaseStore.acquire(manager.poolId, 'conv-1', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (bound.kind !== 'bound') throw new Error(`expected bound, got ${bound.kind}`);
      manager.leaseStore.markDead(manager.poolId, bound.lease.pane_id);
      tmux.killWindow.mockRejectedValueOnce(new Error('no such window'));

      await manager.reconcileLiveness();

      const revived = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === bound.lease.pane_id);
      expect(revived?.state).toBe('free');
    });

    it('a dead row and a separate live leased row are both handled correctly in one pass', async () => {
      const { manager, tmux } = makeManagerWithTmux();
      await manager.ensureStarted();
      const deadBind = manager.leaseStore.acquire(manager.poolId, 'conv-dead', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (deadBind.kind !== 'bound') throw new Error(`expected bound, got ${deadBind.kind}`);
      manager.leaseStore.markDead(manager.poolId, deadBind.lease.pane_id);

      const liveBind = manager.leaseStore.acquire(manager.poolId, 'conv-live', {
        poolAgentId: 'peggy',
        panes: 2,
        maxPanes: 2,
        growth: 'fixed',
        idleEvictMs: 1_800_000,
      });
      if (liveBind.kind !== 'bound') throw new Error(`expected bound, got ${liveBind.kind}`);
      manager.leaseStore.confirmReady(manager.poolId, liveBind.lease.pane_id);
      tmux.paneAlive.mockResolvedValue(true);

      await manager.reconcileLiveness();

      const rows = manager.leaseStore.list(manager.poolId);
      expect(rows.find((r) => r.pane_id === deadBind.lease.pane_id)?.state).toBe('free');
      expect(rows.find((r) => r.pane_id === liveBind.lease.pane_id)?.state).toBe('leased');
    });
  });

  describe('sweepHardIdle', () => {
    it('leased row idle past hard_idle_ms: paneLauncher.release called with pane_id + cfg.on_evict, then freed', async () => {
      const { manager, paneLauncher } = makeManager({
        panes: 1,
        on_evict: 'kill',
        lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 5_000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      const pane = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      manager.leaseStore.touch(manager.poolId, pane.pane_id, new Date(Date.now() - 10_000));
      paneLauncher.release.mockClear();

      await manager.sweepHardIdle();

      expect(paneLauncher.release).toHaveBeenCalledWith(pane.pane_id, 'kill');
      const row = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === pane.pane_id);
      expect(row?.state).toBe('free');
      expect(row?.conversation_id).toBeNull();
    });

    it('leased row NOT yet past hard_idle_ms: untouched, release never called', async () => {
      const { manager, paneLauncher } = makeManager({
        panes: 1,
        lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 3_600_000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      paneLauncher.release.mockClear();

      await manager.sweepHardIdle();

      expect(paneLauncher.release).not.toHaveBeenCalled();
      const row = manager.leaseStore.findByConversation(manager.poolId, 'conv-1');
      expect(row?.state).toBe('leased');
    });

    it('a release() rejection for one idle row does not stop a second idle row from also being processed', async () => {
      const { manager, paneLauncher } = makeManager({
        panes: 2,
        lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 5_000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-1', { contact_id: 'alice', channel: 'telegram' });
      await manager.resolveRoute('conv-2', { contact_id: 'bob', channel: 'telegram' });
      const pane1 = manager.leaseStore.findByConversation(manager.poolId, 'conv-1')!;
      const pane2 = manager.leaseStore.findByConversation(manager.poolId, 'conv-2')!;
      manager.leaseStore.touch(manager.poolId, pane1.pane_id, new Date(Date.now() - 10_000));
      manager.leaseStore.touch(manager.poolId, pane2.pane_id, new Date(Date.now() - 10_000));
      paneLauncher.release.mockClear();
      paneLauncher.release.mockRejectedValueOnce(new Error('tmux is on fire'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await manager.sweepHardIdle();

      expect(paneLauncher.release).toHaveBeenCalledTimes(2);
      const row1 = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === pane1.pane_id);
      const row2 = manager.leaseStore.list(manager.poolId).find((r) => r.pane_id === pane2.pane_id);
      expect(row1?.state).toBe('free');
      expect(row2?.state).toBe('free');
      expect(errSpy).toHaveBeenCalled();

      errSpy.mockRestore();
    });
  });

  describe('drainParked', () => {
    function makeManagerWithQueue(cfgOverrides: Partial<CcPoolInstanceConfig> = {}) {
      const db = makeDb();
      const cfg = makeCfg({ panes: 1, ...cfgOverrides });
      const paneLauncher = makeFakeLauncher();
      const fetchFn = makeFakeFetch();
      const queue = new MessageQueue(db);
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        queue,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      return { manager, paneLauncher, db, cfg, queue, fetchFn };
    }

    it('resolved: old parked copy acked, a fresh copy enqueued under the newly-resolved recipient', async () => {
      const { manager, queue } = makeManagerWithQueue();
      await manager.ensureStarted();
      await manager.resolveRoute('conv-A', { contact_id: 'alice', channel: 'telegram' }); // occupies the only pane

      const parkedId = queue.enqueue({ ...parkEnvelope('conv-B'), recipient: manager.parkedRecipientId() });

      // Simulate a pane becoming available (e.g. conv-A's conversation ended).
      const paneA = manager.leaseStore.findByConversation(manager.poolId, 'conv-A')!;
      manager.leaseStore.release(manager.poolId, paneA.pane_id);

      await manager.drainParked();

      expect(queue.dequeue(manager.parkedRecipientId(), undefined, 10)).toHaveLength(0);

      const paneB = manager.leaseStore.findByConversation(manager.poolId, 'conv-B');
      expect(paneB?.state).toBe('leased');
      const delivered = queue.dequeue(paneB!.agent_id, undefined, 10);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.messageId).not.toBe(parkedId);
      expect(delivered[0]?.envelope.metadata['conversation_id']).toBe('conv-B');
      expect(delivered[0]?.envelope.payload).toEqual({ type: 'text', body: 'hello' });
    });

    it("resolves a parked scheduled message with its topic, schedule model and no cold-start notice", async () => {
      const { manager, queue, paneLauncher, fetchFn } = makeManagerWithQueue({ model: 'claude-sonnet-5-5' });
      await manager.ensureStarted();
      const spy = vi.spyOn(manager, 'resolveRoute');
      queue.enqueue({
        ...parkEnvelope('conv-S'), channel: 'system:peggy', topic: 'sched:morning-brief', sender: 'system:scheduler',
        recipient: manager.parkedRecipientId(),
        metadata: { conversation_id: 'conv-S', scheduled: true, schedule_model: 'claude-haiku-4-5' },
      });

      await manager.drainParked();

      expect(spy).toHaveBeenCalledWith('conv-S', {
        contact_id: 'system:scheduler', channel: 'system:peggy', topic: 'sched:morning-brief',
        scheduleModel: 'claude-haiku-4-5', background: true,
      });
      expect(paneLauncher.launch.mock.calls[0]![0].model).toBe('claude-haiku-4-5');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('still exhausted, within park_timeout_ms: re-enqueued onto the same parked bucket, pool_parked_since preserved across retries', async () => {
      const { manager, queue, db } = makeManagerWithQueue({
        lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 21_600_000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-A', { contact_id: 'alice', channel: 'telegram' }); // occupies the only pane, never freed

      queue.enqueue({ ...parkEnvelope('conv-B'), recipient: manager.parkedRecipientId() });

      await manager.drainParked();
      const afterFirst = readPendingByRecipient(db, manager.parkedRecipientId());
      expect(afterFirst).toHaveLength(1);
      const stamp1 = afterFirst[0]!.metadata['pool_parked_since'];
      expect(typeof stamp1).toBe('string');

      await manager.drainParked();
      const afterSecond = readPendingByRecipient(db, manager.parkedRecipientId());
      expect(afterSecond).toHaveLength(1);
      // The regression test that matters most: the timeout clock starts
      // once, not on every retry.
      expect(afterSecond[0]!.metadata['pool_parked_since']).toBe(stamp1);
    });

    it('past park_timeout_ms: dead-lettered, and notifySystem fires exactly once per conversation across multiple timed-out messages', async () => {
      const { manager, queue, db, fetchFn } = makeManagerWithQueue({
        lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 21_600_000, park_timeout_ms: 1_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('conv-A', { contact_id: 'alice', channel: 'telegram' }); // occupies the only pane

      const longAgo = new Date(Date.now() - 999_999_999).toISOString();
      const id1 = queue.enqueue({
        ...parkEnvelope('conv-B'),
        recipient: manager.parkedRecipientId(),
        metadata: { conversation_id: 'conv-B', pool_parked_since: longAgo },
      });
      const id2 = queue.enqueue({
        ...parkEnvelope('conv-B'),
        recipient: manager.parkedRecipientId(),
        metadata: { conversation_id: 'conv-B', pool_parked_since: longAgo },
      });

      await manager.drainParked();

      // deadLetter() deletes from message_queue and inserts into dead_letter
      // — queue.counts() (grouped by message_queue.status) can never show a
      // 'dead_letter' key, since a dead-lettered row no longer exists there.
      // The dead_letter table itself is the only correct place to assert this.
      const dl = db
        .prepare(`SELECT COUNT(*) as n FROM dead_letter WHERE original_message_id IN (?, ?)`)
        .get(id1, id2) as { n: number };
      expect(dl.n).toBe(2);
      expect(queue.dequeue(manager.parkedRecipientId(), undefined, 10)).toHaveLength(0);
      // fetchFn is shared with resolveRoute()'s cold-start placeholder POST
      // (the setup call above occupies the pool's only pane), so filter to
      // notifySystem's own endpoint rather than asserting total call count.
      const systemNoticeCalls = fetchFn.mock.calls.filter(([url]) =>
        String(url).endsWith('/api/v1/inbound'),
      );
      expect(systemNoticeCalls).toHaveLength(1);
    });

    it('no queue injected: logs and no-ops rather than throwing', async () => {
      const { manager } = makeManager({ panes: 1 });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(manager.drainParked()).resolves.toBeUndefined();

      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });
  });

  describe('parkedStatus', () => {
    /** Local to this describe block (the drainParked suite's own
     *  makeManagerWithQueue is scoped to that describe, not accessible here) —
     *  same construction pattern, trimmed to what these tests need. */
    function makeManagerWithQueue(cfgOverrides: Partial<CcPoolInstanceConfig> = {}) {
      const db = makeDb();
      const cfg = makeCfg({ panes: 1, ...cfgOverrides });
      const paneLauncher = makeFakeLauncher();
      const queue = new MessageQueue(db);
      const manager = new PoolManager({ transcriptExists: () => true, cfg, db, busBaseUrl: 'http://127.0.0.1:3000', paneLauncher, queue });
      return { manager, queue };
    }

    it('nothing parked: count 0, oldestParkedAt null', () => {
      const { manager } = makeManager({ panes: 1 });
      expect(manager.parkedStatus()).toEqual({ count: 0, oldestParkedAt: null });
    });

    it('reports count and the oldest created_at among parked rows, read-only (no dequeue side effect)', () => {
      const { manager, queue } = makeManagerWithQueue();
      queue.enqueue({ ...parkEnvelope('conv-A'), recipient: manager.parkedRecipientId() });
      queue.enqueue({ ...parkEnvelope('conv-B'), recipient: manager.parkedRecipientId() });

      const status = manager.parkedStatus();

      expect(status.count).toBe(2);
      expect(typeof status.oldestParkedAt).toBe('string');
      // Read-only: both rows are still pending and dequeue-able afterward —
      // parkedStatus() must not have flipped them to 'processing'.
      expect(queue.dequeue(manager.parkedRecipientId(), undefined, 10)).toHaveLength(2);
    });

    it('only counts this pool\'s own parked bucket, not another pool\'s', () => {
      const { manager, queue } = makeManagerWithQueue({ agent_id: 'poolone' });
      queue.enqueue({ ...parkEnvelope('conv-A'), recipient: 'agent:pooltwo__parked' });

      expect(manager.parkedStatus()).toEqual({ count: 0, oldestParkedAt: null });
    });
  });

  describe('start/stop', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('start() runs reconcileLiveness() once up front, then schedules recurring reconcileLiveness()+sweepHardIdle()+drainParked() ticks; stop() halts them', async () => {
      vi.useFakeTimers();
      const db = makeDb();
      const cfg = makeCfg({ panes: 1 });
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        sweepIntervalMs: 1_000,
      });
      const reconcileSpy = vi.spyOn(manager, 'reconcileLiveness').mockResolvedValue();
      const sweepSpy = vi.spyOn(manager, 'sweepHardIdle').mockResolvedValue();
      const drainSpy = vi.spyOn(manager, 'drainParked').mockResolvedValue();

      manager.start();
      await vi.advanceTimersByTimeAsync(0);
      // The up-front call from start() itself, before any tick has fired.
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(sweepSpy).not.toHaveBeenCalled();
      expect(drainSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      // Every recurring tick re-checks liveness too (see reconcileLiveness()'s
      // own doc comment) — a crash between ticks must not go unnoticed until
      // the next full bus-core restart. So this is 2 (the up-front call plus
      // this tick's), not still 1.
      expect(reconcileSpy).toHaveBeenCalledTimes(2);
      expect(sweepSpy).toHaveBeenCalledTimes(1);
      expect(drainSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(reconcileSpy).toHaveBeenCalledTimes(3);
      expect(sweepSpy).toHaveBeenCalledTimes(2);
      expect(drainSpy).toHaveBeenCalledTimes(2);

      manager.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reconcileSpy).toHaveBeenCalledTimes(3);
      expect(sweepSpy).toHaveBeenCalledTimes(2);
      expect(drainSpy).toHaveBeenCalledTimes(2);
    });

    it('a reconcileLiveness() rejection on one tick does not prevent that same tick\'s sweepHardIdle()/drainParked() from running', async () => {
      vi.useFakeTimers();
      const db = makeDb();
      const cfg = makeCfg({ panes: 1 });
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        sweepIntervalMs: 1_000,
      });
      vi.spyOn(manager, 'reconcileLiveness').mockRejectedValue(new Error('boom'));
      const sweepSpy = vi.spyOn(manager, 'sweepHardIdle').mockResolvedValue();
      const drainSpy = vi.spyOn(manager, 'drainParked').mockResolvedValue();
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      manager.start();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(sweepSpy).toHaveBeenCalledTimes(1);
      expect(drainSpy).toHaveBeenCalledTimes(1);

      manager.stop();
      errSpy.mockRestore();
    });

    it('calling start() twice does not create two overlapping intervals', async () => {
      vi.useFakeTimers();
      const db = makeDb();
      const cfg = makeCfg({ panes: 1 });
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true,
        cfg,
        db,
        busBaseUrl: 'http://127.0.0.1:3000',
        paneLauncher,
        sweepIntervalMs: 1_000,
      });
      vi.spyOn(manager, 'reconcileLiveness').mockResolvedValue();
      const sweepSpy = vi.spyOn(manager, 'sweepHardIdle').mockResolvedValue();
      const drainSpy = vi.spyOn(manager, 'drainParked').mockResolvedValue();

      manager.start();
      manager.start(); // second call must be a no-op

      await vi.advanceTimersByTimeAsync(1_000);
      // Two overlapping intervals would make these 2 instead of 1.
      expect(sweepSpy).toHaveBeenCalledTimes(1);
      expect(drainSpy).toHaveBeenCalledTimes(1);

      manager.stop();
    });
  });

  describe('sweepOverSoftCap (lease.soft_cap_panes)', () => {
    const MIN = 60_000;
    /** A 4-pane pool with c1..c4 leased, idle for the given minutes (c1 most recent by default). */
    async function leasedPool(idleMinutes: number[], lease: Record<string, unknown> = { soft_cap_panes: 2 }, extra: Partial<CcPoolInstanceConfig> = {}) {
      const made = makeManager({
        panes: 4,
        on_evict: 'kill',
        lease: { idle_evict_ms: 1_800_000, hard_idle_ms: 21_600_000, park_timeout_ms: 300_000, ...lease },
        ...extra,
      });
      const { manager } = made;
      await manager.ensureStarted();
      for (const [i, mins] of idleMinutes.entries()) {
        const conv = `c${i + 1}`;
        await manager.resolveRoute(conv, extra.conversation_models && i === idleMinutes.length - 1
          ? { contact_id: 'chris', channel: 'warm-chan' }
          : { contact_id: 'alice', channel: 'telegram' });
        const pane = manager.leaseStore.findByConversation(manager.poolId, conv)!;
        manager.leaseStore.touch(manager.poolId, pane.pane_id, new Date(Date.now() - mins * MIN));
      }
      made.paneLauncher.release.mockClear();
      return made;
    }
    const stateOf = (m: PoolManager, conv: string) => m.leaseStore.findByConversation(m.poolId, conv)?.state ?? 'released';

    it('releases only panes ranked past the soft cap that are idle past over_cap_idle_ms, through on_evict', async () => {
      // Ranked by recency: c1 (1 min), c2 (5), c3 (20), c4 (40); cap 2, default over_cap_idle_ms 15 min.
      const { manager, paneLauncher } = await leasedPool([1, 5, 20, 40]);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.sweepHardIdle();
      expect(['c1', 'c2', 'c3', 'c4'].map((c) => stateOf(manager, c))).toEqual(['leased', 'leased', 'released', 'released']);
      expect(paneLauncher.release).toHaveBeenCalledTimes(2);
      expect(paneLauncher.release.mock.calls.every((c) => c[1] === 'kill')).toBe(true);
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('soft cap 2: released'));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/rank 3 of 4, idle 2\d min/);
      expect(lines[1]).toMatch(/rank 4 of 4, idle 4\d min/);
      log.mockRestore();
    });

    it('panes within the soft cap are untouched however idle they are; over-cap panes not idle long enough stay', async () => {
      // Every pane idle 60+ min except c4 (rank 4, 10 min) — ranking is by recency, so c4 ranks FIRST.
      const { manager, paneLauncher } = await leasedPool([60, 70, 80, 10], { soft_cap_panes: 3, over_cap_idle_ms: 90 * MIN });
      await manager.sweepOverSoftCap();
      expect(paneLauncher.release).not.toHaveBeenCalled();
      expect(['c1', 'c2', 'c3', 'c4'].map((c) => stateOf(manager, c))).toEqual(['leased', 'leased', 'leased', 'leased']);

      // Lower the bar: only rank 4 (c3, 80 min) is past the cap of 3.
      (manager as unknown as { cfg: CcPoolInstanceConfig }).cfg.lease.over_cap_idle_ms = 30 * MIN;
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.sweepOverSoftCap();
      expect(['c1', 'c2', 'c3', 'c4'].map((c) => stateOf(manager, c))).toEqual(['leased', 'leased', 'released', 'leased']);
      vi.restoreAllMocks();
    });

    it('is off when soft_cap_panes is unset', async () => {
      const { manager, paneLauncher } = await leasedPool([1, 50, 60, 70], {});
      await manager.sweepHardIdle();
      expect(paneLauncher.release).not.toHaveBeenCalled();
    });

    it('counts a keep_warm pane toward the ranking but never releases it', async () => {
      // c4 is warm and the most idle; cap 2. Ranks: c1, c2, c3, c4(warm).
      const { manager } = await leasedPool([1, 2, 30, 50], { soft_cap_panes: 2 }, {
        conversation_models: [{ match: { channel: 'warm-chan' }, model: 'haiku', keep_warm: true }],
      });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.sweepOverSoftCap();
      expect(['c1', 'c2', 'c3', 'c4'].map((c) => stateOf(manager, c))).toEqual(['leased', 'leased', 'released', 'leased']);

      // The warm pane holds a slot: ranked second, it pushes c3 to rank 4, past a cap of 3.
      // (Were warm panes left out of the ranking, c3 would rank 3 and be kept.)
      const again = await leasedPool([1, 30, 40, 2], { soft_cap_panes: 3 }, {
        conversation_models: [{ match: { channel: 'warm-chan' }, model: 'haiku', keep_warm: true }],
      });
      // Ranks: c1 (1), c4 warm (2), c2 (30), c3 (40) -> only c3 is past cap 3.
      await again.manager.sweepOverSoftCap();
      expect(['c1', 'c2', 'c3', 'c4'].map((c) => stateOf(again.manager, c))).toEqual(['leased', 'leased', 'released', 'leased']);
      vi.restoreAllMocks();
    });

    it('keeps a mid-turn pane (unhandled work) even when its last activity looks old', async () => {
      const { manager, paneLauncher, db } = await leasedPool([1, 5, 20, 40]);
      const c4 = manager.leaseStore.findByConversation(manager.poolId, 'c4')!;
      // Delivered after the lease started, and no turn end since: the pane is mid-turn.
      const acked = new Date(Date.parse(c4.leased_at!) + 1_000).toISOString();
      db.prepare(
        `INSERT INTO message_queue (id, created_at, updated_at, channel, topic, sender, recipient, status, payload, acked_at)
         VALUES ('m-mid', ?, ?, 'telegram', 't', 'contact:x', ?, 'delivered', '{}', ?)`,
      ).run(acked, acked, c4.agent_id, acked);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await manager.sweepOverSoftCap();
      expect(stateOf(manager, 'c4')).toBe('leased');
      expect(stateOf(manager, 'c3')).toBe('released');
      expect(paneLauncher.release).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some((c) => String(c[0]).includes(`keeping ${c4.pane_id} (rank 4 of 4) — mid-turn`))).toBe(true);
      log.mockRestore();
    });

    it('only leased rows are ranked', async () => {
      const { manager, paneLauncher } = await leasedPool([1, 5, 20, 40]);
      // c1 and c2 stop being 'leased' (draining / launching): 2 leased rows left, at the cap.
      for (const c of ['c1', 'c2']) {
        const pane = manager.leaseStore.findByConversation(manager.poolId, c)!;
        manager.leaseStore.markDraining(manager.poolId, pane.pane_id);
      }
      await manager.sweepOverSoftCap();
      expect(paneLauncher.release).not.toHaveBeenCalled();
    });
  });

  describe('conversation_models (E95)', () => {
    const CHAN = 'telegram:peggy:group:-100';
    const rule = (extra: Record<string, unknown> = {}) => ({
      match: { channel: CHAN, topic: 'thread:abc' }, model: 'haiku', keep_warm: false, ...extra,
    });
    const intercom = { contact_id: 'chris', channel: CHAN, topic: 'thread:abc' };

    it('rule matches and normalises haiku to the catalog id; other conversations unaffected', async () => {
      const { manager, paneLauncher } = makeManager({ panes: 2, model: 'claude-config-model', conversation_models: [rule()] });
      await manager.ensureStarted();
      await manager.resolveRoute('c-intercom', intercom);
      await manager.resolveRoute('c-other', { contact_id: 'chris', channel: CHAN, topic: 'general' });
      expect(paneLauncher.launch.mock.calls[0]![0].model).toBe('claude-haiku-5-5');
      expect(paneLauncher.launch.mock.calls[1]![0].model).toBe('claude-config-model');
    });

    it('contact is optional but exact when given; absent topic equals general', async () => {
      const { manager } = makeManager({
        panes: 2,
        conversation_models: [
          { match: { channel: 'c1', contact: 'contact:chris' }, model: 'haiku', keep_warm: false },
        ],
      });
      await manager.ensureStarted();
      const resolved = (manager as unknown as { resolveModelFor(c: unknown): { source: string } }).resolveModelFor;
      expect(resolved.call(manager, { contact_id: 'chris', channel: 'c1' }).source).toBe('conversation-rule');
      expect(resolved.call(manager, { contact_id: 'chris', channel: 'c1', topic: 'general' }).source).toBe('conversation-rule');
      expect(resolved.call(manager, { contact_id: 'kate', channel: 'c1' }).source).not.toBe('conversation-rule');
      expect(resolved.call(manager, { contact_id: 'chris', channel: 'c1', topic: 'thread:x' }).source).not.toBe('conversation-rule');
    });

    it('precedence: schedule model > rule > injected agent/global/pool resolver', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 2, conversation_models: [rule()] });
      const resolveModel = vi.fn(
        (s: string | null): PoolResolvedModel =>
          s ? { model: s, source: 'schedule' } : { model: 'agent-override-model', source: 'agent-override' },
      );
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true, cfg, db, busBaseUrl: 'http://x', paneLauncher, resolveModel });
      await manager.ensureStarted();
      await manager.resolveRoute('c1', intercom);
      expect(paneLauncher.launch.mock.calls[0]![0].model).toBe('claude-haiku-5-5');
      await manager.resolveRoute('c2', { ...intercom, scheduleModel: 'claude-sched' });
      expect(paneLauncher.launch.mock.calls[1]![0].model).toBe('claude-sched');
    });

    it('no flapping: repeated messages on a ruled conversation never relaunch, even against an override', async () => {
      const db = makeDb();
      const cfg = makeCfg({ panes: 1, conversation_models: [rule()] });
      const resolveModel = (): PoolResolvedModel => ({ model: 'agent-override-model', source: 'agent-override' });
      const paneLauncher = makeFakeLauncher();
      const manager = new PoolManager({ transcriptExists: () => true, cfg, db, busBaseUrl: 'http://x', paneLauncher, resolveModel });
      await manager.ensureStarted();
      await manager.resolveRoute('c1', intercom);
      paneLauncher.launch.mockClear();
      paneLauncher.release.mockClear();
      for (let i = 0; i < 3; i++) await manager.resolveRoute('c1', intercom);
      expect(paneLauncher.launch).not.toHaveBeenCalled();
      expect(paneLauncher.release).not.toHaveBeenCalled();
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c1')?.model).toBe('claude-haiku-5-5');
    });

    it('an unresolvable rule model is dropped (logged), not fatal', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { manager, paneLauncher } = makeManager({ panes: 1, model: 'cfg', conversation_models: [rule({ model: 'nonsense' })] });
      await manager.ensureStarted();
      await manager.resolveRoute('c1', intercom);
      expect(paneLauncher.launch.mock.calls[0]![0].model).toBe('cfg');
      expect(err).toHaveBeenCalled();
      err.mockRestore();
    });

    it('keep_warm: exempt from hard-idle release and from eviction', async () => {
      const { manager, paneLauncher } = makeManager({
        panes: 2,
        conversation_models: [rule({ keep_warm: true })],
        lease: { idle_evict_ms: 1000, hard_idle_ms: 1000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('c-warm', intercom);
      await manager.resolveRoute('c-b', { contact_id: 'x', channel: 'other' });
      const old = new Date(Date.now() - 60_000);
      for (const c of ['c-warm', 'c-b']) {
        manager.leaseStore.touch(manager.poolId, manager.leaseStore.findByConversation(manager.poolId, c)!.pane_id, old);
      }
      paneLauncher.release.mockClear();
      await manager.sweepHardIdle();
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c-warm')?.state).toBe('leased');
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c-b')).toBeNull();

      // Re-fill the pool, then a new conversation must evict c-b's successor, never c-warm.
      await manager.resolveRoute('c-b', { contact_id: 'x', channel: 'other' });
      for (const c of ['c-warm', 'c-b']) {
        manager.leaseStore.touch(manager.poolId, manager.leaseStore.findByConversation(manager.poolId, c)!.pane_id, old);
      }
      await manager.resolveRoute('c-new', { contact_id: 'y', channel: 'other' });
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c-warm')?.state).toBe('leased');
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c-new')).not.toBeNull();
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c-b')).toBeNull();
    });

    it('keep_warm is capped at capacity-1: a single-pane pool never goes warm', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { manager } = makeManager({
        panes: 1, max_panes: 1, conversation_models: [rule({ keep_warm: true })],
        lease: { idle_evict_ms: 1000, hard_idle_ms: 1000, park_timeout_ms: 300_000 },
      });
      await manager.ensureStarted();
      await manager.resolveRoute('c-warm', intercom);
      manager.leaseStore.touch(manager.poolId, manager.leaseStore.findByConversation(manager.poolId, 'c-warm')!.pane_id, new Date(Date.now() - 60_000));
      await manager.sweepHardIdle();
      expect(manager.leaseStore.findByConversation(manager.poolId, 'c-warm')).toBeNull();
      warn.mockRestore();
    });
  });
});
