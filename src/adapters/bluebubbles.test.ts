/**
 * E106 — BlueBubbles adapter and webhook route, against a mocked server.
 *
 * Payloads in ./fixtures/bluebubbles are shaped like real BlueBubbles Server
 * 1.9.9 responses (recorded read-only on 2026-12-10 and redacted).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../db/schema.js';
import { MessageQueue } from '../core/queue.js';
import { AdapterRegistry } from '../core/registry.js';
import { createHttpServer } from '../http/api.js';
import { PipelineEngine } from '../pipeline/engine.js';
import { normalize } from '../pipeline/stages/normalize.js';
import { createRouteResolve } from '../pipeline/stages/route-resolve.js';
import { createContactResolve } from '../pipeline/stages/contact-resolve.js';
import { createTranscriptLog } from '../pipeline/stages/transcript-log.js';
import { AppConfigSchema, type AppConfig } from '../config/schema.js';
import type { MessageEnvelope } from '../types/envelope.js';
import { BlueBubblesAdapter } from './bluebubbles.js';

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/bluebubbles/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;

const PASSWORD = 'test-server-password-xyz';
const TOKEN = 'test-webhook-token-abc123';
const ENV = { BLUEBUBBLES_PASSWORD: PASSWORD, BLUEBUBBLES_WEBHOOK_TOKEN: TOKEN };

interface Call { method: string; path: string; query: URLSearchParams; json?: Record<string, unknown>; form?: FormData }

/** A fake BlueBubbles server: records calls, answers from `handlers`. */
function fakeServer() {
  const calls: Call[] = [];
  const handlers: Array<(c: Call) => { status?: number; body?: unknown; bytes?: Uint8Array } | undefined> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = { method: init?.method ?? 'GET', path: url.pathname.replace('/api/v1/', ''), query: url.searchParams };
    if (typeof init?.body === 'string') call.json = JSON.parse(init.body) as Record<string, unknown>;
    else if (init?.body instanceof FormData) call.form = init.body;
    calls.push(call);
    for (const h of handlers) {
      const r = h(call);
      if (r) {
        if (r.bytes) return new Response(r.bytes as BodyInit, { status: r.status ?? 200 });
        return new Response(JSON.stringify(r.body ?? { status: r.status ?? 200, message: 'Success', data: {} }), { status: r.status ?? 200 });
      }
    }
    if (call.path === 'ping') return new Response(JSON.stringify({ status: 200, message: 'Ping received!', data: 'pong' }));
    if (call.path === 'server/info') return new Response(JSON.stringify(fixture('server-info')));
    if (call.path === 'message/text' || call.path === 'message/attachment') {
      const guid = `sent-${calls.length}`;
      return new Response(JSON.stringify({ status: 200, message: 'Message sent!', data: { guid, tempGuid: call.json?.['tempGuid'] ?? call.form?.get('tempGuid') } }));
    }
    return new Response(JSON.stringify({ status: 200, message: 'Success', data: {} }));
  }) as typeof fetch;
  return { calls, handlers, fetchImpl, sends: () => calls.filter((c) => c.path === 'message/text') };
}

function makeConfig(tmp: string, overrides: Record<string, unknown> = {}): AppConfig {
  return AppConfigSchema.parse({
    bus: { http_port: 3000, db_path: ':memory:', host: '127.0.0.1' },
    memory: {},
    adapters: {
      bluebubbles: { server_url: 'http://192.168.65.2:1234', agent: 'peggy', send_paths: [join(tmp, 'send')], ...overrides },
    },
    contacts: {
      chris: { id: 'chris', displayName: 'Chris', platforms: { bluebubbles: { handle: ['(617) 555-0101', 'Chris.Test@Example.com'] } } },
      kate: { id: 'kate', displayName: 'Kate', platforms: {} },
    },
    topics: ['general'],
    agents: { 'agent:peggy': { media: { download_path: join(tmp, 'media'), ttl_seconds: 3600 } } },
    pipeline: {
      routes: [{ match: { channel: 'imessage:peggy' }, target: { adapterId: 'cc-headless', recipientId: 'agent:peggy' } }],
    },
  } as unknown);
}

function envelope(over: Partial<MessageEnvelope> & { body?: string } = {}): MessageEnvelope {
  const { body, ...rest } = over;
  return {
    id: 'bus-msg-1', timestamp: new Date().toISOString(), channel: 'imessage:peggy', topic: 'general',
    sender: 'agent:peggy', recipient: 'contact:chris', reply_to: null, priority: 'normal',
    payload: { type: 'text', body: body ?? 'Hello' }, metadata: {}, ...rest,
  };
}

describe('BlueBubbles adapter (E106)', () => {
  let db: Database.Database;
  let tmp: string;
  let queue: MessageQueue;
  let registry: AdapterRegistry;
  let server: FastifyInstance;
  let bb: ReturnType<typeof fakeServer>;
  let adapter: BlueBubblesAdapter;
  let logs: string[];
  let failures: Array<{ id: string; reason: string }>;

  async function setup(overrides: Record<string, unknown> = {}, env: Record<string, string | undefined> = ENV) {
    const config = makeConfig(tmp, overrides);
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    queue = new MessageQueue(db);
    registry = new AdapterRegistry();
    const pipeline = new PipelineEngine();
    pipeline.use({ slot: 10, name: 'normalize', stage: normalize });
    pipeline.use({ slot: 20, name: 'contact-resolve', stage: createContactResolve(config) });
    pipeline.use({ slot: 70, name: 'route-resolve', stage: createRouteResolve(config, db) });
    pipeline.use({ slot: 80, name: 'transcript-log', stage: createTranscriptLog(db, config), critical: false });
    bb = fakeServer();
    adapter = new BlueBubblesAdapter({
      config, queue, pipeline, db, registry, instanceConfig: config.adapters.bluebubbles!, env,
      fetchImpl: bb.fetchImpl, sleep: async () => {}, noHealthTimer: true,
      postSendCheckMs: [], onSendFailed: (e, r) => { failures.push({ id: e.id, reason: r }); },
    });
    registry.register(adapter);
    server = await createHttpServer({ queue, registry, config, pipeline, db });
    return config;
  }

  const post = (body: unknown, opts: { token?: string | null; ip?: string } = {}) =>
    server.inject({
      method: 'POST',
      url: `/api/v1/bluebubbles/webhook${opts.token === null ? '' : `?token=${opts.token ?? TOKEN}`}`,
      remoteAddress: opts.ip ?? '192.168.65.2',
      payload: body as object,
    });

  const inbox = () => queue.dequeue('agent:peggy', 'general', 50);

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'bb-'));
    logs = [];
    failures = [];
    for (const m of ['log', 'warn', 'error', 'debug', 'info'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
    }
  });
  afterEach(async () => {
    await server?.close();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  // ── Inbound (S106.2) ───────────────────────────────────────────────────────

  describe('inbound webhook', () => {
    it('turns a new-message from a known handle into one envelope on imessage:peggy from contact:chris', async () => {
      await setup();
      const res = await post(fixture('new-message-direct'));
      expect(res.statusCode).toBe(200);
      await adapter.flush();
      const msgs = inbox();
      expect(msgs).toHaveLength(1);
      const e = msgs[0]!.envelope;
      expect(e.channel).toBe('imessage:peggy');
      expect(e.sender).toBe('contact:chris');
      expect(e.payload).toEqual({ type: 'text', body: 'Good morning, Peggy' });
      expect(e.metadata['chat_guid']).toBe('any;-;+16175550101');
      expect(e.metadata['bb_message_guid']).toBe('AAAAAAAA-0000-4000-8000-000000000001');
      expect(e.metadata['raw_handle']).toBe('+16175550101');
    });

    it('matches an email handle case-insensitively and keeps the raw handle', async () => {
      await setup();
      await post(fixture('new-message-email-handle'));
      await adapter.flush();
      const e = inbox()[0]!.envelope;
      expect(e.sender).toBe('contact:chris');
      expect(e.metadata['raw_handle']).toBe('Chris.Test@Example.com');
    });

    it('answers a wrong token with 401 and produces no envelope', async () => {
      await setup();
      expect((await post(fixture('new-message-direct'), { token: 'nope' })).statusCode).toBe(401);
      expect((await post(fixture('new-message-direct'), { token: null })).statusCode).toBe(401);
      await adapter.flush();
      expect(inbox()).toHaveLength(0);
    });

    it('refuses a source IP outside allowed_source_cidrs', async () => {
      await setup();
      expect((await post(fixture('new-message-direct'), { ip: '10.1.2.3' })).statusCode).toBe(403);
      await adapter.flush();
      expect(inbox()).toHaveLength(0);
    });

    it('allows loopback by default and a configured CIDR', async () => {
      await setup({ allowed_source_cidrs: ['172.20.0.0/16'] });
      expect((await post(fixture('new-message-direct'), { ip: '172.20.9.9' })).statusCode).toBe(200);
      expect((await post(fixture('new-message-unknown'), { ip: '192.168.65.2' })).statusCode).toBe(403);
    });

    it('answers 503 when the webhook token env var is unset, never accepting', async () => {
      await setup({}, { BLUEBUBBLES_PASSWORD: PASSWORD });
      expect((await post(fixture('new-message-direct'))).statusCode).toBe(503);
      await adapter.flush();
      expect(inbox()).toHaveLength(0);
    });

    it('drops an unknown handle without an envelope', async () => {
      await setup();
      expect((await post(fixture('new-message-unknown'))).statusCode).toBe(200);
      await adapter.flush();
      expect(inbox()).toHaveLength(0);
      expect(logs.join('\n')).toContain('unknown handle');
      expect(logs.join('\n')).not.toContain('+16175550199');
    });

    it('ignores an isFromMe echo, a tapback, a group chat, and other event types', async () => {
      await setup();
      for (const f of ['new-message-from-me', 'new-message-tapback', 'new-message-group', 'updated-message', 'message-send-error']) {
        expect((await post(fixture(f))).statusCode).toBe(200);
      }
      await adapter.flush();
      expect(inbox()).toHaveLength(0);
    });

    it('logs a message-send-error at warn level with the tempGuid and reports it in health', async () => {
      await setup();
      await post(fixture('message-send-error'));
      await adapter.flush();
      expect(logs.join('\n')).toMatch(/failed to send/);
      const h = await adapter.health();
      expect((h.details as Record<string, unknown>)['last_send_error']).toBeTruthy();
    });

    it('does not produce a second envelope for a repeated guid', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      await post(fixture('new-message-direct'));
      await adapter.flush();
      expect(inbox()).toHaveLength(1);
    });

    it('answers 200 before the pipeline finishes', async () => {
      await setup();
      const p = adapter.handleWebhookEvent.bind(adapter);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      vi.spyOn(adapter, 'handleWebhookEvent').mockImplementation(async (b) => { await gate; return p(b); });
      const res = await post(fixture('new-message-direct'));
      expect(res.statusCode).toBe(200);
      expect(inbox()).toHaveLength(0);
      release();
      await adapter.flush();
      expect(inbox()).toHaveLength(1);
    });

    it('downloads attachments into the media store', async () => {
      await setup();
      mkdirSync(join(tmp, 'media'), { recursive: true });
      bb.handlers.push((c) => (c.path === 'attachment/att-guid-0001/download' ? { bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) } : undefined));
      await post(fixture('new-message-attachment'));
      await adapter.flush();
      const e = inbox()[0]!.envelope;
      expect(e.payload).toEqual({ type: 'text', body: '[iMessage with no text]' });
      const att = (e.metadata['attachments'] ?? e.metadata['attachment']) as unknown;
      expect(JSON.stringify(att ?? e.metadata)).toContain('photo.png');
      expect(db.prepare('SELECT COUNT(*) AS n FROM attachments').get()).toEqual({ n: 1 });
    });

    it('never logs the webhook token or the server password, even for rejected calls', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      await post(fixture('new-message-direct'), { token: 'wrong-token-value' });
      await post(fixture('new-message-direct'), { ip: '10.9.9.9' });
      await adapter.flush();
      await adapter.send(envelope());
      bb.handlers.push(() => ({ status: 500, body: { status: 500, message: 'boom' } }));
      await adapter.send(envelope({ id: 'bus-msg-2' }));
      const all = logs.join('\n');
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain('wrong-token-value');
      expect(all).not.toContain(PASSWORD);
      expect(all).toContain('/api/v1/bluebubbles/webhook?[redacted]');
    });

    it('redacts the token from the request log line', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      expect(logs.some((l) => l.startsWith('[http] POST /api/v1/bluebubbles/webhook'))).toBe(true);
      expect(logs.join('\n')).not.toContain(`token=${TOKEN}`);
    });

    it('is exempt from the X-Bus-Token header but other routes are not', async () => {
      const config = makeConfig(tmp);
      (config.bus as { auth_token?: string }).auth_token = 'bus-secret';
      db = new Database(':memory:');
      runMigrations(db);
      queue = new MessageQueue(db);
      registry = new AdapterRegistry();
      const pipeline = new PipelineEngine();
      pipeline.use({ slot: 10, name: 'normalize', stage: normalize });
      adapter = new BlueBubblesAdapter({ config, queue, pipeline, db, registry, instanceConfig: config.adapters.bluebubbles!, env: ENV, fetchImpl: bb?.fetchImpl ?? fakeServer().fetchImpl, noHealthTimer: true });
      registry.register(adapter);
      server = await createHttpServer({ queue, registry, config, pipeline, db });
      expect((await post(fixture('new-message-unknown'))).statusCode).toBe(200);
      expect((await post(fixture('new-message-unknown'), { token: 'bad' })).statusCode).toBe(401);
      expect((await server.inject({ method: 'GET', url: '/api/v1/adapters/resolve?channel=x' })).statusCode).toBe(401);
    });
  });

  // ── Outbound (S106.3) ──────────────────────────────────────────────────────

  describe('outbound text', () => {
    it('replies on the chat the contact wrote from, tempGuid = bus message id, Markdown flattened', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      await adapter.flush();
      const r = await adapter.send(envelope({ id: 'bus-msg-42', body: '**Very good**, Mr. Patten.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee `code`.' }));
      expect(r.success).toBe(true);
      const call = bb.sends()[0]!;
      expect(call.json!['chatGuid']).toBe('any;-;+16175550101');
      expect(call.json!['tempGuid']).toBe('bus-msg-42');
      expect(call.json!['method']).toBe('private-api');
      const text = call.json!['message'] as string;
      expect(text).not.toMatch(/\*\*|`|\|/);
      expect(text).toContain('Very good, Mr. Patten.');
      expect(call.query.get('password')).toBe(PASSWORD);
    });

    it('first contact: with no chat on the server, builds any;-;<handle> (macOS 26 naming)', async () => {
      await setup();
      bb.handlers.push((c) => (c.path.startsWith('chat/') && c.method === 'GET' ? { status: 404, body: { status: 404, message: 'The requested resource was not found', error: { message: 'Chat does not exist!' } } } : undefined));
      expect((await adapter.send(envelope())).success).toBe(true);
      expect(bb.sends()[0]!.json!['chatGuid']).toBe('any;-;+16175550101');
    });

    it('first contact: prefers an existing chat for the handle, whichever prefix the server uses', async () => {
      await setup();
      bb.handlers.push((c) => (c.path === `chat/${encodeURIComponent('iMessage;-;+16175550101')}` ? undefined : c.path.startsWith('chat/') && c.method === 'GET' ? { status: 404, body: { status: 404, message: 'nf', error: { message: 'Chat does not exist!' } } } : undefined));
      await adapter.send(envelope());
      expect(bb.sends()[0]!.json!['chatGuid']).toBe('iMessage;-;+16175550101');
      // remembered: no second lookup
      const lookups = bb.calls.filter((c) => c.path.startsWith('chat/') && c.method === 'GET').length;
      await adapter.send(envelope({ id: 'bus-msg-2' }));
      expect(bb.calls.filter((c) => c.path.startsWith('chat/') && c.method === 'GET').length).toBe(lookups);
    });

    it('uses apple-script when private_api is false', async () => {
      await setup({ private_api: false });
      await adapter.send(envelope());
      expect(bb.sends()[0]!.json!['method']).toBe('apple-script');
    });

    it('falls back to AppleScript when a Private API send fails, and reports it', async () => {
      await setup();
      bb.handlers.push((c) => (c.json?.['method'] === 'private-api' && c.path === 'message/text' ? { status: 500, body: { status: 500, message: 'x', error: { message: 'Private API helper is not connected' } } } : undefined));
      expect((await adapter.send(envelope())).success).toBe(true);
      expect(bb.sends().map((c) => c.json!['method'])).toEqual(['private-api', 'apple-script']);
      expect((await adapter.health()).details!['private_api_fallback_at']).toBeTruthy();
    });

    it('retries a 5xx with backoff, using the same tempGuid, then dead-letters as a retryable failure', async () => {
      await setup();
      bb.handlers.push((c) => (c.path === 'message/text' ? { status: 502, body: { status: 502, message: 'bad gateway' } } : undefined));
      const r = await adapter.send(envelope({ id: 'bus-msg-9' }));
      expect(r.success).toBe(false);
      expect(r.retryable).toBe(true);
      expect(bb.sends()).toHaveLength(3);
      expect(new Set(bb.sends().map((c) => c.json!['tempGuid']))).toEqual(new Set(['bus-msg-9']));
    });

    it('does not retry a 4xx, and treats "already queued" as sent', async () => {
      await setup();
      bb.handlers.push(() => ({ status: 400, body: { status: 400, message: 'bad', error: { message: 'Message is already queued to be sent! (Temp GUID: bus-msg-1)' } } }));
      expect((await adapter.send(envelope())).success).toBe(true);
      bb.handlers.length = 0;
      bb.handlers.push(() => ({ status: 400, body: { status: 400, message: 'Bad request' } }));
      const r = await adapter.send(envelope({ id: 'bus-msg-3' }));
      expect(r).toMatchObject({ success: false, retryable: false });
    });

    it('rejects a recipient with no iMessage handle, non-retryably', async () => {
      await setup();
      const r = await adapter.send(envelope({ recipient: 'contact:kate' }));
      expect(r).toMatchObject({ success: false, retryable: false });
      expect(bb.sends()).toHaveLength(0);
    });

    it('appends choices as a numbered list and maps a typed number or label back to [tapped] <label>', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      await adapter.flush();
      inbox().forEach((m) => queue.ack(m.messageId));
      await adapter.send(envelope({ body: 'Shall I book it?', metadata: { choices: ['Yes', 'Not now'] } }));
      expect(bb.sends()[0]!.json!['message']).toBe('Shall I book it?\n\n1. Yes\n2. Not now');

      await post({ type: 'new-message', data: { ...(fixture('new-message-direct')['data'] as object), guid: 'AAAAAAAA-0000-4000-8000-0000000000A1', text: '2' } });
      await adapter.flush();
      const msgs = inbox().filter((m) => m.envelope.metadata['bb_message_guid'] === 'AAAAAAAA-0000-4000-8000-0000000000A1');
      expect(msgs[0]!.envelope.payload).toEqual({ type: 'text', body: '[tapped] Not now' });
      expect(msgs[0]!.envelope.metadata['choice_index']).toBe(1);

      // The prompt is answered: a later "1" is an ordinary message.
      await post({ type: 'new-message', data: { ...(fixture('new-message-direct')['data'] as object), guid: 'AAAAAAAA-0000-4000-8000-0000000000A2', text: '1' } });
      await adapter.flush();
      const later = inbox().filter((m) => m.envelope.metadata['bb_message_guid'] === 'AAAAAAAA-0000-4000-8000-0000000000A2');
      expect(later[0]!.envelope.payload).toEqual({ type: 'text', body: '1' });

      await adapter.send(envelope({ id: 'bus-msg-5', body: 'Which?', metadata: { choices: ['Red', 'Blue'] } }));
      await post({ type: 'new-message', data: { ...(fixture('new-message-direct')['data'] as object), guid: 'AAAAAAAA-0000-4000-8000-0000000000A3', text: 'blue' } });
      await adapter.flush();
      const byLabel = inbox().filter((m) => m.envelope.metadata['bb_message_guid'] === 'AAAAAAAA-0000-4000-8000-0000000000A3');
      expect(byLabel[0]!.envelope.payload).toEqual({ type: 'text', body: '[tapped] Blue' });
    });
  });

  // ── Documents, tapbacks, typing, read (S106.4) ─────────────────────────────

  describe('documents, tapbacks, typing, read receipts', () => {
    it('sends a document through the attachment endpoint, with a caption as follow-up text', async () => {
      await setup();
      mkdirSync(join(tmp, 'send'), { recursive: true });
      const file = join(tmp, 'send', 'memo.pdf');
      writeFileSync(file, 'PDFDATA');
      const r = await adapter.send(envelope({ id: 'bus-doc-1', metadata: { bluebubbles_send: { kind: 'document', path: file, caption: 'The **memo**' } } }));
      expect(r.success).toBe(true);
      const att = bb.calls.find((c) => c.path === 'message/attachment')!;
      expect(att.form!.get('chatGuid')).toBe('any;-;+16175550101');
      expect(att.form!.get('tempGuid')).toBe('bus-doc-1');
      expect(att.form!.get('name')).toBe('memo.pdf');
      expect((att.form!.get('attachment') as File).size).toBe(7);
      expect(bb.sends()[0]!.json!['message']).toBe('The memo');
    });

    it('refuses a document outside send_paths, including through a symlink', async () => {
      await setup();
      mkdirSync(join(tmp, 'send'), { recursive: true });
      writeFileSync(join(tmp, 'secret.txt'), 'x');
      symlinkSync(join(tmp, 'secret.txt'), join(tmp, 'send', 'link.txt'));
      for (const path of [join(tmp, 'secret.txt'), join(tmp, 'send', 'link.txt'), 'relative.txt']) {
        const r = await adapter.send(envelope({ metadata: { bluebubbles_send: { kind: 'document', path } } }));
        expect(r.success).toBe(false);
      }
      expect(bb.calls.filter((c) => c.path === 'message/attachment')).toHaveLength(0);
    });

    it('maps emoji to tapbacks via the private API, finding the chat from the stored inbound message', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      await adapter.flush();
      const guid = 'AAAAAAAA-0000-4000-8000-000000000001';
      const cases: Array<[string, string]> = [['❤️', 'love'], ['👍', 'like'], ['👎', 'dislike'], ['😂', 'laugh'], ['‼️', 'emphasize'], ['❓', 'question']];
      for (const [emoji, name] of cases) await adapter.react(guid, emoji);
      const reacts = bb.calls.filter((c) => c.path === 'message/react');
      expect(reacts.map((c) => c.json!['reaction'])).toEqual(cases.map((c) => c[1]));
      expect(reacts[0]!.json).toMatchObject({ chatGuid: 'any;-;+16175550101', selectedMessageGuid: guid });
    });

    it('looks a message up on the server when it is not stored locally', async () => {
      await setup();
      bb.handlers.push((c) => (c.path === 'message/other-guid' ? { body: { status: 200, message: 'ok', data: { guid: 'other-guid', chats: [{ guid: 'any;-;+16175550101' }] } } } : undefined));
      await adapter.react('other-guid', '👍');
      expect(bb.calls.find((c) => c.path === 'message/react')!.json!['chatGuid']).toBe('any;-;+16175550101');
    });

    it('rejects an emoji with no tapback, clearly, and calls nothing', async () => {
      await setup();
      await expect(adapter.react('g', '🎉')).rejects.toThrow(/not an iMessage tapback/);
      expect(bb.calls.filter((c) => c.path === 'message/react')).toHaveLength(0);
    });

    it('rejects a tapback when the private API is off', async () => {
      await setup({ private_api: false });
      await expect(adapter.react('g', '👍')).rejects.toThrow(/Private API/);
    });

    it('starts typing for a contact, stops it when the reply goes out, then marks the chat read', async () => {
      await setup();
      await post(fixture('new-message-direct'));
      await adapter.flush();
      adapter.startTyping('chris', 'imessage:peggy');
      adapter.startTyping('chris', 'imessage:peggy'); // idempotent
      await adapter.send(envelope());
      await vi.waitFor(() => expect(bb.calls.some((c) => c.path.endsWith('/read'))).toBe(true));
      const typing = bb.calls.filter((c) => c.path.endsWith('/typing'));
      expect(typing.map((c) => c.method)).toEqual(['POST', 'DELETE']);
      expect(bb.calls.find((c) => c.path.endsWith('/read'))!.method).toBe('POST');
    });

    it('does no typing or read calls with the private API off', async () => {
      await setup({ private_api: false });
      adapter.startTyping('chris', 'imessage:peggy');
      await adapter.send(envelope());
      expect(bb.calls.filter((c) => c.path.endsWith('/typing') || c.path.endsWith('/read'))).toHaveLength(0);
    });
  });

  // ── Delivery tracking: a 200 is provisional ───────────────────────────────

  describe('send delivery tracking', () => {
    const sentRow = (over: Record<string, unknown> = {}) => ({ ...(fixture('updated-message')['data'] as object), guid: 'sent-1', tempGuid: 'bus-msg-1', isFromMe: true, error: 0, ...over });

    async function sendOne() {
      await setup();
      await adapter.send(envelope());
      // the fake server answers the send with guid "sent-<n>"
      return bb.sends()[0]!.json!['tempGuid'] as string;
    }

    it('records a send as provisional until the server says more', async () => {
      await sendOne();
      expect((await adapter.health()).details!['sends']).toMatchObject({ provisional: 1, delivered: 0, failed: 0 });
    });

    it('marks it delivered from an updated-message', async () => {
      await sendOne();
      await post({ type: 'updated-message', data: sentRow({ isDelivered: true }) });
      await adapter.flush();
      expect((await adapter.health()).details!['sends']).toMatchObject({ delivered: 1, provisional: 0 });
    });

    it('a message-send-error after a 200 marks the send failed, logs it, reports it once and shows it in status', async () => {
      await sendOne();
      const evt = { type: 'message-send-error', data: sentRow({ error: 22, isDelivered: false }) };
      await post(evt);
      await post({ type: 'updated-message', data: sentRow({ error: 22, isDelivered: false }) });
      await adapter.flush();
      const d = (await adapter.health()).details!;
      expect(d['sends']).toMatchObject({ failed: 1, provisional: 0 });
      expect(d['last_send_failure']).toMatchObject({ bus_message_id: 'bus-msg-1', error_code: 22 });
      expect(String((d['last_send_error'] as { message: string }).message)).toContain('stays failed until retried');
      expect(logs.join('\n')).toMatch(/failed in Messages after the server accepted it \(error 22\)/);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ id: 'bus-msg-1' });
      expect(bb.sends()).toHaveLength(1); // no automatic resend
    });

    it('catches a late failure with the post-send check of the message row', async () => {
      await setup();
      (adapter as unknown as { deps: { postSendCheckMs: number[] } }).deps.postSendCheckMs = [10];
      bb.handlers.push((c) => (c.path.startsWith('message/sent-') && c.method === 'GET' ? { body: { status: 200, message: 'ok', data: { guid: 'sent-x', error: 22, isDelivered: false } } } : undefined));
      await adapter.send(envelope());
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      expect((await adapter.health()).details!['sends']).toMatchObject({ failed: 1 });
      expect(bb.sends()).toHaveLength(1);
    });

    it('a failed send that is later retried by hand and delivered is recorded as recovered, and clears the error', async () => {
      await sendOne();
      await post({ type: 'message-send-error', data: sentRow({ error: 22 }) });
      await post({ type: 'updated-message', data: sentRow({ error: 0, isDelivered: true }) });
      await adapter.flush();
      const d = (await adapter.health()).details!;
      expect(d['sends']).toMatchObject({ delivered: 1, failed: 0, recovered: 1 });
      expect(d['last_send_error']).toBeUndefined();
    });

    it('ignores updated-message for messages it did not send', async () => {
      await sendOne();
      await post({ type: 'updated-message', data: sentRow({ guid: 'someone-elses', tempGuid: undefined, error: 22 }) });
      await adapter.flush();
      expect((await adapter.health()).details!['sends']).toMatchObject({ failed: 0, provisional: 1 });
      expect(failures).toHaveLength(0);
    });
  });

  // ── Health (S106.1) ────────────────────────────────────────────────────────

  describe('health and status', () => {
    it('reports version, private API and last in/out times when the server is up', async () => {
      await setup();
      await adapter.checkHealth();
      await post(fixture('new-message-direct'));
      await adapter.flush();
      await adapter.send(envelope());
      const h = await adapter.health();
      expect(h.status).toBe('healthy');
      expect(h.details).toMatchObject({ reachable: true, server_version: '1.9.9', private_api_connected: true });
      expect(h.details!['last_inbound_at']).toBeTruthy();
      expect(h.details!['last_outbound_at']).toBeTruthy();
      const res = await server.inject({ method: 'GET', url: '/api/v1/health' });
      expect(res.json().adapters.bluebubbles.details.server_version).toBe('1.9.9');
    });

    it('starts cleanly with the server down; status shows unreachable, nothing crashes', async () => {
      await setup();
      bb.handlers.unshift(() => { throw new TypeError('fetch failed'); });
      await adapter.start();
      await adapter.checkHealth();
      const h = await adapter.health();
      expect(h.status).toBe('unhealthy');
      expect(h.details).toMatchObject({ reachable: false });
      expect(String(h.details!['last_error'])).not.toContain(PASSWORD);
      const res = await server.inject({ method: 'GET', url: '/api/v1/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json().adapters.bluebubbles.status).toBe('unhealthy');
      await adapter.stop();
    });

    it('starts and reports unhealthy when the password env var is missing', async () => {
      await setup({}, { BLUEBUBBLES_WEBHOOK_TOKEN: TOKEN });
      await adapter.start();
      const h = await adapter.health();
      expect(h.status).toBe('unhealthy');
      expect(String(h.details!['last_error'])).toContain('BLUEBUBBLES_PASSWORD is not set');
      expect(await adapter.send(envelope())).toMatchObject({ success: false });
      await adapter.stop();
    });

    it('advertises the imessage:<agent> channel and capabilities', async () => {
      await setup();
      expect(adapter.capabilities).toMatchObject({ channels: ['imessage:peggy'], react: true, typing: true, markRead: true });
      expect(registry.lookupPrimaryByChannel('imessage:peggy')).toBe(adapter);
    });
  });
});
