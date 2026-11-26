import { describe, it, expect, vi } from 'vitest';
import { AdapterRegistry, type AdapterInstance } from '../core/registry.js';
import { createStallAlertSender, formatDuration, formatStallAlert, type StallAlertFacts } from './stall-alert.js';

const facts: StallAlertFacts = {
  poolId: 'peggy', paneId: 'peggy-pool:3', conversation: { channel: 'system:peggy', topic: 'sched:morning-brief' },
  pattern: 'usage_limit', variant: 'menu', resetsAt: '5am', unhandledMs: 130 * 60_000, waiting: 51, staticMs: 0, reminder: false,
};

describe('formatStallAlert', () => {
  it('says plainly that the usage limit was reached, with the reset time', () => {
    expect(formatStallAlert(facts)).toBe([
      'AgentBus alert: a Claude pane is stuck.',
      'Pool peggy, pane peggy-pool:3 (system:peggy, topic sched:morning-brief).',
      'Cause: Claude usage limit reached; the pane is waiting at the usage-limit menu. Reset time shown on screen: 5am.',
      'Work unhandled for 2 h 10 min (51 messages waiting).',
      'AgentBus sends no keys to the pane. Check it in tmux.',
    ].join('\n'));
  });

  it('describes an unrecognized stall and marks a reminder', () => {
    const body = formatStallAlert({ ...facts, pattern: null, variant: null, resetsAt: null, conversation: null, waiting: 1, staticMs: 20 * 60_000, reminder: true });
    expect(body).toContain('AgentBus reminder: a Claude pane is still stuck.');
    expect(body).toContain('Cause: not recognized. The pane has shown no progress for 20 min.');
    expect(body).toContain('(1 message waiting)');
  });

  it('formats durations', () => {
    expect([formatDuration(10_000), formatDuration(60 * 60_000), formatDuration(3 * 86_400_000 + 3_600_000)])
      .toEqual(['under a minute', '1 h 0 min', '3 d 1 h']);
  });
});

describe('createStallAlertSender', () => {
  const adapter = (send: AdapterInstance['send']) => {
    const registry = new AdapterRegistry();
    registry.register({
      id: 'telegram:peggy', name: 'telegram', channels: ['telegram:peggy'], capabilities: { send: true, channels: ['telegram:peggy'] },
      start: async () => {}, stop: async () => {}, health: async () => ({ status: 'healthy' }), send,
    } as unknown as AdapterInstance);
    return registry;
  };
  const alert = { contact: 'chris', channel: 'telegram:peggy', body: 'stuck' };

  it('sends to the contact through the channel adapter', async () => {
    const send = vi.fn(async () => ({ success: true }));
    await expect(createStallAlertSender(adapter(send))(alert)).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'telegram:peggy', topic: 'general', recipient: 'contact:chris', sender: 'system:bus',
      payload: { type: 'text', body: 'stuck' },
    }));
  });

  it('reports a refused send, a throw, a hang and an unknown channel', async () => {
    await expect(createStallAlertSender(adapter(async () => ({ success: false, error: 'blocked' })))(alert))
      .resolves.toEqual({ ok: false, error: 'blocked' });
    await expect(createStallAlertSender(adapter(async () => { throw new Error('offline'); }))(alert))
      .resolves.toEqual({ ok: false, error: 'offline' });
    await expect(createStallAlertSender(adapter(() => new Promise(() => {})), 5)(alert))
      .resolves.toMatchObject({ ok: false });
    await expect(createStallAlertSender(new AdapterRegistry())(alert)).resolves.toMatchObject({ ok: false });
  });
});
