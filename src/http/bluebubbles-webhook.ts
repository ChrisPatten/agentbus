/**
 * POST /api/v1/bluebubbles/webhook?token=<secret> (E106).
 *
 * BlueBubbles cannot set request headers on a webhook, so the shared secret
 * travels in the query string. The route:
 *   1. refuses a source IP outside `allowed_source_cidrs` (403),
 *   2. compares `token` in constant time with the env var named by
 *      `webhook_token_env` (401; 503 when that variable is not set, so an
 *      unconfigured bus never accepts anything),
 *   3. answers 200 at once and processes the event after responding, so a slow
 *      pipeline never makes BlueBubbles retry.
 * The token is never logged: the request-URL log line redacts this route's query
 * (see redactUrlForLog), and nothing here prints `req.url`.
 */
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config/schema.js';
import type { AdapterRegistry } from '../core/registry.js';
import type { BlueBubblesAdapter } from '../adapters/bluebubbles.js';
import { BLUEBUBBLES_WEBHOOK_PATH, ipInCidrs, secretsEqual } from '../adapters/bluebubbles-util.js';

export function registerBlueBubblesWebhook(
  server: FastifyInstance,
  deps: { config: AppConfig; registry: AdapterRegistry; env?: Record<string, string | undefined> },
): void {
  const cfg = deps.config.adapters.bluebubbles;
  if (!cfg?.enabled) return;
  const env = deps.env ?? process.env;

  server.post(BLUEBUBBLES_WEBHOOK_PATH, async (req, reply) => {
    if (!ipInCidrs(req.ip, cfg.allowed_source_cidrs)) {
      console.warn(`[http:bluebubbles] rejected: source ${req.ip} is not in allowed_source_cidrs`);
      return reply.status(403).send({ ok: false, error: 'Forbidden' });
    }
    const adapter = deps.registry.lookup('bluebubbles') as BlueBubblesAdapter | undefined;
    const expected = adapter?.webhookToken ?? env[cfg.webhook_token_env];
    if (!expected) {
      console.error(`[http:bluebubbles] rejected: ${cfg.webhook_token_env} is not set`);
      return reply.status(503).send({ ok: false, error: 'Webhook token is not configured' });
    }
    const q = (req.query as Record<string, unknown> | undefined)?.['token'];
    const provided = typeof q === 'string' ? q : '';
    if (!provided || !secretsEqual(provided, expected)) {
      console.warn(`[http:bluebubbles] rejected: missing or wrong token (from ${req.ip})`);
      return reply.status(401).send({ ok: false, error: 'Unauthorized' });
    }
    if (!adapter || typeof adapter.acceptWebhook !== 'function') {
      return reply.status(503).send({ ok: false, error: 'BlueBubbles adapter is not running' });
    }
    adapter.acceptWebhook(req.body);
    return { ok: true };
  });
}
