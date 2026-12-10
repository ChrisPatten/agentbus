/**
 * BlueBubbles webhook registration (E106, S106.5): the logic behind
 * `scripts/bluebubbles_register_webhook.ts`, kept here so it is testable.
 *
 * Idempotent: afterwards the server holds exactly one webhook pointing at
 * bus-core's webhook route, the desired one. Webhooks that point at a bus-core
 * webhook URL (path `/api/v1/bluebubbles/webhook`) with a different host,
 * token or event list are removed; webhooks for other receivers are left alone.
 * The token is part of the URL, so nothing here ever returns or logs a full URL.
 */
import type { BlueBubblesClient } from './bluebubbles-client.js';
import { BLUEBUBBLES_WEBHOOK_PATH } from './bluebubbles-util.js';

/** E107 added the four group events; the adapter ignores them while `groups.enabled` is false. */
export const WEBHOOK_EVENTS = [
  'new-message',
  'updated-message',
  'message-send-error',
  'participant-added',
  'participant-removed',
  'participant-left',
  'group-name-change',
] as const;

export interface RegisterResult {
  /** Stale bus-core webhooks deleted. */
  removed: number;
  /** True when the desired webhook was created (false: it was already correct). */
  created: boolean;
  /** Webhooks for other receivers, left untouched. */
  untouched: number;
}

/** `http://host:port` + route + `?token=...`. */
export function buildWebhookUrl(busUrl: string, token: string): string {
  return `${busUrl.replace(/\/+$/, '')}${BLUEBUBBLES_WEBHOOK_PATH}?token=${encodeURIComponent(token)}`;
}

function isBusWebhook(url: string): boolean {
  try {
    return new URL(url).pathname === BLUEBUBBLES_WEBHOOK_PATH;
  } catch {
    return false;
  }
}

function sameEvents(a: string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');
}

export async function registerWebhook(client: BlueBubblesClient, desiredUrl: string): Promise<RegisterResult> {
  const existing = await client.listWebhooks();
  let removed = 0;
  let untouched = 0;
  let correct = false;
  for (const w of existing) {
    if (!isBusWebhook(w.url)) {
      untouched++;
      continue;
    }
    if (w.url === desiredUrl && sameEvents(w.events, WEBHOOK_EVENTS) && !correct) {
      correct = true;
      continue;
    }
    await client.deleteWebhook(w.id);
    removed++;
  }
  if (!correct) await client.createWebhook(desiredUrl, [...WEBHOOK_EVENTS]);
  return { removed, created: !correct, untouched };
}
