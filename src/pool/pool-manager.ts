/**
 * S48.5 — pool manager: ties `LeaseStore` and `PaneLifecycle` together and
 * answers the one question the rest of the pipeline needs — "which concrete
 * pane agent id should this conversation be delivered to, right now?" (E48).
 *
 * See src/pool/types.ts's module doc for the agent-id prefix convention
 * (bare vs. "agent:"-prefixed) and the session-id lifecycle split this
 * module has to keep straight: `pool_leases.claude_session_id` is a
 * transient, pane-scoped cache; `sessions.claude_session_id` is the durable,
 * conversation-scoped record cc-headless also writes (see
 * src/adapters/cc-headless.ts's storeClaudeSessionId/getActiveSession).
 *
 * Architecture reminder: there is no AdapterInstance/registry.send() path
 * for agent-bound message routing in this codebase — delivery is pure
 * string-match polling convention (queue.enqueue() with
 * recipient = route.recipientId; GET /api/v1/messages/pending?agent=<bare
 * id> picks it up). This module's job is narrow and specific: given a
 * conversation, decide (and make ready) which pane's agent id should
 * receive it, and hand that id back so the caller
 * (src/pipeline/stages/pool-route-resolve.ts) can rewrite the route's
 * recipientId before fan-out enqueues. PoolManager never touches the
 * queue/enqueue machinery itself, and never talks to tmux directly — all
 * pane mechanics go through the injected `PaneLauncher` seam.
 */
import { memoryLayout, memorySettingsFor } from '../memory/layout.js';
import { usesNativeMemory } from '../memory/native.js';
import { runtimeCapabilities } from '../core/runtime-capabilities.js';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { getCcPoolInstances, type AppConfig, type CcPoolInstanceConfig } from '../config/schema.js';
import { LeaseStore } from './lease-store.js';
import { PaneLifecycle, type LaunchParams } from './pane.js';
import { createTmuxController, realTmuxExec, type TmuxController } from './tmux.js';
import { PaneWatchdog } from './watchdog.js';
import { resolveWatchdogConfig } from './watchdog-config.js';
import { IncidentStore } from './watchdog-store.js';
import { claudeTranscriptExists } from '../adapters/claude-transcript.js';
import {
  derivePaneAgentId,
  derivePaneWindowName,
  toBareAgentId,
  toPrefixedAgentId,
  type PoolLeaseRow,
} from './types.js';
import { getUnhandledSince } from './unhandled-work.js';
import { BUILTIN_MODELS, loadCatalog, resolveModelQuery, type ModelEntry } from '../models/catalog.js';
import { resolveModel as resolveModelFromStore, type ModelSource, type ResolvedModel } from '../adapters/model-override-loader.js';
import type { MessageQueue } from '../core/queue.js';
import { resolveBusToken, withBusToken } from '../core/bus-auth.js';

/**
 * E53 — where a pane launch's `--model` came from. Re-exported aliases of
 * `src/adapters/model-override-loader.ts`'s own types (that module owns the
 * canonical resolution order and priority — schedule > agent override >
 * global override > config > nothing) so callers that only import from this
 * module (tests, `PoolManagerDeps.resolveModel`'s signature) don't need a
 * second import, without this module maintaining its own duplicate union.
 */
export type PoolModelSource = ModelSource;

/** Result of resolving a pane's model for one launch/relaunch. */
export type PoolResolvedModel = ResolvedModel;

/**
 * Default resolver used when `PoolManagerDeps.resolveModel` isn't injected —
 * schedule model (if the caller passed one) wins, else `cfg.model`, else
 * nothing. Does NOT know about agent/global overrides (no `db`/`agentId`
 * passed through) — a `PoolManager` constructed directly without wiring
 * `resolveModel` (every unit test in this file, notably) gets this narrow
 * behavior. `createPoolManagers()` below — the factory `src/index.ts`
 * actually calls — wires the real, override-aware resolver instead.
 */
function defaultTranscriptExists(sessionId: string, cwd: string): boolean {
  return claudeTranscriptExists(sessionId, cwd);
}

function stripContactPrefix(id: string): string {
  return id.startsWith('contact:') ? id.slice('contact:'.length) : id;
}

function defaultResolveModel(cfgModel: string | undefined): (scheduleModel: string | null) => PoolResolvedModel {
  return (scheduleModel) => resolveModelFromStore({ scheduleModel, configModel: cfgModel });
}

/** Footer line of Claude Code's interactive permission dialog ("Esc to cancel · Tab to amend"), observed in live captures — see the E51 epic. */
export const PERMISSION_DIALOG_PATTERN = /esc to cancel/i;

/**
 * S48.7 tuning constants — not exposed via config (mirrors LAUNCH_READY_TIMEOUT_MS
 * in pane.ts, which is also a fixed constant rather than a config field).
 */
/** Default interval (ms) for start()'s recurring sweepHardIdle()+drainParked() tick. */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** `lease.over_cap_idle_ms` when unset: 15 minutes. */
export const DEFAULT_OVER_CAP_IDLE_MS = 900_000;
/** Max parked messages processed per drainParked() call, to bound one tick's work. */
const PARK_DRAIN_BATCH_SIZE = 20;
/** Tail length (lines) captured from a dead pane for reconcileLiveness()'s restart notice. */
const RECONCILE_CAPTURE_LINES = 50;

/**
 * The minimal surface `PoolManager` needs from something that can launch and
 * release a pane. `PaneLifecycle` satisfies this structurally (TypeScript
 * structural typing — no explicit `implements` needed). Exists purely as a
 * testing seam: tests inject a fake here instead of a real `PaneLifecycle`,
 * so PoolManager's own orchestration logic (lease decisions, sessions-table
 * bookkeeping, parking) is tested in isolation from tmux/claude-launch
 * mechanics, which are already covered by `pane.test.ts`.
 */
export interface PaneLauncher {
  launch(params: LaunchParams): Promise<void>;
  release(paneId: string, onEvict: 'clear' | 'kill'): Promise<void>;
  /**
   * E54 — switch the model of the live session in `paneId` by typing
   * `/model <model>` into it and answering the "Switch model?" prompt.
   * Optional: a launcher without it always uses the relaunch path.
   */
  switchModel?(paneId: string, model: string): Promise<{ status: 'switched' } | { status: 'failed'; reason: string }>;
}

export interface PoolManagerDeps {
  cfg: CcPoolInstanceConfig;
  db: Database.Database;
  busBaseUrl: string;
  /** Injectable for tests. Defaults to a real TmuxController when omitted.
   *  Resolved unconditionally — even when `paneLauncher` is also given —
   *  and kept as its own field on `PoolManager`: `reconcileLiveness()`
   *  (S48.7) needs `paneAlive()`/`capturePane()` directly, and
   *  `PaneLauncher`'s own narrow interface only exposes `launch()`/
   *  `release()`. When `paneLauncher` is NOT injected, this same instance
   *  is also the one wired into the internally-constructed `PaneLifecycle`. */
  tmux?: TmuxController;
  /** Injectable for tests — defaults to constructing a real `PaneLifecycle`
   *  wired to `tmux`/`busBaseUrl`/`cfg`. */
  paneLauncher?: PaneLauncher;
  scratchDir?: string;
  /**
   * Message queue, used by `drainParked()` (S48.7) to dequeue/ack/enqueue/
   * dead-letter parked messages. Optional — rather than required — purely
   * so `createPoolManagers()`'s existing signature/behavior stays untouched
   * by this story: a `PoolManager` built without one still works for
   * `resolveRoute()`/`reconcileLiveness()`/`sweepHardIdle()`; `drainParked()`
   * just logs and no-ops. A later story (the same one that wires
   * `PoolManager` into index.ts's runtime) should thread a real queue
   * through `createPoolManagers()`.
   */
  queue?: MessageQueue;
  /** Injectable fetch for tests — defaults to global fetch. Used by
   *  `notifySystem()` to POST the `channel: 'system'` restart/parked notice
   *  to `busBaseUrl + '/api/v1/inbound'`. Mirrors pane.ts's
   *  `PaneLifecycleDeps.fetchFn` convention. */
  fetchFn?: typeof fetch;
  /**
   * `bus.auth_token`, when set. Every bus request this manager (and the
   * `PaneLifecycle` it builds) makes carries it as `X-Bus-Token`, and new pane
   * windows get it as `AGENTBUS_BUS_TOKEN`.
   */
  busToken?: string;
  /**
   * E67 — the pool's memory dir when it loads memory natively. Every pane
   * launch passes it to `claude` as `--settings {"autoMemoryDirectory":…}`.
   */
  autoMemoryDir?: string;
  /** Override for the recurring `sweepHardIdle()`+`drainParked()` interval
   *  `start()` schedules. Defaults to `DEFAULT_SWEEP_INTERVAL_MS` (60s). */
  sweepIntervalMs?: number;
  /** Injectable for tests — defaults to a `PaneWatchdog` built from `cfg.watchdog`. */
  watchdog?: PaneWatchdog;
  /**
   * E53 — resolves the model to launch/relaunch a pane with, from the
   * schedule model carried on the envelope (see `resolveRoute()`'s
   * `promptContext.scheduleModel`). Optional: when omitted, `PoolManager`
   * falls back to `defaultResolveModel(cfg.model)` — schedule model, else
   * `cfg.model`, else nothing (source `'cli-default'`). That default does
   * NOT apply agent- or global-scoped overrides (it calls the loader's
   * `resolveModel()` with no `db`/`agentId`, which skips the override
   * lookup entirely — see that function's own doc comment).
   *
   * `createPoolManagers()` below — the factory `src/index.ts` actually
   * calls — wires the real, override-aware resolver: `db` +
   * `agentId: toPrefixedAgentId(cfg.agent_id)` + `configModel: cfg.model`
   * passed through to `src/adapters/model-override-loader.ts`'s
   * `resolveModel()`, so `agent:<pool agent_id>` and global overrides
   * (`model_overrides`, migration 021) take effect. Only a `PoolManager`
   * built directly via `new PoolManager(...)` — every unit test in this
   * file — gets the narrower default above instead.
   */
  resolveModel?: (scheduleModel: string | null) => PoolResolvedModel;
  /**
   * E95 — catalog used to normalise `cfg.conversation_models[].model`
   * (`haiku` -> concrete id) exactly as `/model` does. Defaults to the
   * built-in catalog; `createPoolManagers()` passes the config-extended one.
   */
  modelCatalog?: ModelEntry[];
  /**
   * Whether Claude has a resumable transcript for `sessionId` under `cwd`.
   * Defaults to checking `~/.claude/projects/<cwd-slug>/<id>.jsonl`; tests
   * inject a stub.
   */
  transcriptExists?: (sessionId: string, cwd: string) => boolean;
}

/**
 * Row shape read back from `sessions`. Mirrors (does not import)
 * `getActiveSession()`'s query in src/adapters/cc-headless.ts, trimmed to
 * the two columns this module needs.
 */
interface ActiveSessionRow {
  id: string;
  claude_session_id: string | null;
}

/** Per-message context `resolveRoute()` needs to launch a pane. */
export interface PoolPromptContext {
  contact_id: string;
  channel: string;
  topic?: string;
  scheduleModel?: string | null;
  /** True for scheduler-fired (background) messages — suppresses the "One moment" placeholder. */
  background?: boolean;
}

/**
 * E66 — called before a leased pane is released from its conversation, so
 * journaling can evaluate the conversation (`evict` / `release` triggers).
 * Hard-idle release (`release`) awaits it: the bus's hook waits for the
 * journal run (bounded by the journaling timeout) before the pane is
 * cleared or killed. LRU eviction (`evict`) does not wait (post-E66
 * decision): the hook is called and the pane is released at once; the
 * journal runs in the background from the transcript on disk. Must not
 * throw; a rejection is logged and the release proceeds.
 */
export type PoolReleaseHook = (event: {
  reason: 'evict' | 'release';
  poolAgentId: string;
  paneId: string;
  /** Prefixed pane agent id, e.g. "agent:peggy-pool-2". */
  paneAgentId: string;
  conversationId: string;
  claudeSessionId: string | null;
}) => Promise<void> | void;

export class PoolManager {
  /** = cfg.agent_id (bare) — validated unique across instances already by getCcPoolInstances. */
  readonly poolId: string;
  readonly leaseStore: LeaseStore;
  /** E52 stall detector; started/stopped with the manager. */
  readonly watchdog: PaneWatchdog;

  private readonly cfg: CcPoolInstanceConfig;
  private readonly db: Database.Database;
  private releaseHook: PoolReleaseHook | undefined;
  private readonly paneLauncher: PaneLauncher;
  private readonly tmux: TmuxController;
  /** Pane ids `shrinkToCap()` has marked 'draining' and is removing. */
  private readonly pruning = new Set<string>();
  private readonly busBaseUrl: string;
  private readonly queue: MessageQueue | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly sweepIntervalMs: number;
  /** E53 — see `PoolManagerDeps.resolveModel`'s doc comment. */
  /**
   * E53 — the wired resolver (`PoolManagerDeps.resolveModel`, or the default
   * fallback). Public (not `private`) so tests can assert what a
   * `PoolManager` actually resolves — in particular, that `createPoolManagers()`'s
   * wiring reaches an agent/global override — without needing a full launch.
   */
  readonly resolveModelFn: (scheduleModel: string | null) => PoolResolvedModel;
  private readonly transcriptExistsFn: (sessionId: string, cwd: string) => boolean;
  /**
   * E53 (follow-up fix, round 2) — the in-flight release-then-launch
   * operation per pane, keyed by `pane_id`. Set by `trackPaneOperation()`
   * SYNCHRONOUSLY, right when a pane is claimed (before its release, if
   * any, or its launch ever runs — see that method's doc comment for why
   * round 1 of this fix, which only tracked the launch call itself, still
   * had a gap), cleared once the whole operation settles. A concurrent
   * `resolveRoute()` call that finds a pane's row already `launching` awaits
   * this (via `awaitInFlightThenResolve()`) instead of racing ahead of it —
   * enqueuing a message before an in-flight release/relaunch has actually
   * landed risks the OLD, still-alive Claude session acking it right before
   * it dies (or, for `on_evict: clear`, a session that's about to be handed
   * to a different conversation entirely). Entries never reject (see
   * `trackPaneOperation()`) — a waiter doesn't need its own try/catch.
   */
  private readonly inFlightLaunches = new Map<string, Promise<void>>();
  /** conversationIds already notified about a parked-timeout dead-letter, so
   *  drainParked() sends at most one notice per conversation. In-memory
   *  only — resets on process restart — and entries are never pruned (a
   *  conversation that later resolves and re-exhausts the pool will not be
   *  notified again for the remainder of this process's life). Documented
   *  tradeoff, not an oversight — see this story's report. */
  private readonly notifiedParkTimeout = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** E95 — `cfg.conversation_models` with models normalised; invalid rules dropped (logged). */
  private readonly conversationRules: Array<{
    channel: string; topic: string; contact: string | undefined; model: string; keepWarm: boolean;
  }>;
  /** E95 — conversationIds seated by a keep_warm rule in this process; exempt from eviction/hard-idle release. */
  private readonly warmConversationIds = new Set<string>();

  constructor(deps: PoolManagerDeps) {
    this.cfg = deps.cfg;
    const catalog = deps.modelCatalog ?? BUILTIN_MODELS;
    this.conversationRules = [];
    for (const r of deps.cfg.conversation_models ?? []) {
      const q = resolveModelQuery(r.model, catalog);
      if (!q.ok) {
        console.error(
          `[pool:${deps.cfg.agent_id}] conversation_models rule for ${r.match.channel}/${r.match.topic ?? 'general'} ` +
            `ignored — ${q.message}`,
        );
        continue;
      }
      this.conversationRules.push({
        channel: r.match.channel,
        topic: r.match.topic || 'general',
        contact: r.match.contact ? stripContactPrefix(r.match.contact) : undefined,
        model: q.entry.id,
        keepWarm: r.keep_warm ?? false,
      });
    }
    this.db = deps.db;
    this.poolId = deps.cfg.agent_id;
    this.leaseStore = new LeaseStore(deps.db);
    this.busBaseUrl = deps.busBaseUrl;
    this.queue = deps.queue;
    this.fetchFn = withBusToken(deps.busBaseUrl, deps.busToken || undefined, deps.fetchFn);
    this.sweepIntervalMs = deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.resolveModelFn = deps.resolveModel ?? defaultResolveModel(deps.cfg.model);
    this.transcriptExistsFn = deps.transcriptExists ?? defaultTranscriptExists;

    // E53 S53.4 — startup warning: no pane launch should silently depend on
    // ~/.claude/settings.json for its model. Logged once, at construction,
    // rather than per-launch, so it doesn't repeat every time a pane is
    // (re)launched.
    if (!deps.cfg.model) {
      console.warn(
        `[pool:${this.poolId}] No 'model' configured for this pool — panes with no schedule/override model will ` +
          `fall back to whatever model is set in ~/.claude/settings.json, which any interactive '/model' typed in ` +
          `ANY Claude session (this pool's or otherwise) rewrites. Set adapters.cc-pool.<name>.model to pin it.`,
      );
    }

    // Resolved unconditionally (even when paneLauncher is injected) so
    // reconcileLiveness() always has a TmuxController to call
    // paneAlive()/capturePane() on directly — see PoolManagerDeps.tmux's own
    // doc comment for the full rationale.
    this.tmux = deps.tmux ?? createTmuxController(realTmuxExec);

    if (deps.paneLauncher) {
      this.paneLauncher = deps.paneLauncher;
    } else {
      // Shared-by-default scratch dir is safe across multiple pool
      // instances: every file PaneLifecycle writes into it is named with a
      // fresh randomUUID() (see pane.ts/mcp-config.ts), so no two pools (or
      // two panes within one pool) can collide on a filename.
      this.paneLauncher = new PaneLifecycle({
        tmux: this.tmux,
        busBaseUrl: deps.busBaseUrl,
        cfg: deps.cfg,
        ...(deps.busToken ? { busToken: deps.busToken } : {}),
        ...(deps.autoMemoryDir ? { autoMemoryDir: deps.autoMemoryDir } : {}),
        scratchDir: deps.scratchDir ?? join(tmpdir(), 'agentbus-pool-scratch'),
      });
    }

    this.watchdog =
      deps.watchdog ??
      new PaneWatchdog({
        poolId: this.poolId,
        leaseStore: this.leaseStore,
        tmux: this.tmux,
        db: deps.db,
        incidentStore: new IncidentStore(deps.db),
        cfg: resolveWatchdogConfig(deps.cfg.watchdog),
      });
  }

  /** E66 — install the journaling release hook (see `PoolReleaseHook`). */
  setReleaseHook(hook: PoolReleaseHook | undefined): void {
    this.releaseHook = hook;
  }

  private async beforeRelease(event: Parameters<PoolReleaseHook>[0]): Promise<void> {
    if (!this.releaseHook) return;
    try {
      await this.releaseHook(event);
    } catch (err) {
      console.error(`[pool:${this.poolId}] release hook failed for ${event.paneId} (${event.reason}):`, err);
    }
  }

  /**
   * Idempotent cold-start: for each of `cfg.panes` pane slots (1-based index
   * 1..panes), derive its pane id (`${cfg.tmux_session}:${derivePaneWindowName(i)}`)
   * and its own concrete agent id
   * (`toPrefixedAgentId(derivePaneAgentId(cfg.agent_id, i))`), then seed a
   * `free` `pool_leases` row for each via `leaseStore.seedPanes()` — a no-op
   * for any pane that already has a row (any state), so calling this more
   * than once never duplicates or resets rows.
   *
   * Deliberately does NOT talk to tmux, directly or via `paneLauncher`, and
   * does NOT launch `claude` in any pane: `PaneLauncher` only exposes
   * `launch()` (which launches a live Claude session, not just a bare
   * window) and `release()` — there is no "create an empty window"
   * primitive to call here even if this method wanted one. The tmux window
   * and the `claude` process for a given pane are both created lazily,
   * together, the first time `resolveRoute()` claims that pane for a
   * conversation (via `PaneLifecycle.launch()`'s own `ensureWindowExists()`
   * step). This method's only job is making sure `pool_leases` has a row
   * for `acquire()` to find.
   *
   * (A later story, S48.7, hardens this for a warm restart where
   * windows/claude processes already exist — this only handles the
   * cold-start/nothing-exists-yet case. No reconciliation beyond "seed rows
   * for the panes list, idempotently.")
   */
  async ensureStarted(): Promise<void> {
    const panes: Array<{ paneId: string; agentId: string }> = [];
    for (let i = 1; i <= this.cfg.panes; i++) {
      panes.push({
        paneId: `${this.cfg.tmux_session}:${derivePaneWindowName(i)}`,
        agentId: toPrefixedAgentId(derivePaneAgentId(this.cfg.agent_id, i)),
      });
    }
    this.leaseStore.seedPanes(this.poolId, panes);
    await this.shrinkToCap(new Set(panes.map((p) => p.paneId)));
  }

  /**
   * Gives back capacity when a `growth: dynamic` pool's `max_panes` has been
   * lowered: `pool_leases` rows otherwise never shrink, and `acquire()`
   * claims any `free` row before it considers the cap, so a pool that once
   * grew to 9 rows would keep using 9 panes under `max_panes: 5`.
   *
   * Removes `free` rows (highest `grow-N` first, never the seeded
   * `1..panes` slots) until the pool has at most `max_panes` rows, killing
   * each one's tmux window if it has one. `leased`/`launching`/`draining`
   * rows are never touched; if they alone exceed the cap they are pruned on
   * a later pass, once freed. Runs from `ensureStarted()` and on every sweep
   * tick (after the hard-idle sweep frees panes). Rows are marked 'draining'
   * before the kill, so nothing can claim one mid-prune, and deleted after.
   * Never throws. No-op for `growth: fixed`.
   */
  async shrinkToCap(keepPaneIds?: ReadonlySet<string>): Promise<void> {
    if (this.cfg.growth !== 'dynamic') return;
    const cap = this.cfg.max_panes ?? this.cfg.panes;
    const keep = keepPaneIds ?? this.seededPaneIds();
    let marked: PoolLeaseRow[] = [];
    try {
      marked = this.leaseStore.beginPrune(this.poolId, cap, keep);
      if (marked.length === 0) return;
      for (const row of marked) this.pruning.add(row.pane_id);
      const killed: string[] = [];
      for (const row of marked) {
        try {
          await this.tmux.killWindow(row.pane_id); // a missing window counts as killed
          killed.push(row.pane_id);
        } catch (err) {
          // Keep the row (back to 'free') rather than orphan a live window; a later pass retries.
          console.error(`[pool:${this.poolId}] shrinkToCap: killWindow failed for ${row.pane_id}; keeping it for now:`, err);
          if (this.leaseStore.findByPane(this.poolId, row.pane_id)?.state === 'draining') {
            this.leaseStore.release(this.poolId, row.pane_id);
          }
        }
      }
      const deleted = new Set(this.leaseStore.deletePruned(this.poolId, killed));
      const remaining = this.leaseStore.list(this.poolId).length;
      console.log(
        `[pool:${this.poolId}] max_panes=${cap}: pruned ${deleted.size} free pane(s) ` +
          `[${marked.filter((r) => deleted.has(r.pane_id)).map((r) => `${r.pane_id} (${r.agent_id})`).join(', ')}]; ` +
          `${remaining} row(s) left`,
      );
    } catch (err) {
      console.error(`[pool:${this.poolId}] shrinkToCap failed:`, err);
    } finally {
      for (const row of marked) this.pruning.delete(row.pane_id);
    }
  }

  /** The pane ids `ensureStarted()` seeds (`1..panes`). */
  private seededPaneIds(): Set<string> {
    const ids = new Set<string>();
    for (let i = 1; i <= this.cfg.panes; i++) ids.add(`${this.cfg.tmux_session}:${derivePaneWindowName(i)}`);
    return ids;
  }

  /**
   * THE core method — called once per inbound envelope by
   * `src/pipeline/stages/pool-route-resolve.ts`. Returns the concrete
   * `agent:...`-prefixed recipientId the caller should rewrite
   * `route.recipientId` to. NEVER throws — every failure path degrades to
   * the parked-bucket id rather than propagating, since this runs inline in
   * inbound message processing and must not take down the pipeline. The
   * outer try/catch is a defensive backstop beyond the specific failure
   * paths handled below (e.g. an unexpected DB error) — it should not
   * normally trigger.
   */
  async resolveRoute(
    conversationId: string,
    promptContext: PoolPromptContext,
  ): Promise<string> {
    try {
      this.noteWarmth(conversationId, promptContext);
      const result = this.leaseStore.acquire(this.poolId, conversationId, {
        poolAgentId: this.cfg.agent_id,
        panes: this.cfg.panes,
        maxPanes: this.cfg.max_panes ?? this.cfg.panes,
        growth: this.cfg.growth,
        idleEvictMs: this.cfg.lease.idle_evict_ms,
        protectedConversationIds: this.warmConversationIds,
      });

      if (result.kind === 'reuse') {
        // acquire()'s own reuse branch already bumps last_activity_at in the
        // same transaction (verified by reading lease-store.ts directly) —
        // no separate touch() call needed here.
        //
        // E53 S53.5 concurrency fix: `acquire()`'s reuse query also matches
        // a row already 'launching' (a fresh bound/grow/evict launch OR a
        // model-switch relaunch already in flight for this exact
        // conversation — see LeaseStore.beginRelaunch()'s doc comment).
        // Returning this pane's agent id immediately here would be racy: the
        // caller enqueues the inbound message right after this call returns,
        // and if this is a relaunch in flight, the OLD Claude session is
        // still alive until `paneLauncher.release(..., 'kill')` actually
        // completes — it could ack the message into a session that's about
        // to be killed, silently losing it. Wait for the in-flight
        // launch/relaunch to actually finish (never throws — see
        // `awaitInFlightThenResolve()`), then re-read the row fresh.
        if (result.lease.state === 'launching') {
          return this.awaitInFlightThenResolve(result.lease.pane_id, conversationId);
        }
        return this.handleReuse(conversationId, result.lease, promptContext);
      }

      if (result.kind === 'exhausted') {
        return this.parkedRecipientId();
      }

      // bound | grow | evict: launch/resume Claude in the claimed pane. The
      // DB-side claim already happened atomically inside acquire() — 'evict'
      // still needs its displaced occupant released first, but that release
      // (and the launch that follows) now runs INSIDE trackPaneOperation()
      // below, not out here before it — see that call's own comment for why
      // (the bug this follow-up fixes).
      const lease = result.lease;

      const priorRow = this.getActiveSessionRow(conversationId);
      const { sessionId, resume } = this.pickSession(priorRow?.claude_session_id ?? null);

      // E53 S53.4 — resolve BEFORE launching, so the very first launch of a
      // pane already carries the right --model (never a plain cfg.model
      // read inside pane.ts anymore — see LaunchParams.model's doc comment).
      const resolved = this.resolveModelFor(promptContext);

      // Every non-reuse outcome (bound/grow/evict) is about to block on a
      // real launch — the ack handshake + readiness poll below can take
      // several seconds, up to the 30s launch timeout. Fire a "One moment"
      // placeholder now, before that wait, so the user sees something
      // immediately instead of silence; the pane's own tool-status hook (or
      // its final reply, if no tool calls happen) then replaces it once real
      // activity starts. Fire-and-forget — must never add to launch latency.
      if (!promptContext.background) {
        this.notifyColdStart(promptContext.channel, promptContext.contact_id, promptContext.topic);
      }

      // E53 (follow-up fix, round 2) — trackPaneOperation() registers this
      // pane's in-flight entry SYNCHRONOUSLY, right now, before the 'evict'
      // release below (or the launch after it) ever runs — see that
      // method's doc comment for why the entry must cover release too, not
      // just the launch call `runTrackedLaunch()` makes.
      // Post-E66 decision — eviction does not wait for the displaced
      // conversation's journal run: acquire() has already moved the lease,
      // so the live agent can't journal it anyway. The release hook fires
      // the `evict` trigger and the journal runs in the background from the
      // transcript on disk (cc-headless --fork-session, script), while the
      // pane is released and relaunched right away.
      const operation = this.trackPaneOperation(lease.pane_id, async () => {
        if (result.kind === 'evict') {
          void this.beforeRelease({
            reason: 'evict', poolAgentId: toPrefixedAgentId(this.cfg.agent_id), paneId: lease.pane_id,
            paneAgentId: lease.agent_id, conversationId: result.evicted.conversationId,
            claudeSessionId: result.evicted.claudeSessionId,
          });
          // A failed /clear or kill on the displaced occupant must not block
          // seating the new conversation.
          try {
            await this.paneLauncher.release(lease.pane_id, this.cfg.on_evict);
          } catch (err) {
            console.error(
              `[pool:${this.poolId}] Failed to release evicted pane ${lease.pane_id} ` +
                `(on_evict=${this.cfg.on_evict}) — proceeding to seat the new conversation anyway:`,
              err,
            );
          }
        }
        return this.runTrackedLaunch(
          lease.pane_id,
          {
            paneId: lease.pane_id,
            paneAgentId: toBareAgentId(lease.agent_id),
            promptContext,
            sessionId,
            resume,
            model: resolved.model,
            ensureWindow: {
              cwd: this.cfg.working_dir ?? process.cwd(),
              env: this.cfg.pane_env,
            },
          },
          resolved,
        );
      });

      const launched = await operation;
      if (!launched) {
        console.error(
          `[pool:${this.poolId}] Pane launch failed for ${lease.pane_id} — parking conversation ${conversationId}`,
        );
        return this.parkedRecipientId();
      }

      this.persistSessionId(conversationId, priorRow, sessionId);

      return lease.agent_id;
    } catch (err) {
      console.error(
        `[pool:${this.poolId}] resolveRoute failed unexpectedly for conversation ${conversationId} — parking:`,
        err,
      );
      return this.parkedRecipientId();
    }
  }

  /**
   * S51.4 (E51) — resolve a pending interactive-approval request against
   * THIS pool by sending the mapped keystroke into agentId's CURRENT lease.
   * Re-resolves the lease at answer time (not cached from when the request
   * was raised) — the one thing the Sep 20 partial turn-ended fix didn't do
   * for the mid-turn lease-reassignment case, and exactly the bug this epic
   * exists to close (see the epic's Risks section).
   *
   * `approve` sends `Enter` (accepts the pre-highlighted default option,
   * observed to be the least-destructive "Yes" in both real dialog
   * instances this epic's keystroke mapping is based on); `deny` sends
   * `Escape` (the dialog's own documented cancel key).
   *
   * Returns `'resolved'` after sending the keystroke, or `'stale'` (no
   * keystroke sent) when: no lease row exists for `agentId` in this pool,
   * the row isn't currently `leased`, (`expectedConversationId` given) the
   * lease has moved on to a different conversation since the request was
   * raised, or the pane no longer shows a permission dialog — someone
   * already answered it at the terminal, or the turn moved on. That last
   * check matters because `Escape` sent to a pane that is NOT at a dialog
   * interrupts its live turn, and `Enter` would submit whatever is in its
   * input box.
   */
  async resolveApproval(
    agentId: string,
    expectedConversationId: string | null,
    decision: 'approve' | 'deny',
  ): Promise<{ result: 'resolved'; key: string } | { result: 'stale'; reason: string }> {
    const leaseRow = this.leaseStore.findByAgent(this.poolId, toPrefixedAgentId(agentId));
    if (!leaseRow || leaseRow.state !== 'leased') return { result: 'stale', reason: 'pane is no longer leased' };
    if (expectedConversationId && leaseRow.conversation_id !== expectedConversationId) {
      return { result: 'stale', reason: 'pane lease moved to another conversation' };
    }

    const screen = await this.tmux.capturePane(leaseRow.pane_id, 30);
    if (!PERMISSION_DIALOG_PATTERN.test(screen)) {
      return { result: 'stale', reason: 'no permission dialog showing in the pane' };
    }

    const key = decision === 'approve' ? 'Enter' : 'Escape';
    await this.tmux.sendKeys(leaseRow.pane_id, key);
    return { result: 'resolved', key };
  }

  /**
   * `toPrefixedAgentId(`${cfg.agent_id}__parked`)` — the synthetic recipient
   * id nothing ever polls. A later story's sweep timer drains it by
   * dequeuing from this id and retrying `resolveRoute`. Exposed as a method
   * (not a stored field) so it's trivially derivable by other modules
   * without holding a `PoolManager` reference — pure function of `cfg`.
   */
  parkedRecipientId(): string {
    return toPrefixedAgentId(`${this.cfg.agent_id}__parked`);
  }

  /**
   * E53 S53.5 — the `reuse` half of model resolution. Called for every
   * message on a conversation whose pane is already leased (or already
   * `launching` — see `LeaseStore.acquire()`'s reuse query). Decision D2
   * ("apply at once"): if the resolved model differs from what the pane's
   * session was last launched with, and the pane is between turns (no
   * unhandled work — E52's `getUnhandledSince`), relaunch it in place
   * (`Ctrl-C`/kill, then `--resume` on the SAME Claude session id with the
   * NEW `--model`) before handing the message off. A turn in flight is never
   * interrupted — the switch is deferred to the pane's next `reuse` call.
   *
   * `lease.model === null` is treated as "unknown", not "no model": a
   * defined resolved model always counts as a mismatch against it (covers a
   * lease created before migration 023, or a pane launched before this
   * story). `resolved.model === undefined` (no schedule model, no pool
   * `cfg.model` — `cli-default`) never triggers a switch either way; there
   * is nothing to pin it to.
   *
   * Concurrency: `LeaseStore.beginRelaunch()` atomically claims the row
   * (`leased` -> `launching`, scoped to this exact `conversationId`) before
   * any tmux/launch work starts. A second concurrent call for the same
   * conversation that also decides to relaunch loses that race (returns
   * `false`) and simply returns the pane's current agent id unchanged,
   * leaving the winner's relaunch to finish — see `beginRelaunch()`'s own
   * doc comment for why this can't result in two relaunches or two panes
   * for one conversation.
   */
  /**
   * Resume `candidate` only if Claude still has its transcript on disk.
   * `claude --resume <id>` exits immediately ("No conversation found") for a
   * missing transcript, so the pane never registers and every retry fails the
   * same way. Fall back to a fresh session id instead.
   */
  private pickSession(candidate: string | null): { sessionId: string; resume: boolean } {
    if (candidate == null) return { sessionId: randomUUID(), resume: false };
    const cwd = this.cfg.working_dir ?? process.cwd();
    if (this.transcriptExistsFn(candidate, cwd)) return { sessionId: candidate, resume: true };
    console.warn(
      `[pool:${this.poolId}] No transcript for Claude session ${candidate} in ${cwd} — launching a fresh session instead of --resume`,
    );
    return { sessionId: randomUUID(), resume: false };
  }

  /** Most recent launch failure message per pane, for `applyModelNow()` to report. */
  private readonly lastLaunchError = new Map<string, string>();

  /**
   * E54 `/model` — apply the conversation's resolved model to its live pane
   * right now, instead of at the next message. Prefers keeping the session:
   * types `/model <id>` into the idle pane and answers the "Switch model?"
   * prompt with the key `1` (`PaneLifecycle.switchModelInPane`). If that is
   * unavailable or fails, falls back to the `handleReuse()` relaunch (kill,
   * then `--resume` on the same Claude session with the new `--model`).
   * A pane with a turn in flight is never typed into. Never throws.
   *
   * - `no-pane`: nothing holds a live pane for this conversation; the next
   *   message launches on the new model anyway.
   * - `unchanged`: the pane already runs the resolved model (or none resolves).
   * - `deferred`: a turn is in flight; the switch happens on the next message.
   * - `switched`: relaunched and confirmed ready on the new model.
   * - `failed`: the relaunch did not complete (`reason` says why); the pane was
   *   marked dead and the next message acquires a fresh one on the new model.
   */
  async applyModelNow(
    conversationId: string,
    promptContext: PoolPromptContext,
  ): Promise<
    | { status: 'no-pane' | 'unchanged' | 'deferred' }
    | { status: 'switched'; paneId: string; model: string; method: 'in-pane' | 'relaunch'; inPaneFailure?: string }
    | { status: 'failed'; paneId: string; reason: string }
  > {
    try {
      const lease = this.leaseStore.findByConversation(this.poolId, conversationId);
      if (!lease || lease.state !== 'leased') return { status: 'no-pane' };
      const resolved = this.resolveModelFor({ ...promptContext, scheduleModel: null });
      if (resolved.model === undefined || resolved.model === lease.model) return { status: 'unchanged' };
      if (getUnhandledSince(this.db, lease) !== null) return { status: 'deferred' };

      if (!this.leaseStore.beginRelaunch(this.poolId, lease.pane_id, conversationId)) return { status: 'deferred' };
      this.lastLaunchError.delete(lease.pane_id);
      let inPane: { status: 'switched' } | { status: 'failed'; reason: string } | undefined;
      const target = await this.relaunchClaimed(
        conversationId,
        lease,
        { ...promptContext, background: true },
        resolved,
        { onResult: (r) => (inPane = r) },
      );
      const after = this.leaseStore.findByPane(this.poolId, lease.pane_id);
      if (target !== this.parkedRecipientId() && after?.state === 'leased' && after.model === resolved.model) {
        return {
          status: 'switched',
          paneId: lease.pane_id,
          model: resolved.model,
          method: inPane?.status === 'switched' ? 'in-pane' : 'relaunch',
          ...(inPane?.status === 'failed' ? { inPaneFailure: inPane.reason } : {}),
        };
      }
      return {
        status: 'failed',
        paneId: lease.pane_id,
        reason: this.lastLaunchError.get(lease.pane_id) ?? 'the pane did not come back on the new model',
      };
    } catch (err) {
      return { status: 'failed', paneId: '', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** E95 — first `conversation_models` rule matching this message, if any. */
  private matchConversationRule(ctx: PoolPromptContext) {
    const topic = ctx.topic || 'general';
    const contact = stripContactPrefix(ctx.contact_id);
    return this.conversationRules.find(
      (r) => r.channel === ctx.channel && r.topic === topic && (r.contact === undefined || r.contact === contact),
    );
  }

  /**
   * E95 — the model for this message: schedule model, else a matching
   * conversation rule, else the agent/global/pool chain (`resolveModelFn`).
   * Deterministic in (channel, topic, contact), so a rule-matched conversation
   * resolves the same model on every message and never flaps on reuse.
   */
  private resolveModelFor(ctx: PoolPromptContext): PoolResolvedModel {
    const sched = ctx.scheduleModel && ctx.scheduleModel.trim().length > 0 ? ctx.scheduleModel : null;
    if (!sched) {
      const rule = this.matchConversationRule(ctx);
      if (rule) return { model: rule.model, source: 'conversation-rule' };
    }
    return this.resolveModelFn(sched);
  }

  /**
   * E95 keep_warm — mark the conversation warm when its rule asks for it, up
   * to (capacity - 1) warm conversations so at least one pane stays
   * claimable by everyone else.
   */
  private noteWarmth(conversationId: string, ctx: PoolPromptContext): void {
    if (this.warmConversationIds.has(conversationId)) return;
    if (!this.matchConversationRule(ctx)?.keepWarm) return;
    const capacity = this.cfg.growth === 'dynamic' ? (this.cfg.max_panes ?? this.cfg.panes) : this.cfg.panes;
    if (this.warmConversationIds.size >= capacity - 1) {
      console.warn(
        `[pool:${this.poolId}] keep_warm ignored for ${conversationId}: warm panes are capped at capacity-1 (${capacity - 1})`,
      );
      return;
    }
    this.warmConversationIds.add(conversationId);
  }

  private async handleReuse(
    conversationId: string,
    lease: PoolLeaseRow,
    promptContext: PoolPromptContext,
  ): Promise<string> {
    const resolved = this.resolveModelFor(promptContext);
    const mismatch = resolved.model !== undefined && resolved.model !== lease.model;
    if (!mismatch) return lease.agent_id;

    const unhandledSince = getUnhandledSince(this.db, lease);
    if (unhandledSince !== null) {
      console.log(
        `[pool:${this.poolId}] Model switch to "${resolved.model}" (source=${resolved.source}) for ${lease.pane_id} ` +
          `deferred — a turn is still in flight (unhandled work since ${unhandledSince})`,
      );
      return lease.agent_id;
    }

    const claimed = this.leaseStore.beginRelaunch(this.poolId, lease.pane_id, conversationId);
    if (!claimed) {
      // Lost the race to another concurrent resolveRoute() call for this
      // same conversation — its relaunch (or its own initial launch, if this
      // was actually racing a brand-new conversation's first message) is
      // already in flight. Follow-up fix: don't just return the pane id —
      // the winner's `release(..., 'kill')` may not have completed yet, so
      // the OLD Claude session could still be alive to ack a message this
      // caller's caller is about to enqueue, right before it's killed. Wait
      // for the in-flight operation to actually finish, then re-read.
      return this.awaitInFlightThenResolve(lease.pane_id, conversationId);
    }

    return this.relaunchClaimed(conversationId, lease, promptContext, resolved);
  }

  /**
   * The post-claim half of a model switch: `beginRelaunch()` already moved the
   * row to `launching`. With `tryInPane`, first attempts the in-session switch
   * (E54); only if that is absent or fails does it kill and `--resume` the
   * pane on the new `--model`.
   */
  private async relaunchClaimed(
    conversationId: string,
    lease: PoolLeaseRow,
    promptContext: PoolPromptContext,
    resolved: PoolResolvedModel,
    tryInPane?: { onResult: (r: { status: 'switched' } | { status: 'failed'; reason: string }) => void },
  ): Promise<string> {
    // Bad-resume-id fix: `lease.claude_session_id` is the pane's transient
    // cache and is normally set (this is a relaunch of an already-`leased`
    // pane), but don't trust that alone — fall back to the durable
    // `sessions.claude_session_id` for this conversation, and if NEITHER has
    // one, this is a session that was never actually established (shouldn't
    // normally happen for a `leased` pane, but `--resume <random-uuid>`
    // fails outright, so launch fresh rather than gamble). Mirrors
    // resolveRoute()'s own bound-path priorRow/resume logic exactly.
    const priorRow = this.getActiveSessionRow(conversationId);
    const { sessionId, resume } = this.pickSession(lease.claude_session_id ?? priorRow?.claude_session_id ?? null);

    if (!promptContext.background) {
      this.notifyColdStart(promptContext.channel, promptContext.contact_id, promptContext.topic);
    }

    // E53 (follow-up fix, round 2) — trackPaneOperation() registers this
    // pane's in-flight entry SYNCHRONOUSLY, right after beginRelaunch()
    // claimed the row above, before the release below (or the launch after
    // it) ever runs. The danger window this closes: the OLD Claude session
    // is alive until `release(..., 'kill')` actually completes — a
    // concurrent resolveRoute() call that saw no map entry during exactly
    // that window would previously return this pane's id immediately, and
    // the caller could enqueue a message the dying session acks and loses.
    const launched = await this.trackPaneOperation(lease.pane_id, async () => {
      if (tryInPane && resolved.model !== undefined && this.paneLauncher.switchModel) {
        let result: { status: 'switched' } | { status: 'failed'; reason: string };
        try {
          result = await this.paneLauncher.switchModel(lease.pane_id, resolved.model);
        } catch (err) {
          result = { status: 'failed', reason: err instanceof Error ? err.message : String(err) };
        }
        tryInPane.onResult(result);
        if (result.status === 'switched') {
          this.leaseStore.confirmReady(this.poolId, lease.pane_id);
          this.leaseStore.setModel(this.poolId, lease.pane_id, resolved.model);
          console.log(`[pool:${this.poolId}] ${lease.pane_id} switched in place to model=${resolved.model} (source=${resolved.source})`);
          return true;
        }
        console.warn(
          `[pool:${this.poolId}] In-pane model switch failed for ${lease.pane_id} (${result.reason}) — falling back to a relaunch`,
        );
      }
      try {
        await this.paneLauncher.release(lease.pane_id, 'kill');
      } catch (err) {
        // Mirrors resolveRoute()'s evict-path tolerance: a failed release
        // must not block seating the relaunch — the DB-side claim already
        // happened.
        console.error(
          `[pool:${this.poolId}] Failed to release pane ${lease.pane_id} for a model-switch relaunch — ` +
            `proceeding to launch anyway:`,
          err,
        );
      }
      return this.runTrackedLaunch(
        lease.pane_id,
        {
          paneId: lease.pane_id,
          paneAgentId: toBareAgentId(lease.agent_id),
          promptContext,
          sessionId,
          resume,
          model: resolved.model,
          ensureWindow: {
            cwd: this.cfg.working_dir ?? process.cwd(),
            env: this.cfg.pane_env,
          },
        },
        resolved,
      );
    });
    if (!launched) {
      console.error(
        `[pool:${this.poolId}] Model-switch relaunch failed for ${lease.pane_id} — parking conversation ${conversationId}`,
      );
      return this.parkedRecipientId();
    }

    this.persistSessionId(conversationId, priorRow, sessionId);

    return lease.agent_id;
  }

  /**
   * E53 (follow-up fix, round 2) — the concurrency guard's registration
   * point. Creates a deferred promise and stores it in `inFlightLaunches`
   * under `paneId` SYNCHRONOUSLY — before `fn` (or anything inside it) ever
   * runs, let alone awaits — then runs `fn`, resolving the deferred (and
   * clearing the map entry) once `fn` settles, success or failure.
   *
   * This must wrap the ENTIRE release-then-launch sequence for a claimed
   * pane (`resolveRoute()`'s bound/grow/evict path, and `handleReuse()`'s
   * relaunch path), not just the launch call — round 1 of this fix tracked
   * only `paneLauncher.launch()` (inside the old `runTrackedLaunch()`),
   * which left a gap: an 'evict' or a relaunch's `release()` call runs
   * BEFORE any launch attempt, and the previous occupant's Claude
   * session/cc.ts is still alive for the full duration of that release
   * (`on_evict: kill`/relaunch's `Ctrl-C`+kill, or, worse, `on_evict: clear`,
   * which never kills it at all — the process keeps running and polling
   * indefinitely). A concurrent `resolveRoute()` call landing during exactly
   * that window found no map entry yet (the old code only set one once
   * `runTrackedLaunch()` itself started), returned the pane's id
   * immediately, and the caller could enqueue a message the dying (or, for
   * `clear`, the about-to-be-repurposed) session acks and loses. Calling
   * this synchronously right after the DB claim — `acquire()` returning
   * bound/grow/evict, or `beginRelaunch()` succeeding — closes that gap:
   * there is now no synchronous gap between "row is 'launching'" and "the
   * map has an entry for it" for a waiter to land in.
   *
   * The deferred never rejects — a waiter (`awaitInFlightThenResolve()`)
   * only needs to know the operation finished, not how; `fn`'s own
   * success/failure is still returned/thrown to THIS caller normally.
   */
  private async trackPaneOperation<T>(paneId: string, fn: () => Promise<T>): Promise<T> {
    let resolveDeferred: () => void = () => {};
    const deferred = new Promise<void>((resolve) => {
      resolveDeferred = resolve;
    });
    this.inFlightLaunches.set(paneId, deferred);
    try {
      return await fn();
    } finally {
      resolveDeferred();
      // Only clear if this is still OUR entry — a guard against clobbering a
      // newer operation's tracking, though in practice `beginRelaunch()`'s
      // and `acquire()`'s atomic claims mean at most one operation is ever
      // in flight for a given pane at a time, so this should always be true.
      if (this.inFlightLaunches.get(paneId) === deferred) {
        this.inFlightLaunches.delete(paneId);
      }
    }
  }

  /**
   * E53 — runs `paneLauncher.launch()` for `params` and its success/failure
   * bookkeeping. Shared by both the fresh bound/grow/evict path and the
   * S53.5 relaunch path — the only difference between them is what `params`
   * (resume vs. fresh, which session id) and `resolved` (the model) already
   * are by the time this is called. Always invoked from inside a
   * `trackPaneOperation()` call (see that method's doc comment for why it,
   * not this one, owns the `inFlightLaunches` registration — this method no
   * longer touches that map itself).
   *
   * On success: `confirmReady()`, `setClaudeSessionId()`, `setModel()`, and
   * the `launching ... model=...` log line. On failure: `markDead()`. Session
   * bookkeeping in the `sessions` table (not `pool_leases`) is the caller's
   * job — see `persistSessionId()` — since it needs `priorRow`, which is
   * cheaper for each caller to have already looked up than to re-derive here.
   *
   * Returns `true` on success, `false` on failure (never throws — the error
   * is already logged and the pane already marked dead by the time this
   * returns `false`).
   */
  private async runTrackedLaunch(
    paneId: string,
    params: LaunchParams,
    resolved: PoolResolvedModel,
  ): Promise<boolean> {
    try {
      await this.paneLauncher.launch(params);
      this.leaseStore.confirmReady(this.poolId, paneId);
      this.leaseStore.setClaudeSessionId(this.poolId, paneId, params.sessionId);
      this.leaseStore.setModel(this.poolId, paneId, resolved.model ?? null);
      console.log(
        `[pool:${this.poolId}] launching ${paneId} model=${resolved.model ?? '(none)'} (source=${resolved.source})`,
      );
      return true;
    } catch (err) {
      console.error(`[pool:${this.poolId}] Pane launch failed for ${paneId}:`, err);
      this.lastLaunchError.set(paneId, err instanceof Error ? err.message : String(err));
      this.leaseStore.markDead(this.poolId, paneId);
      return false;
    }
  }

  /**
   * E53 (follow-up fix) — the other half of the concurrency guard. Called
   * when `resolveRoute()`/`handleReuse()` finds a pane already `launching`
   * (an in-flight fresh launch or relaunch for this same conversation) —
   * awaits that operation's tracked promise (a no-op if it already finished,
   * or if there's no entry at all: nothing to wait for), then re-reads the
   * row fresh rather than trusting whatever it looked like before waiting.
   *
   * `undefined`/missing/mismatched conversation, or `dead`, all park the
   * message rather than address it to a pane that's no longer this
   * conversation's (or that failed to come up at all) — the same
   * fail-safe-to-parked posture every other `resolveRoute()` failure path
   * uses. Anything else (in practice: `leased`) hands back that row's own
   * agent id — the launch/relaunch this call waited on is, by definition,
   * exactly the one that just finished setting it up.
   */
  private async awaitInFlightThenResolve(paneId: string, conversationId: string): Promise<string> {
    const inFlight = this.inFlightLaunches.get(paneId);
    if (inFlight) {
      await inFlight; // never rejects — see runTrackedLaunch()'s `waitable`
    }
    const row = this.leaseStore.findByPane(this.poolId, paneId);
    if (!row || row.state === 'dead' || row.conversation_id !== conversationId) {
      return this.parkedRecipientId();
    }
    return row.agent_id;
  }

  /**
   * Writes `sessionId` into the conversation's `sessions.claude_session_id`
   * row, same as `resolveRoute()`'s bound path always did inline — extracted
   * so the S53.5 relaunch path (which can also mint a fresh session id, per
   * the bad-resume-id fix above) shares the exact same race-safe logic
   * rather than a second copy of it. Idempotent to call with the same id
   * `sessions` already has (the common resume case). See the inline comments
   * for why the no-`priorRow` branch re-checks once before giving up.
   */
  private persistSessionId(conversationId: string, priorRow: ActiveSessionRow | undefined, sessionId: string): void {
    if (priorRow) {
      this.db.prepare(`UPDATE sessions SET claude_session_id = ? WHERE id = ?`).run(sessionId, priorRow.id);
      return;
    }
    // No `sessions` row existed yet for this conversation at the time the
    // caller looked it up — Stage 80 (transcript-log) hasn't run for this
    // envelope yet on a brand-new conversation; it runs later in the same
    // pipeline pass and will INSERT the row itself (with claude_session_id
    // left NULL, since it has no way to know the id just minted here).
    // Re-check once for a race (another resolver creating the row between
    // the caller's lookup and here) before giving up — `sessions` has no
    // unique constraint on conversation_id alone (confirmed by reading
    // src/db/migrations/001_initial_schema.sql: only a non-unique
    // idx_sess_conversation index), so there is no safe
    // `INSERT ... ON CONFLICT(conversation_id)` to fall back on.
    const raceRow = this.getActiveSessionRow(conversationId);
    if (raceRow) {
      this.db.prepare(`UPDATE sessions SET claude_session_id = ? WHERE id = ?`).run(sessionId, raceRow.id);
    }
    // TODO(E48-S48.6 or a later follow-up): this conversation's first-ever
    // pool message leaves its minted claude_session_id living only in
    // pool_leases (via setClaudeSessionId in runTrackedLaunch) until its
    // NEXT message arrives — Stage 80 creates the `sessions` row with
    // claude_session_id NULL, and nothing currently backfills it on that
    // first row. Teach Stage 80 (src/pipeline/stages/transcript-log.ts) to
    // consult LeaseStore.findByConversation()/pool_leases for an
    // already-minted claude_session_id when it INSERTs a brand-new row,
    // instead of always defaulting that column to NULL. Until then this is a
    // narrow, self-healing gap: the `if (priorRow)` branch above fixes the
    // row up on the conversation's second message.
  }

  /**
   * Read-only snapshot of the parked queue — for observability (S48.8's
   * `/pool` command and `GET /api/v1/pool` route), NOT for draining.
   * Deliberately a raw query against `db` rather than
   * `MessageQueue.dequeue()`, which mutates matched rows to `processing` —
   * unsafe to call from a status view. `MessageQueue` has no read-only
   * "peek" equivalent, so this stays a small local query here rather than
   * adding one to `src/core/queue.ts`.
   */
  parkedStatus(): { count: number; oldestParkedAt: string | null } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(created_at) AS oldest
         FROM message_queue WHERE recipient = ? AND status = 'pending'`,
      )
      .get(this.parkedRecipientId()) as { count: number; oldest: string | null };
    return { count: row.count, oldestParkedAt: row.oldest };
  }

  /**
   * Mirrors (does not import) `getActiveSession()`'s query shape in
   * src/adapters/cc-headless.ts, trimmed to the columns this module needs.
   */
  private getActiveSessionRow(conversationId: string): ActiveSessionRow | undefined {
    return this.db
      .prepare(
        `SELECT id, claude_session_id FROM sessions
         WHERE conversation_id = ? AND ended_at IS NULL
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(conversationId) as ActiveSessionRow | undefined;
  }

  // ── S48.7: startup reconciliation, hard-idle sweep, park-queue drain ───────

  /**
   * Idempotent reconciliation pass — run once right after `ensureStarted()`
   * at startup, AND on every recurring sweep tick (see `sweepTick()`), not
   * just once. A crash between two ticks would otherwise go unnoticed until
   * the next full bus-core restart, silently stranding that pane for
   * however long the process happens to stay up.
   *
   * For every row with state 'leased' or 'draining', checks whether its
   * tmux window is still alive. A live pane is adopted as-is — left
   * completely untouched — so a bus-core restart doesn't interrupt a
   * conversation already flowing to it. A pane whose window has vanished is
   * the crash-recovery case: capture whatever pane output remains
   * (best-effort), free the row (the conversation's `claude_session_id` is
   * preserved in `sessions`, so it resumes correctly wherever it's next
   * claimed), and fire a restart notice.
   *
   * For every row with state 'dead' (a previous launch attempt failed —
   * see `resolveRoute()`'s catch path): `dead` is otherwise a permanent
   * dead end — `LeaseStore.acquire()` never selects a `dead` row, so
   * without this, one transient launch failure (a momentary CLI hiccup, a
   * network blip during the ack handshake) permanently costs the pool one
   * pane of capacity, forever, even across restarts. Recover it: best-effort
   * `tmux.killWindow()` (a failed launch may have left a partially-started
   * window behind — clear it so the pane starts clean next time; errors are
   * swallowed the same way a "window already gone" kill is elsewhere),
   * then release the row back to 'free'.
   *
   * A 'free' row is left alone WITHOUT ever calling `tmux.paneAlive()` on
   * it — a free pane with no live window is the normal, expected steady
   * state for any pane that hasn't been claimed yet (`ensureStarted()` only
   * seeds DB rows; tmux windows/claude processes are created lazily on
   * first claim — see that method's own doc comment), not a problem to fix.
   * A 'launching' row is left alone too while its launch is in flight — it's
   * mid-claim, handled by whichever `resolveRoute()` call owns it. One with
   * no in-flight operation is orphaned (restart mid-launch) and is released.
   */
  async reconcileLiveness(): Promise<void> {
    const allRows = this.leaseStore.list(this.poolId);

    // Rows shrinkToCap() is pruning are 'draining' with no window by design.
    const liveCheckRows = allRows.filter(
      (row) => (row.state === 'leased' || row.state === 'draining') && !this.pruning.has(row.pane_id),
    );
    for (const row of liveCheckRows) {
      try {
        const alive = await this.tmux.paneAlive(row.pane_id);
        if (alive) continue; // adopted as-is — completely untouched

        // Crash-recovery case: the tmux window backing a leased/draining
        // row has vanished. Capture whatever pane output remains,
        // best-effort — a capture failure must not block recovering the
        // row itself.
        let tail = '';
        try {
          tail = await this.tmux.capturePane(row.pane_id, RECONCILE_CAPTURE_LINES);
        } catch (err) {
          console.error(`[pool:${this.poolId}] reconcileLiveness: capturePane failed for ${row.pane_id}:`, err);
        }

        const conversationId = row.conversation_id ?? 'unknown';
        this.leaseStore.release(this.poolId, row.pane_id);

        const snippet = tail.trim();
        const body =
          `[pool:${this.poolId}] Pane ${row.pane_id} was found dead on reconciliation ` +
          `(was serving conversation ${conversationId}) and has been released — its session will ` +
          `resume correctly wherever it is next claimed.` +
          (snippet ? `\n\nLast pane output:\n${snippet}` : '');
        await this.notifySystem(body);
      } catch (err) {
        console.error(`[pool:${this.poolId}] reconcileLiveness: failed to reconcile pane ${row.pane_id}:`, err);
      }
    }

    // A 'launching' row with no in-flight operation is orphaned: the launch
    // that claimed it died with the previous process (a restart mid-launch).
    // trackPaneOperation() registers in-flight entries synchronously at claim
    // time, so a live claim always has one. Left alone, every message for
    // that conversation would wait on nothing and never be routed.
    const orphanedRows = allRows.filter((row) => row.state === 'launching' && !this.inFlightLaunches.has(row.pane_id));
    for (const row of orphanedRows) {
      try {
        try {
          await this.tmux.killWindow(row.pane_id);
        } catch (err) {
          console.error(`[pool:${this.poolId}] reconcileLiveness: killWindow failed for orphaned pane ${row.pane_id}:`, err);
        }
        this.leaseStore.release(this.poolId, row.pane_id);
        console.warn(
          `[pool:${this.poolId}] Released orphaned 'launching' pane ${row.pane_id} (conversation ${row.conversation_id ?? 'unknown'})`,
        );
      } catch (err) {
        console.error(`[pool:${this.poolId}] reconcileLiveness: failed to release orphaned pane ${row.pane_id}:`, err);
      }
    }

    const deadRows = allRows.filter((row) => row.state === 'dead');
    for (const row of deadRows) {
      try {
        try {
          await this.tmux.killWindow(row.pane_id);
        } catch (err) {
          console.error(`[pool:${this.poolId}] reconcileLiveness: killWindow failed for dead pane ${row.pane_id}:`, err);
        }
        this.leaseStore.release(this.poolId, row.pane_id);
      } catch (err) {
        console.error(`[pool:${this.poolId}] reconcileLiveness: failed to revive dead pane ${row.pane_id}:`, err);
      }
    }
  }

  /**
   * Hard-idle release: for every 'leased' row idle past
   * `cfg.lease.hard_idle_ms`, runs the exact same release sequence
   * `resolveRoute()`'s evict path uses for a displaced pane —
   * `paneLauncher.release(pane_id, cfg.on_evict)` (best-effort: a rejection
   * is logged and does not stop the sweep) then
   * `leaseStore.release(poolId, pane_id)`. Unlike `acquire()`'s LRU
   * eviction (which only reassigns an idle pane when a NEW conversation
   * needs it), this proactively frees idle panes even when nothing is
   * waiting, so a pool doesn't sit fully "leased" forever on stale
   * conversations.
   */
  async sweepHardIdle(): Promise<void> {
    const cutoffIso = new Date(Date.now() - this.cfg.lease.hard_idle_ms).toISOString();
    const idleRows = this.leaseStore
      .findIdleOlderThan(this.poolId, cutoffIso)
      .filter((r) => !(r.conversation_id && this.warmConversationIds.has(r.conversation_id)));

    for (const row of idleRows) {
      await this.releaseIdleLease(row, 'sweepHardIdle');
    }

    await this.sweepOverSoftCap();
  }

  /**
   * Soft cap (`lease.soft_cap_panes`; off when unset). Ranks the pool's
   * `leased` panes by `last_activity_at`, most recent first, and releases
   * each pane ranked past the soft cap that has been idle for at least
   * `lease.over_cap_idle_ms` (default 15 min), through the same release path
   * as the hard-idle sweep (release hook and journal wait, `on_evict`).
   * Only `leased` rows are ranked. keep_warm panes count toward the ranking
   * (they hold a slot) but are never released. A pane with unhandled work
   * (`getUnhandledSince`: a delivered message no turn end has followed yet —
   * it is mid-turn however old its `last_activity_at` looks) is kept.
   * Runs at the end of `sweepHardIdle()`, so after the hard-idle releases
   * and before `shrinkToCap()` on each sweep tick.
   */
  async sweepOverSoftCap(): Promise<void> {
    const softCap = this.cfg.lease.soft_cap_panes;
    if (softCap === undefined) return;
    const idleMs = this.cfg.lease.over_cap_idle_ms ?? DEFAULT_OVER_CAP_IDLE_MS;
    const leased = this.leaseStore
      .list(this.poolId)
      .filter((r) => r.state === 'leased')
      .sort(
        (a, b) =>
          (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '') || a.pane_id.localeCompare(b.pane_id),
      );
    if (leased.length <= softCap) return;

    const now = Date.now();
    for (const [i, row] of leased.entries()) {
      const rank = i + 1;
      if (rank <= softCap) continue;
      if (row.conversation_id && this.warmConversationIds.has(row.conversation_id)) continue;
      if (!row.last_activity_at) continue;
      const idleFor = now - Date.parse(row.last_activity_at);
      if (!(idleFor >= idleMs)) continue;
      if (getUnhandledSince(this.db, row) !== null) {
        console.log(
          `[pool:${this.poolId}] soft cap ${softCap}: keeping ${row.pane_id} (rank ${rank} of ${leased.length}) — mid-turn`,
        );
        continue;
      }
      const released = await this.releaseIdleLease(row, 'soft cap');
      if (released) {
        console.log(
          `[pool:${this.poolId}] soft cap ${softCap}: released ${row.pane_id} (rank ${rank} of ${leased.length}, ` +
            `idle ${Math.floor(idleFor / 60_000)} min, conversation ${row.conversation_id?.slice(0, 8) ?? 'none'})`,
        );
      }
    }
  }

  /**
   * The idle-release sequence shared by `sweepHardIdle()` and
   * `sweepOverSoftCap()`: the release hook (E66 journal wait), then — unless
   * the conversation came back to life meanwhile — `paneLauncher.release`
   * with `on_evict` (best-effort) and `leaseStore.release`. Returns whether
   * the lease was released.
   */
  private async releaseIdleLease(row: PoolLeaseRow, caller: string): Promise<boolean> {
    if (row.conversation_id) {
      const hookStarted = new Date().toISOString();
      await this.beforeRelease({
        reason: 'release', poolAgentId: toPrefixedAgentId(this.cfg.agent_id), paneId: row.pane_id,
        paneAgentId: row.agent_id, conversationId: row.conversation_id, claudeSessionId: row.claude_session_id,
      });
      // E66 — the hook may have waited minutes for a journal run (which
      // itself holds new messages). Keep the pane if the conversation came
      // back to life meanwhile.
      if (this.revivedSince(row, hookStarted)) {
        console.log(`[pool:${this.poolId}] ${caller}: ${row.pane_id} is active again; not releasing`);
        return false;
      }
    }
    try {
      await this.paneLauncher.release(row.pane_id, this.cfg.on_evict);
    } catch (err) {
      console.error(
        `[pool:${this.poolId}] ${caller}: failed to release pane ${row.pane_id} ` +
          `(on_evict=${this.cfg.on_evict}) — freeing the lease anyway:`,
        err,
      );
    }
    this.leaseStore.release(this.poolId, row.pane_id);
    return true;
  }

  /**
   * E66 — true when, since `sinceIso`, the pane was re-leased, a person
   * wrote in its conversation, or messages are waiting for it.
   */
  private revivedSince(row: PoolLeaseRow, sinceIso: string): boolean {
    const fresh = this.leaseStore.findByPane(this.poolId, row.pane_id);
    if (!fresh || fresh.state !== 'leased' || fresh.conversation_id !== row.conversation_id) return true;
    const human = this.db
      .prepare(
        `SELECT 1 FROM transcripts
         WHERE conversation_id = ? AND direction = 'inbound' AND created_at > ?
           AND COALESCE(json_extract(metadata, '$.system_only'), 0) = 0
         LIMIT 1`,
      )
      .get(row.conversation_id, sinceIso);
    if (human) return true;
    const waiting = this.db
      .prepare(`SELECT 1 FROM message_queue WHERE recipient = ? AND status IN ('pending', 'processing') LIMIT 1`)
      .get(row.agent_id);
    return !!waiting;
  }

  /**
   * E66 S66.9 — `/clear` on a pool conversation: detach the pane leased to
   * it at once (so the next message gets a fresh pane and a fresh Claude
   * session instead of the old context), then clear or kill the pane per
   * `on_evict` and free it, in the background. The `/clear` handler has
   * already closed the bus session and fired the journaling `clear`
   * trigger; journalers that need the session read its transcript on disk,
   * which neither `/clear` nor a kill removes. Returns the pane id, or null
   * when no pane was leased to the conversation.
   */
  clearConversation(conversationId: string): { paneId: string; done: Promise<void> } | null {
    const row = this.leaseStore.findByConversation(this.poolId, conversationId);
    if (!row || row.state !== 'leased') return null;
    if (!this.leaseStore.detach(this.poolId, row.pane_id, conversationId)) return null;
    const done = this.trackPaneOperation(row.pane_id, async () => {
      try {
        await this.paneLauncher.release(row.pane_id, this.cfg.on_evict);
      } catch (err) {
        console.error(`[pool:${this.poolId}] /clear: failed to ${this.cfg.on_evict} ${row.pane_id} — freeing the lease anyway:`, err);
      }
      this.leaseStore.release(this.poolId, row.pane_id);
      console.log(`[pool:${this.poolId}] /clear: released ${row.pane_id} (${this.cfg.on_evict}) for ${conversationId.slice(0, 8)}`);
    });
    return { paneId: row.pane_id, done };
  }

  /**
   * E80 — `/pool kill`: kill the window serving `conversationId` regardless of
   * an in-flight turn. Same detach-first shape as `clearConversation()` (the
   * conversation stops owning the pane at once, the row goes 'draining' so
   * `acquire()` skips it, then the window is killed and the row freed in the
   * background), but always with kill semantics and with the conversation's
   * open `sessions` row left alone: the next message acquires a fresh window
   * through the normal path and `--resume`s the same Claude session.
   *
   * Queue hygiene, so a mid-turn kill neither strands nor duplicates:
   *  - 'pending' rows still addressed to the dying pane for this conversation
   *    are re-addressed to the parked bucket; `drainParked()` routes them to
   *    a fresh pane. Left in place they would be picked up by whichever
   *    conversation next owns that pane id.
   *  - 'processing' rows (the in-flight turn's input, already handed to the
   *    killed session) are acked so `recoverStuck()` never replays them into
   *    the replacement session.
   * The killed pane's late outbound calls (if any) are rejected by the
   * reply-linked lease guard, since it no longer holds this conversation.
   * Returns null when no pane is leased to the conversation.
   */
  killConversation(
    conversationId: string,
  ): { paneId: string; inFlight: boolean; done: Promise<void> } | null {
    const row = this.leaseStore.findByConversation(this.poolId, conversationId);
    if (!row || row.state !== 'leased') return null;
    if (!this.leaseStore.detach(this.poolId, row.pane_id, conversationId)) return null;

    const now = new Date().toISOString();
    const convMatch = `recipient = ? AND json_extract(metadata, '$.conversation_id') = ?`;
    const inFlight = this.db
      .prepare(`UPDATE message_queue SET status = 'delivered', acked_at = ?, updated_at = ?
                WHERE ${convMatch} AND status = 'processing'`)
      .run(now, now, row.agent_id, conversationId).changes > 0;
    this.db
      .prepare(`UPDATE message_queue SET recipient = ?, updated_at = ?
                WHERE ${convMatch} AND status = 'pending'`)
      .run(this.parkedRecipientId(), now, row.agent_id, conversationId);

    const done = this.trackPaneOperation(row.pane_id, async () => {
      try {
        await this.paneLauncher.release(row.pane_id, 'kill');
      } catch (err) {
        console.error(`[pool:${this.poolId}] /pool kill: failed to kill ${row.pane_id} — freeing the lease anyway:`, err);
      }
      this.leaseStore.release(this.poolId, row.pane_id);
      console.log(`[pool:${this.poolId}] /pool kill: killed ${row.pane_id} for ${conversationId.slice(0, 8)}`);
    });
    return { paneId: row.pane_id, inFlight, done };
  }

  /**
   * Park-queue draining. Dequeues a batch from `parkedRecipientId()` and
   * retries `resolveRoute()` for each. A message that now resolves to a
   * real pane is re-addressed and re-enqueued there. A message that's still
   * exhausted is re-parked (carrying forward when it was first parked)
   * unless it has now been parked longer than `cfg.lease.park_timeout_ms`,
   * in which case it is dead-lettered and — once per conversation — a
   * system notice is sent.
   *
   * Requires an injected `queue` (`PoolManagerDeps.queue`) — see that
   * field's doc comment for why it's optional there. Logs and no-ops
   * without one.
   */
  async drainParked(): Promise<void> {
    if (!this.queue) {
      console.error(`[pool:${this.poolId}] drainParked: no queue injected — skipping (see PoolManagerDeps.queue)`);
      return;
    }
    const queue = this.queue;

    const parked = queue.dequeue(this.parkedRecipientId(), undefined, PARK_DRAIN_BATCH_SIZE);

    for (const { messageId, envelope } of parked) {
      try {
        const conversationId = envelope.metadata['conversation_id'];
        if (typeof conversationId !== 'string' || conversationId.length === 0) {
          // Shouldn't happen — every enqueued envelope is stamped with
          // metadata.conversation_id by the inbound fan-out loop
          // (src/http/api.ts's processInbound). Defensive fallback only:
          // dead-letter rather than leave the row stuck in 'processing'.
          console.error(
            `[pool:${this.poolId}] drainParked: message ${messageId} has no metadata.conversation_id — dead-lettering`,
          );
          queue.deadLetter(messageId, 'pool drainParked: missing conversation_id in metadata');
          continue;
        }

        // Same stripping convention as pipeline/stages/pool-route-resolve.ts.
        const contactId = envelope.sender.startsWith('contact:')
          ? envelope.sender.slice('contact:'.length)
          : envelope.sender;

        // The same context pool-route-resolve passes, so a parked message
        // gets its topic's conversation rule, its schedule's model and no
        // cold-start notice for a background job.
        const scheduleModel = envelope.metadata['schedule_model'];
        const resolved = await this.resolveRoute(conversationId, {
          contact_id: contactId,
          channel: envelope.channel,
          topic: envelope.topic,
          scheduleModel: typeof scheduleModel === 'string' && scheduleModel.length > 0 ? scheduleModel : null,
          background: envelope.metadata['scheduled'] === true,
        });

        if (resolved !== this.parkedRecipientId()) {
          // A pane became available — re-address this exact message to it.
          // The old row's id can't be reused for the new enqueue (ack()
          // below flips its status to 'delivered', it does not delete the
          // row), so mint a fresh id — the same "same-content, different
          // id" approach api.ts's fan-out loop uses when it re-addresses a
          // copy for a second route target.
          queue.ack(messageId);
          queue.enqueue({ ...envelope, id: randomUUID(), recipient: resolved });
          continue;
        }

        // Still exhausted. Stamp pool_parked_since the FIRST time this
        // message is (re)parked; carry it forward unchanged on every
        // subsequent pass so the timeout clock starts once, not on every
        // retry.
        const existingStamp = envelope.metadata['pool_parked_since'];
        const parkedSince = typeof existingStamp === 'string' ? existingStamp : new Date().toISOString();
        const metadata = { ...envelope.metadata, pool_parked_since: parkedSince };

        const parkedMs = Date.now() - new Date(parkedSince).getTime();
        if (parkedMs > this.cfg.lease.park_timeout_ms) {
          // Terminal: this message will never be delivered. deadLetter()
          // ALONE is the correct terminal call here — not ack()-then-
          // deadLetter(). Read directly from src/core/queue.ts: ack() only
          // flips status 'processing' -> 'delivered' (it never deletes the
          // row), while deadLetter() has NO status precondition at all —
          // its SELECT/INSERT-into-dead_letter/DELETE-from-message_queue
          // sequence works against the row regardless of current status.
          // So deadLetter() alone fully and correctly finalizes the row;
          // calling ack() first would be redundant AND semantically wrong
          // (it would falsely mark a never-delivered message 'delivered',
          // if only for an instant before deadLetter() deletes the row).
          queue.deadLetter(messageId, 'pool exhausted — parked timeout exceeded');

          if (!this.notifiedParkTimeout.has(conversationId)) {
            this.notifiedParkTimeout.add(conversationId);
            await this.notifySystem(
              `[pool:${this.poolId}] This conversation's pool has been full for over ` +
                `${this.cfg.lease.park_timeout_ms}ms — a message could not be delivered and was dropped ` +
                `(conversation ${conversationId}).`,
            );
          }
          continue;
        }

        // Still within the timeout — re-enqueue onto the parked bucket for
        // the next sweep tick to retry, carrying the pool_parked_since
        // stamp forward. This trades a small amount of enqueue/ack churn
        // for not needing any change to src/core/queue.ts (out of scope
        // for this story).
        queue.ack(messageId);
        queue.enqueue({ ...envelope, id: randomUUID(), recipient: this.parkedRecipientId(), metadata });
      } catch (err) {
        console.error(`[pool:${this.poolId}] drainParked: failed to process parked message ${messageId}:`, err);
      }
    }
  }

  /**
   * Runs `reconcileLiveness()` once (only meaningful right after startup —
   * safe but wasteful to call repeatedly, so it happens here in `start()`,
   * not on every recurring tick), then starts a recurring interval
   * (`sweepIntervalMs` from the constructor deps, default
   * `DEFAULT_SWEEP_INTERVAL_MS` = 60s) that runs `sweepHardIdle()` then
   * `drainParked()` on every tick. Errors from any of the three are logged,
   * not thrown, so one bad call/tick doesn't kill the timer or abort
   * startup. No-op if already started (guards against creating two
   * overlapping intervals).
   */
  start(): void {
    if (this.running) return;
    this.running = true;

    this.reconcileLiveness().catch((err) => {
      console.error(`[pool:${this.poolId}] Startup reconcileLiveness() failed:`, err);
    });

    this.sweepTimer = setInterval(() => {
      void this.sweepTick();
    }, this.sweepIntervalMs);

    this.watchdog.start();
  }

  /** Clears the interval from start(). No-op if not started. */
  stop(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.watchdog.stop();
    this.running = false;
  }

  /** One recurring tick's worth of work — see start(). Each phase is caught
   *  independently so a failure in sweepHardIdle() doesn't prevent
   *  drainParked() from still running in the same tick. */
  private async sweepTick(): Promise<void> {
    try {
      await this.reconcileLiveness();
    } catch (err) {
      console.error(`[pool:${this.poolId}] reconcileLiveness() tick failed:`, err);
    }
    try {
      await this.sweepHardIdle();
    } catch (err) {
      console.error(`[pool:${this.poolId}] sweepHardIdle() tick failed:`, err);
    }
    // Never throws. Gives back panes freed above a lowered max_panes.
    await this.shrinkToCap();
    try {
      await this.drainParked();
    } catch (err) {
      console.error(`[pool:${this.poolId}] drainParked() tick failed:`, err);
    }
  }

  /**
   * POSTs a `channel: 'system'` inbound notice. Used by
   * `reconcileLiveness()` (recovered-dead pane) and `drainParked()`
   * (timed-out parked message). Body shape confirmed directly against
   * src/http/api.ts's `InboundSchemaObject`/`InboundMessage` (not just the
   * watchdog script's assumed shape): `channel`/`sender` are any non-empty
   * strings, `payload` is the standard `{ type: 'text', body }` payload.
   * Errors are logged, not thrown — a notice failure must not abort the
   * surrounding reconciliation/drain work.
   */
  private async notifySystem(body: string): Promise<void> {
    try {
      await this.fetchFn(`${this.busBaseUrl}/api/v1/inbound`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'system',
          sender: `pool-manager:${this.poolId}`,
          payload: { type: 'text', body },
        }),
      });
    } catch (err) {
      console.error(`[pool:${this.poolId}] Failed to post system notice: ${String(err)}`);
    }
  }

  /**
   * Fire-and-forget "One moment" placeholder for a cold-starting launch —
   * posted through the same `POST /api/v1/adapters/:channel/tool-status`
   * endpoint `reportToolCall()`'s real tool-call lines use (`placeholder:
   * true`), so it's subject to the same capability check and no-ops
   * silently on any channel that doesn't support it, exactly like a real
   * tool-status line. Deliberately not awaited by the caller — this must
   * never add to launch latency, which is already budgeted up to 30s. A
   * failure here is logged and otherwise inconsequential: the user just
   * doesn't see the placeholder, launch proceeds unaffected either way.
   */
  private notifyColdStart(channel: string, contactId: string, topic: string | undefined): void {
    void this.fetchFn(`${this.busBaseUrl}/api/v1/adapters/${channel}/tool-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact_id: contactId, text: 'One moment…', topic, placeholder: true }),
    }).catch((err) => {
      console.error(`[pool:${this.poolId}] Failed to post cold-start placeholder: ${String(err)}`);
    });
  }
}

/**
 * Construct one `PoolManager` per configured `cc-pool` instance. Convenience
 * factory for index.ts wiring (a later story) — NOT called by anything in
 * this story. `busBaseUrl` is passed through to every instance uniformly
 * (all instances share one bus-core process, per the existing cc-headless
 * pattern).
 */
export function createPoolManagers(
  config: AppConfig,
  db: Database.Database,
  busBaseUrl: string,
  queue?: MessageQueue,
): Map<string, PoolManager> {
  const managers = new Map<string, PoolManager>();
  for (const cfg of getCcPoolInstances(config)) {
    const agentId = toPrefixedAgentId(cfg.agent_id);
    // E53 — the real, override-aware resolver: schedule model, then an
    // `agent:<pool agent_id>` override, then a global override (both from
    // `model_overrides`, migration 021), then this pool's own `cfg.model`.
    // Every `PoolManager` built through this factory (i.e. every one
    // `src/index.ts` actually runs) gets this; only direct
    // `new PoolManager(...)` construction (tests) falls back to
    // `defaultResolveModel`'s narrower schedule/config-only behavior.
    const resolveModel = (scheduleModel: string | null): PoolResolvedModel =>
      resolveModelFromStore({ scheduleModel, db, agentId, configModel: cfg.model });
    const modelCatalog = loadCatalog(config);
    const busToken = resolveBusToken(config);
    // E67 — native memory: panes load the pool's memory dir through auto memory.
    const layout = memoryLayout(memorySettingsFor(config, agentId), cfg.working_dir ?? process.cwd());
    const autoMemoryDir = usesNativeMemory(layout, runtimeCapabilities('cc-pool')) ? layout.memoryDir : null;
    managers.set(agentId, new PoolManager({
      cfg, db, busBaseUrl, queue, resolveModel, modelCatalog, ...(busToken ? { busToken } : {}), ...(autoMemoryDir ? { autoMemoryDir } : {}),
    }));
  }
  return managers;
}

/**
 * S51.4 (E51) — find the `PoolManager` instance that currently owns a lease
 * row for `agentId` (bare or prefixed), across every configured pool. A pane
 * agent id is unique to the pool that derived it (see
 * `derivePaneAgentId`/types.ts's module doc), so at most one manager's
 * `leaseStore` will ever have a matching row — this just saves the caller
 * (the `POST /api/v1/approvals/:id/resolve` handler) from having to know or
 * guess which configured pool a request's `agent_id` belongs to. Returns
 * `undefined` if no configured pool has ever seeded a row for this agentId.
 */
export function findPoolManagerForAgent(
  poolManagers: Map<string, PoolManager>,
  agentId: string,
): PoolManager | undefined {
  const prefixed = toPrefixedAgentId(agentId);
  for (const manager of poolManagers.values()) {
    if (manager.leaseStore.findByAgent(manager.poolId, prefixed)) {
      return manager;
    }
  }
  return undefined;
}
