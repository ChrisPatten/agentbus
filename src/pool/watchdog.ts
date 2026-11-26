/**
 * E52 — stall watchdog for leased pool panes.
 *
 * A pane is stalled when it has unhandled work and either shows a known
 * blocking screen (the usage-limit menu), or has unhandled work older than
 * `stall_after_ms`, has made no progress for as long, and has no E51 approval
 * request pending. A stall is recorded as a `pane_incidents` row, and bus-core
 * itself alerts the configured contact when it persists.
 *
 * This class never sends keys to a pane: it only calls `tmux.capturePane`.
 *
 * One alert per stall episode. Alerts are recorded as incident actions, so the
 * rule survives a restart: an incident that is resolved and reopened without a
 * completed turn in between is the same episode, and is alerted again only
 * after `remind_after_ms`.
 */
import type Database from 'better-sqlite3';
import type { LeaseStore } from './lease-store.js';
import type { TmuxController } from './tmux.js';
import { toBareAgentId, type PoolLeaseRow } from './types.js';
import { getUnhandledSince as defaultGetUnhandledSince, getUnhandledWork } from './unhandled-work.js';
import type { ResolvedWatchdogConfig } from './watchdog-config.js';
import type { IncidentClass, IncidentResolution, IncidentRow, IncidentStore } from './watchdog-store.js';
import { matchStallPattern, progressLines, type StallPatternMatch, type StallPatternName } from './stall-patterns.js';
import { formatStallAlert, type StallAlertSender } from './stall-alert.js';

/** Lines captured per pane per sample. */
const CAPTURE_LINES = 40;
/** Wait before retrying an alert the platform did not take. */
export const ALERT_RETRY_MS = 120_000;

export interface StallSummary {
  id: string;
  class: IncidentClass;
  pattern: string | null;
  detectedAt: string;
  unhandledSince: string | null;
}

export interface PaneWatchdogDeps {
  poolId: string;
  leaseStore: LeaseStore;
  tmux: TmuxController;
  db: Database.Database;
  incidentStore: IncidentStore;
  cfg: ResolvedWatchdogConfig;
  now?: () => Date;
  getUnhandledSince?: (db: Database.Database, row: PoolLeaseRow) => string | null;
  /** Delivers alerts; usually installed later with `setAlertSender()`. */
  alertSender?: StallAlertSender;
}

interface PaneTrack {
  conversationId: string | null;
  /** `progressLines()` of the previous sample. */
  lines: Set<string>;
  progressedAt: number;
  /** When the known screen now showing was first seen. */
  patternSince: number | null;
}

export class PaneWatchdog {
  private readonly deps: PaneWatchdogDeps;
  private readonly now: () => Date;
  private readonly getUnhandledSince: (db: Database.Database, row: PoolLeaseRow) => string | null;
  private readonly tracks = new Map<string, PaneTrack>();
  /** Incident id -> time of the last failed alert attempt. */
  private readonly failedAlerts = new Map<string, number>();
  private alertSender: StallAlertSender | undefined;
  private turnSignalSeen = false;
  private warnedNoTurnSignal = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sampling = false;

  constructor(deps: PaneWatchdogDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.getUnhandledSince = deps.getUnhandledSince ?? defaultGetUnhandledSince;
    this.alertSender = deps.alertSender;
  }

  /** The configured alert target, or null when alerts are off. */
  get alertTarget(): { contact: string; channel: string } | null {
    const { enabled, alert_contact: contact, alert_channel: channel } = this.deps.cfg;
    return enabled && contact && channel ? { contact, channel } : null;
  }

  setAlertSender(sender: StallAlertSender): void {
    this.alertSender = sender;
  }

  /** Starts the recurring sample. No-op when disabled or already started. */
  start(): void {
    if (!this.deps.cfg.enabled || this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.sampleOnce();
    }, this.deps.cfg.sample_interval_ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** The pane's open incident, or null. */
  stallFor(paneId: string): StallSummary | null {
    const inc = this.deps.incidentStore.findOpen(this.deps.poolId, paneId);
    if (!inc) return null;
    return {
      id: inc.id,
      class: inc.class,
      pattern: inc.pattern,
      detectedAt: inc.detected_at,
      unhandledSince: inc.unhandled_since,
    };
  }

  /** One pass over every pane in the pool. A failure on one pane never aborts the pass. */
  async sampleOnce(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const rows = this.deps.leaseStore.list(this.deps.poolId);
      const leasedIds = new Set<string>();
      for (const row of rows) {
        try {
          if (row.state === 'leased') {
            leasedIds.add(row.pane_id);
            await this.samplePane(row);
          } else {
            this.releaseIfOpen(row.pane_id);
          }
        } catch (err) {
          console.error(`[pool:${this.deps.poolId}] watchdog: failed to sample ${row.pane_id}:`, err);
        }
      }
      for (const paneId of [...this.tracks.keys()]) {
        if (!leasedIds.has(paneId)) this.tracks.delete(paneId);
      }
    } finally {
      this.sampling = false;
    }
  }

  private resolveOpen(paneId: string, resolution: IncidentResolution): void {
    const open = this.deps.incidentStore.findOpen(this.deps.poolId, paneId);
    if (open) this.deps.incidentStore.resolve(open.id, resolution, this.now());
  }

  private releaseIfOpen(paneId: string): void {
    this.resolveOpen(paneId, 'released');
  }

  private hasPendingApproval(row: PoolLeaseRow): boolean {
    const hit = this.deps.db
      .prepare(
        `SELECT 1 FROM approval_requests
         WHERE status = 'pending' AND adapter_id = 'cc-pool' AND agent_id = ? LIMIT 1`,
      )
      .get(toBareAgentId(row.agent_id));
    return hit !== undefined;
  }

  private async samplePane(row: PoolLeaseRow): Promise<void> {
    const { poolId, incidentStore } = this.deps;
    const paneId = row.pane_id;

    // A different conversation on the same pane invalidates prior tracking and any open incident.
    const prior = this.tracks.get(paneId);
    const open = incidentStore.findOpen(poolId, paneId);
    if (open && open.conversation_id !== row.conversation_id) {
      incidentStore.resolve(open.id, 'released', this.now());
    }
    if (prior && prior.conversationId !== row.conversation_id) {
      this.tracks.delete(paneId);
    }

    let text: string;
    try {
      text = await this.deps.tmux.capturePane(paneId, CAPTURE_LINES);
    } catch (err) {
      console.error(`[pool:${poolId}] watchdog: capturePane failed for ${paneId}:`, err);
      return; // leave tracking untouched
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const lines = progressLines(text);
    const match = matchStallPattern(text);

    let track = this.tracks.get(paneId);
    let progressed = false;
    if (!track) {
      track = { conversationId: row.conversation_id, lines: new Set(lines), progressedAt: nowMs, patternSince: null };
      this.tracks.set(paneId, track);
    } else {
      const before = track.lines;
      progressed = lines.some((l) => !before.has(l));
      track.lines = new Set(lines);
      if (progressed) track.progressedAt = nowMs;
    }
    track.patternSince = match ? (track.patternSince ?? nowMs) : null;
    if (row.last_turn_ended_at) this.turnSignalSeen = true;

    const unhandledSince = this.getUnhandledSince(this.deps.db, row);
    this.updateIncident(row, text, match, track, progressed, unhandledSince, nowDate);

    // A completed turn on a pane that shows no blocking screen ends earlier, resolved episodes.
    if (!match && row.last_turn_ended_at) this.closeEpisodes(row, row.last_turn_ended_at, nowDate);

    const current = incidentStore.findOpen(poolId, paneId);
    if (current && unhandledSince !== null) {
      await this.maybeAlert(row, current, match, track, unhandledSince);
    }
  }

  /** Opens, upgrades or resolves the pane's incident from this sample. */
  private updateIncident(
    row: PoolLeaseRow,
    text: string,
    match: StallPatternMatch | null,
    track: PaneTrack,
    progressed: boolean,
    unhandledSince: string | null,
    nowDate: Date,
  ): void {
    const { poolId, incidentStore, cfg } = this.deps;
    const paneId = row.pane_id;
    const nowMs = nowDate.getTime();
    const open = incidentStore.findOpen(poolId, paneId);

    if (open) {
      if (match) {
        // Still blocked, whatever else moved on the screen.
        if (open.pattern !== match.name) incidentStore.setPattern(open.id, 'known_screen', match.name, text);
        return;
      }
      // Recovered means the pane did something: it finished a turn or printed
      // something new. Queued messages and scrolling are neither.
      const turnEnded = row.last_turn_ended_at !== null && row.last_turn_ended_at > open.detected_at;
      if (unhandledSince === null || turnEnded || progressed) incidentStore.resolve(open.id, 'recovered', nowDate);
      return;
    }

    if (unhandledSince === null) return;
    const unhandledAge = nowMs - new Date(unhandledSince).getTime();
    const staticMs = nowMs - track.progressedAt;

    if (match) {
      if (nowMs - (track.patternSince ?? nowMs) < cfg.pattern_alert_after_ms) return;
    } else {
      if (!(unhandledAge > cfg.stall_after_ms)) return;
      if (staticMs < cfg.stall_after_ms) return;
      if (this.hasPendingApproval(row)) return;
    }

    incidentStore.insert(
      {
        poolId,
        paneId,
        conversationId: row.conversation_id,
        class: match ? 'known_screen' : 'unknown_blocked',
        ...(match ? { pattern: match.name } : {}),
        unhandledSince,
        screenSnapshot: text,
      },
      nowDate,
    );
    console.warn(
      `[pool:${poolId}] watchdog: ${paneId} stalled (conversation ${row.conversation_id ?? 'none'}, ` +
        `${match ? `${match.name}, ` : ''}${Math.floor(unhandledAge / 60_000)}m unhandled, ` +
        `no progress ${Math.floor(staticMs / 60_000)}m)`,
    );
  }

  private closeEpisodes(row: PoolLeaseRow, turnEndedAt: string, nowDate: Date): void {
    const { poolId, incidentStore } = this.deps;
    for (const inc of incidentStore.listAlerted(poolId)) {
      if (inc.resolved_at === null) continue; // an open incident keeps its own alert history
      // A usage limit is account-wide, so a turn finishing anywhere in the pool shows it lifted.
      const related = inc.pattern !== null || (inc.pane_id === row.pane_id && inc.conversation_id === row.conversation_id);
      if (related && lastAlertAt(inc) < turnEndedAt) {
        incidentStore.appendAction(inc.id, { action: 'episode_closed', result: `turn ended ${turnEndedAt}` }, nowDate);
      }
    }
  }

  /**
   * Whether this pool has ever reported a turn end. Without the Stop hook every
   * handled message looks unhandled, so an unrecognized stall can't be trusted.
   */
  private reportsTurnEnds(): boolean {
    if (this.turnSignalSeen) return true;
    const hit = this.deps.db
      .prepare(
        `SELECT 1 FROM pool_leases WHERE pool_id = ? AND last_turn_ended_at IS NOT NULL
         UNION ALL SELECT 1 FROM journal_hook_events WHERE agent_id = ? AND event = 'turn-ended' LIMIT 1`,
      )
      .get(this.deps.poolId, `agent:${this.deps.poolId}`);
    this.turnSignalSeen = hit !== undefined;
    return this.turnSignalSeen;
  }

  private async maybeAlert(
    row: PoolLeaseRow,
    incident: IncidentRow,
    match: StallPatternMatch | null,
    track: PaneTrack,
    unhandledSince: string,
  ): Promise<void> {
    const { poolId, incidentStore, cfg } = this.deps;
    const target = this.alertTarget;
    if (!target || !this.alertSender) return;

    const nowMs = this.now().getTime();
    const unhandledMs = nowMs - new Date(unhandledSince).getTime();
    const staticMs = nowMs - track.progressedAt;
    const pattern = incident.pattern as StallPatternName | null;

    if (match) {
      if (nowMs - (track.patternSince ?? nowMs) < cfg.pattern_alert_after_ms) return;
    } else if (pattern === null) {
      if (unhandledMs < cfg.alert_after_ms || staticMs < cfg.alert_after_ms) return;
      if (this.hasPendingApproval(row)) return;
      if (!this.reportsTurnEnds()) {
        if (!this.warnedNoTurnSignal) {
          this.warnedNoTurnSignal = true;
          console.warn(
            `[pool:${poolId}] watchdog: not alerting on unrecognized stalls — this pool has never reported a turn end ` +
              `(is the Stop hook installed in its project?)`,
          );
        }
        return;
      }
    }
    // else: a known screen that queued messages have since scrolled out of view.

    const failedAt = this.failedAlerts.get(incident.id);
    if (failedAt !== undefined && nowMs - failedAt < ALERT_RETRY_MS) return;

    // The same episode: this incident, an earlier one for this pane and
    // conversation, or any other showing the same known screen.
    const earlier = incidentStore
      .listAlerted(poolId)
      .filter(
        (i) =>
          i.id === incident.id ||
          (i.pane_id === incident.pane_id && i.conversation_id === incident.conversation_id) ||
          (pattern !== null && i.pattern === pattern),
      )
      .map(lastAlertAt)
      .sort()
      .at(-1);
    if (earlier !== undefined && nowMs - new Date(earlier).getTime() < cfg.remind_after_ms) return;

    const conversation = row.conversation_id
      ? (this.deps.db.prepare('SELECT channel, topic FROM conversation_registry WHERE id = ?').get(row.conversation_id) as
          | { channel: string; topic: string }
          | undefined)
      : undefined;
    const result = await this.alertSender({
      ...target,
      body: formatStallAlert({
        poolId,
        paneId: row.pane_id,
        conversation: conversation ?? null,
        pattern,
        variant: match?.variant ?? null,
        resetsAt: match?.resetsAt ?? matchStallPattern(incident.screen_snapshot)?.resetsAt ?? null,
        unhandledMs,
        waiting: getUnhandledWork(this.deps.db, row).count,
        staticMs,
        reminder: earlier !== undefined,
      }),
    });

    if (!result.ok) {
      this.failedAlerts.set(incident.id, nowMs);
      console.error(`[pool:${poolId}] watchdog: stall alert for ${row.pane_id} not sent (will retry): ${result.error}`);
      return;
    }
    this.failedAlerts.delete(incident.id);
    incidentStore.appendAction(
      incident.id,
      { action: 'alert', result: `${earlier !== undefined ? 'reminder' : 'alert'} sent to ${target.contact} on ${target.channel}` },
      this.now(),
    );
    console.warn(`[pool:${poolId}] watchdog: stall alert for ${row.pane_id} sent on ${target.channel}`);
  }
}

/** ISO time of the incident's newest alert action ('' when it has none). */
function lastAlertAt(incident: IncidentRow): string {
  return incident.actions.filter((a) => a.action === 'alert').map((a) => a.at).sort().at(-1) ?? '';
}
