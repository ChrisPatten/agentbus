import { describe, it, expect, vi, afterEach } from 'vitest';
import { BlueBubblesClient } from './bluebubbles-client.js';
import { buildWebhookUrl, registerWebhook, WEBHOOK_EVENTS } from './bluebubbles-register.js';

const PASSWORD = 'pw-secret-1';
const TOKEN = 'wh-token-secret-2';

/** A mocked server that keeps a webhook table. */
function server(initial: Array<{ id: number; url: string; events: string[] }>) {
  const table = [...initial];
  let nextId = 100;
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${u.pathname}`);
    const ok = (data: unknown) => new Response(JSON.stringify({ status: 200, message: 'ok', data }));
    if (u.pathname === '/api/v1/webhook' && method === 'GET') return ok(table.map((w) => ({ ...w })));
    if (u.pathname === '/api/v1/webhook' && method === 'POST') {
      const b = JSON.parse(String(init!.body)) as { url: string; events: string[]; blockPrivateAddresses?: boolean };
      expect(b.blockPrivateAddresses).toBe(false);
      const w = { id: nextId++, url: b.url, events: b.events };
      table.push(w);
      return ok(w);
    }
    const del = /\/api\/v1\/webhook\/(\d+)$/.exec(u.pathname);
    if (del && method === 'DELETE') {
      table.splice(table.findIndex((w) => w.id === Number(del[1])), 1);
      return ok(null);
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { table, calls, client: new BlueBubblesClient({ serverUrl: 'http://bb.test:1234', password: PASSWORD, timeoutMs: 1000, fetchImpl }) };
}

afterEach(() => vi.restoreAllMocks());

describe('registerWebhook', () => {
  const desired = buildWebhookUrl('http://192.168.65.1:3000', TOKEN);

  it('leaves exactly one correct webhook when the server holds a stale one, and a second run changes nothing', async () => {
    const s = server([
      { id: 1, url: 'https://old.tailnet.ts.net/api/v1/bluebubbles/webhook?token=OLD', events: ['*'] },
      { id: 2, url: 'http://other.example/hook', events: ['new-message'] },
      { id: 3, url: 'http://192.168.65.1:3000/api/v1/bluebubbles/webhook?token=older', events: ['new-message'] },
    ]);
    const first = await registerWebhook(s.client, desired);
    expect(first).toEqual({ removed: 2, created: true, untouched: 1 });
    const mine = s.table.filter((w) => new URL(w.url).pathname === '/api/v1/bluebubbles/webhook');
    expect(mine).toHaveLength(1);
    expect(mine[0]!.url).toBe(desired);
    expect([...mine[0]!.events].sort()).toEqual([...WEBHOOK_EVENTS].sort());
    expect(s.table.some((w) => w.url === 'http://other.example/hook')).toBe(true);

    const before = JSON.stringify(s.table);
    s.calls.length = 0;
    const second = await registerWebhook(s.client, desired);
    expect(second).toEqual({ removed: 0, created: false, untouched: 1 });
    expect(JSON.stringify(s.table)).toBe(before);
    expect(s.calls).toEqual(['GET /api/v1/webhook']);
  });

  it('replaces the right URL with the wrong events, and removes duplicates', async () => {
    const s = server([
      { id: 1, url: desired, events: ['*'] },
      { id: 2, url: desired, events: [...WEBHOOK_EVENTS] },
    ]);
    await registerWebhook(s.client, desired);
    const mine = s.table.filter((w) => w.url === desired);
    expect(mine).toHaveLength(1);
    expect([...mine[0]!.events].sort()).toEqual([...WEBHOOK_EVENTS].sort());
  });

  it('never exposes the token or password in its result or in a thrown error', async () => {
    const s = server([]);
    const result = await registerWebhook(s.client, desired);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    const bad = new BlueBubblesClient({
      serverUrl: 'http://bb.test:1234', password: PASSWORD, timeoutMs: 1000,
      fetchImpl: (async () => { throw new Error(`connect refused http://bb.test:1234/?password=${PASSWORD}`); }) as typeof fetch,
    });
    const err = await registerWebhook(bad, desired).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain(PASSWORD);
    expect(String((err as Error).message)).not.toContain(TOKEN);
  });

  it('surfaces a server refusal of a LAN URL clearly', async () => {
    const client = new BlueBubblesClient({
      serverUrl: 'http://bb.test:1234', password: PASSWORD, timeoutMs: 1000,
      fetchImpl: (async (_i: unknown, init?: RequestInit) =>
        (init?.method ?? 'GET') === 'GET'
          ? new Response(JSON.stringify({ status: 200, data: [] }))
          : new Response(JSON.stringify({ status: 400, message: 'Bad request', error: { message: 'Webhooks registered through the API cannot target local network addresses' } }), { status: 400 })) as typeof fetch,
    });
    await expect(registerWebhook(client, desired)).rejects.toThrow(/local network addresses/);
  });
});
