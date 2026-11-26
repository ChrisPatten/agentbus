/**
 * E52 — the stall alert: wording, and delivery straight through a platform
 * adapter. No queue, agent, pane or model is involved, so it still gets out
 * when every pane is blocked.
 */
import { randomUUID } from 'node:crypto';
import type { AdapterRegistry } from '../core/registry.js';
import type { StallPatternName } from './stall-patterns.js';

/** How long one send may take before it counts as failed and is retried later. */
const SEND_TIMEOUT_MS = 30_000;

export interface StallAlert {
  /** Bare contact id. */
  contact: string;
  channel: string;
  body: string;
}

export type StallAlertSender = (alert: StallAlert) => Promise<{ ok: true } | { ok: false; error: string }>;

export interface StallAlertFacts {
  poolId: string;
  paneId: string;
  /** From the conversation registry. Never message text. */
  conversation: { channel: string; topic: string } | null;
  pattern: StallPatternName | null;
  variant: 'menu' | 'stopped' | null;
  resetsAt: string | null;
  unhandledMs: number;
  waiting: number;
  /** How long the pane has shown no progress. */
  staticMs: number;
  reminder: boolean;
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'under a minute';
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

function cause(f: StallAlertFacts): string {
  if (f.pattern === 'usage_limit') {
    const where = f.variant === 'menu'
      ? 'the pane is waiting at the usage-limit menu'
      : 'Claude stopped in this pane and may not resume on its own';
    const reset = f.resetsAt ? ` Reset time shown on screen: ${f.resetsAt}.` : ' No reset time is shown on screen.';
    return `Claude usage limit reached; ${where}.${reset}`;
  }
  return `not recognized. The pane has shown no progress for ${formatDuration(f.staticMs)}.`;
}

export function formatStallAlert(f: StallAlertFacts): string {
  const where = f.conversation ? ` (${f.conversation.channel}, topic ${f.conversation.topic})` : '';
  const waiting = f.waiting === 1 ? '1 message waiting' : `${f.waiting} messages waiting`;
  return [
    f.reminder ? 'AgentBus reminder: a Claude pane is still stuck.' : 'AgentBus alert: a Claude pane is stuck.',
    `Pool ${f.poolId}, pane ${f.paneId}${where}.`,
    `Cause: ${cause(f)}`,
    `Work unhandled for ${formatDuration(f.unhandledMs)} (${waiting}).`,
    'AgentBus sends no keys to the pane. Check it in tmux.',
  ].join('\n');
}

/** Sends through the channel's platform adapter and reports whether the platform took it. */
export function createStallAlertSender(registry: AdapterRegistry, timeoutMs = SEND_TIMEOUT_MS): StallAlertSender {
  return async ({ contact, channel, body }) => {
    const adapter = registry.lookupPrimaryByChannel(channel);
    if (!adapter) return { ok: false, error: `no adapter for channel "${channel}"` };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`send timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([
        adapter.send({
          id: randomUUID(), timestamp: new Date().toISOString(), channel, topic: 'general', sender: 'system:bus',
          recipient: `contact:${contact}`, reply_to: null, priority: 'high',
          payload: { type: 'text', body }, metadata: { adapter_id: adapter.id, bus_notice: true },
        }),
        timeout,
      ]);
      return result.success ? { ok: true } : { ok: false, error: result.error ?? 'delivery failed' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  };
}
