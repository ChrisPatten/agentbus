/**
 * E106 S106.5 — register bus-core's webhook with the BlueBubbles server.
 *
 *   npx tsx scripts/bluebubbles_register_webhook.ts [--config path] [--bus-url http://192.168.65.1:3000]
 *
 * Reads adapters.bluebubbles from the config, and the server password and webhook
 * token from the environment variables it names (.env next to the config is
 * loaded). Removes stale bus-core webhooks, registers
 * `<bus-url>/api/v1/bluebubbles/webhook?token=...` for new-message,
 * updated-message and message-send-error, and is safe to run again. The token is
 * never printed.
 *
 * The server must allow API webhooks to reach local network addresses (BlueBubbles
 * Server settings, API: "Allow API webhooks to reach local network addresses"),
 * or it refuses the registration of a LAN URL and says so.
 */
import { resolve } from 'node:path';
import { loadConfig } from '../src/config/loader.js';
import { BlueBubblesClient } from '../src/adapters/bluebubbles-client.js';
import { buildWebhookUrl, registerWebhook } from '../src/adapters/bluebubbles-register.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const configPath = resolve(arg('config') ?? process.env['AGENTBUS_CONFIG'] ?? 'config.yaml');
  const busUrl = arg('bus-url') ?? 'http://192.168.65.1:3000';
  const config = loadConfig(configPath);
  const cfg = config.adapters.bluebubbles;
  if (!cfg) throw new Error('adapters.bluebubbles is not configured');
  const password = process.env[cfg.password_env];
  const token = process.env[cfg.webhook_token_env];
  if (!password) throw new Error(`${cfg.password_env} is not set`);
  if (!token) throw new Error(`${cfg.webhook_token_env} is not set`);

  const client = new BlueBubblesClient({ serverUrl: cfg.server_url, password, timeoutMs: cfg.request_timeout_ms });
  const result = await registerWebhook(client, buildWebhookUrl(busUrl, token));
  console.log(
    `BlueBubbles webhook for ${busUrl}/api/v1/bluebubbles/webhook: ${result.created ? 'registered' : 'already registered'}; ` +
      `${result.removed} stale removed, ${result.untouched} other left alone.`,
  );
}

main().catch((err) => {
  // Messages never contain the password or token (the client names paths only).
  console.error(`bluebubbles_register_webhook failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
