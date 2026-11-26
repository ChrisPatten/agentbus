/**
 * E52 — stall alerting, driven through the real unhandled-work query with the
 * screen shapes captured during the Nov 23-26 usage-limit outage.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/schema.js';
import { LeaseStore } from './lease-store.js';
import { IncidentStore } from './watchdog-store.js';
import { ALERT_RETRY_MS, PaneWatchdog } from './watchdog.js';
import { resolveWatchdogConfig, type WatchdogConfigInput } from './watchdog-config.js';
import type { StallAlert } from './stall-alert.js';
import type { TmuxController } from './tmux.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const queued = (n: number) => Array.from({ length: n }, () => '← agentbus: New message from system:scheduler via system:peggy (topic: …').join('\n');
const MENU = [
  '  What do you want to do?',
  '  ❯ 1. Stop and wait for limit to reset',
  '    2. Wait here, then continue automatically at 5am',
  '  Enter to confirm · Esc to cancel',
].join('\n');
const limitScreen = (n = 1) => `⏺ Working on it.\n${queued(n)}\n${MENU}`;
const idleScreen = '⏺ Filed.\n✻ Worked for 1s · done 10:01 AM\n❯ ';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function setup(cfg: WatchdogConfigInput = {}) {
  const db = new Database(':memory:');
  runMigrations(db);
  const leaseStore = new LeaseStore(db);
  leaseStore.seedPanes('peggy', [
    { paneId: 'peggy-pool:1', agentId: 'agent:peggy-pool-1' },
    { paneId: 'peggy-pool:2', agentId: 'agent:peggy-pool-2' },
  ]);
  const incidentStore = new IncidentStore(db);
  let nowMs = Date.parse('2026-11-23T08:00:00.000Z');
  const iso = () => new Date(nowMs).toISOString();
  const screens: Record<string, string> = { 'peggy-pool:1': idleScreen, 'peggy-pool:2': idleScreen };
  const tmux = {
    capturePane: vi.fn(async (id: string) => screens[id]!),
    sendKeys: vi.fn(), sendCommand: vi.fn(), killWindow: vi.fn(),
  } as unknown as TmuxController;
  const sent: StallAlert[] = [];
  let sendOk = true;
  const make = (override: WatchdogConfigInput = {}) => new PaneWatchdog({
    poolId: 'peggy', leaseStore, tmux, db, incidentStore, now: () => new Date(nowMs),
    cfg: resolveWatchdogConfig({ alert_contact: 'contact:chris', alert_channel: 'telegram:peggy', ...cfg, ...override }),
    alertSender: async (a) => { if (sendOk) sent.push(a); return sendOk ? { ok: true } : { ok: false, error: 'offline' }; },
  });
  let wd = make();

  const lease = (pane = 1, conversation = `conv-${pane}`) => {
    db.prepare(`UPDATE pool_leases SET state='leased', conversation_id=?, leased_at=?, last_turn_ended_at=NULL WHERE pane_id=?`)
      .run(conversation, iso(), `peggy-pool:${pane}`);
  };
  const deliver = (pane = 1) => {
    nowMs += 1;
    db.prepare(`INSERT INTO message_queue (id, created_at, updated_at, channel, topic, sender, recipient, priority, status, payload, metadata, retry_count, acked_at)
      VALUES (?, ?, ?, 'system:peggy', 'general', 'system:scheduler', ?, 'normal', 'delivered', '{}', '{}', 0, ?)`)
      .run(randomUUID(), iso(), iso(), `agent:peggy-pool-${pane}`, iso());
  };
  const endTurn = (pane = 1) => { nowMs += 1; leaseStore.markTurnEnded('peggy', `peggy-pool:${pane}`, iso()); };
  /** Samples every 30 s for `ms`, calling `each` before every sample. */
  const run = async (ms: number, each?: (i: number) => void) => {
    for (let i = 0; i < ms / 30_000; i++) {
      nowMs += 30_000;
      each?.(i);
      await wd.sampleOnce();
    }
  };
  return {
    db, leaseStore, incidentStore, tmux, sent, screens, lease, deliver, endTurn, run,
    restart: (override: WatchdogConfigInput = {}) => { wd = make(override); },
    setSendOk: (ok: boolean) => { sendOk = ok; },
    jump: (ms: number) => { nowMs += ms; },
  };
}

describe('usage-limit menu', () => {
  it('alerts within about a minute, in plain words, with the reset time', async () => {
    const t = setup();
    t.lease();
    t.db.prepare(`INSERT INTO conversation_registry (id, contact_id, channel, topic, first_seen, last_seen)
      VALUES ('conv-1', 'system:scheduler', 'system:peggy', 'sched:morning-brief', 'x', 'x')`).run();
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(MIN);
    expect(t.sent).toHaveLength(0);
    await t.run(MIN);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ contact: 'chris', channel: 'telegram:peggy' });
    expect(t.sent[0]!.body).toContain('Pool peggy, pane peggy-pool:1 (system:peggy, topic sched:morning-brief).');
    expect(t.sent[0]!.body).toContain('Claude usage limit reached');
    expect(t.sent[0]!.body).toContain('Reset time shown on screen: 5am.');
    expect(t.incidentStore.list()[0]).toMatchObject({ class: 'known_screen', pattern: 'usage_limit' });
  });

  it('stays one incident and one alert while queued messages keep arriving', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    await t.run(3 * HOUR, (i) => {
      if (i % 20 === 0) t.deliver();
      t.screens['peggy-pool:1'] = limitScreen(1 + Math.floor(i / 20));
    });
    expect(t.incidentStore.list()).toHaveLength(1);
    expect(t.incidentStore.list()[0]!.resolved_at).toBeNull();
    expect(t.sent).toHaveLength(1);
    expect(t.tmux.sendKeys).not.toHaveBeenCalled();
    expect(t.tmux.sendCommand).not.toHaveBeenCalled();
    expect(t.tmux.killWindow).not.toHaveBeenCalled();
  });

  it('reminds only after remind_after_ms', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(6 * HOUR);
    expect(t.sent).toHaveLength(1);
    await t.run(5 * MIN);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.body).toContain('still stuck');
    await t.run(HOUR);
    expect(t.sent).toHaveLength(2);
  });

  it('does not repeat after a restart', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(5 * MIN);
    t.restart();
    await t.run(30 * MIN);
    expect(t.sent).toHaveLength(1);
  });

  it('is one alert for the pool when several panes hit it, or the pane is released and stalls again', async () => {
    const t = setup();
    t.lease(1);
    t.lease(2);
    t.deliver(1);
    t.deliver(2);
    t.screens['peggy-pool:1'] = limitScreen();
    t.screens['peggy-pool:2'] = limitScreen();
    await t.run(5 * MIN);
    t.leaseStore.release('peggy', 'peggy-pool:1');
    await t.run(MIN);
    t.lease(1, 'conv-9');
    t.deliver(1);
    await t.run(30 * MIN);
    expect(t.sent).toHaveLength(1);
  });

  it('keeps the incident open when the menu is closed and the notice scrolls away', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    const notice = '⏺ Automatic continue stopped after repeated usage limit hits · This task';
    t.screens['peggy-pool:1'] = `earlier\n${notice}\n❯ `;
    await t.run(5 * MIN);
    t.screens['peggy-pool:1'] = `❯ \n${queued(3)}`; // the notice and "earlier" are gone; nothing new
    await t.run(30 * MIN);
    expect(t.incidentStore.list()).toHaveLength(1);
    expect(t.incidentStore.list()[0]!.resolved_at).toBeNull();
    expect(t.sent).toHaveLength(1);
  });

  it('alerts afresh for a new stall after a turn has completed', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(5 * MIN);
    t.screens['peggy-pool:1'] = idleScreen;
    t.endTurn();
    await t.run(HOUR);
    expect(t.incidentStore.list()[0]!.resolution).toBe('recovered');
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen(2);
    await t.run(5 * MIN);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.body).toContain('AgentBus alert');
  });

  it('upgrades an unrecognized incident when the menu appears', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    await t.run(7 * MIN);
    expect(t.incidentStore.list()[0]!.class).toBe('unknown_blocked');
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(3 * MIN);
    expect(t.incidentStore.list()).toHaveLength(1);
    expect(t.incidentStore.list()[0]).toMatchObject({ class: 'known_screen', pattern: 'usage_limit' });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.body).toContain('usage limit');
  });

  it('is silent while nothing is waiting on the pane', async () => {
    const t = setup();
    t.lease();
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(HOUR);
    expect(t.sent).toHaveLength(0);
    expect(t.incidentStore.list()).toHaveLength(0);
  });

  it('retries a send that failed, then alerts once', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen();
    t.setSendOk(false);
    await t.run(5 * MIN);
    expect(t.incidentStore.list()[0]!.actions).toEqual([]);
    t.setSendOk(true);
    await t.run(ALERT_RETRY_MS + 10 * MIN);
    expect(t.sent).toHaveLength(1);
    expect(t.incidentStore.list()[0]!.actions.map((a) => a.action)).toEqual(['alert']);
  });

  it.each([
    ['no contact', { alert_contact: '' }],
    ['no channel', { alert_channel: '' }],
    ['a disabled watchdog', { enabled: false }],
  ])('sends nothing with %s', async (_name, cfg) => {
    const t = setup(cfg);
    t.lease();
    t.deliver();
    t.screens['peggy-pool:1'] = limitScreen();
    await t.run(10 * MIN);
    expect(t.sent).toHaveLength(0);
  });
});

describe('unrecognized stalls', () => {
  /** One completed turn, so the pool is known to report turn ends. */
  async function healthy(t: ReturnType<typeof setup>) {
    t.lease();
    t.deliver();
    t.endTurn();
    await t.run(MIN);
  }

  it('records at stall_after_ms and alerts only after alert_after_ms, once', async () => {
    const t = setup();
    await healthy(t);
    t.deliver();
    await t.run(10 * MIN);
    expect(t.incidentStore.list()).toHaveLength(1);
    expect(t.sent).toHaveLength(0);
    await t.run(10 * MIN, (i) => { t.screens['peggy-pool:1'] = `${idleScreen}\n${queued(1 + i)}`; });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.body).toContain('not recognized');
    expect(t.incidentStore.list()).toHaveLength(1);
  });

  it('resolves on new output, and a reopened incident does not alert again', async () => {
    const t = setup();
    await healthy(t);
    t.deliver();
    await t.run(20 * MIN);
    t.screens['peggy-pool:1'] = `${idleScreen}\n~ something new`;
    await t.run(MIN);
    expect(t.incidentStore.list()[0]!.resolution).toBe('recovered');
    await t.run(HOUR);
    expect(t.incidentStore.list().length).toBeGreaterThan(1);
    expect(t.sent).toHaveLength(1);
  });

  it('never alerts for a pane whose turns complete', async () => {
    const t = setup();
    await healthy(t);
    await t.run(2 * HOUR, (i) => { if (i % 40 === 0) { t.deliver(); t.endTurn(); } });
    expect(t.sent).toHaveLength(0);
  });

  it('does not alert in a pool that has never reported a turn end', async () => {
    const t = setup();
    t.lease();
    t.deliver();
    await t.run(HOUR);
    expect(t.incidentStore.list()).toHaveLength(1);
    expect(t.sent).toHaveLength(0);
  });

  it('trusts the recorded hook event after a restart', async () => {
    const t = setup();
    t.db.prepare(`INSERT INTO journal_hook_events (agent_id, event, last_seen_at, count) VALUES ('agent:peggy', 'turn-ended', 'x', 1)`).run();
    t.lease();
    t.deliver();
    await t.run(20 * MIN);
    expect(t.sent).toHaveLength(1);
  });

  it('stays quiet while an approval is pending', async () => {
    const t = setup();
    await healthy(t);
    t.deliver();
    await t.run(7 * MIN);
    t.db.prepare(`INSERT INTO approval_requests (id, adapter_id, agent_id, contact_id, tool_name, summary, status, requested_at, expires_at)
      VALUES ('a', 'cc-pool', 'peggy-pool-1', 'chris', 'Bash', 's', 'pending', 'x', 'x')`).run();
    await t.run(HOUR);
    expect(t.sent).toHaveLength(0);
  });
});
