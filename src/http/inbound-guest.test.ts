/**
 * processInbound with `system.guest` (E21 reply-all): an untrusted guest's
 * message joins its inviter's conversation, is never resolved to a contact,
 * and can't run commands, answer follow-up captures, be relayed, or set the
 * reserved guest/reply markers itself.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/schema.js';
import { MessageQueue } from '../core/queue.js';
import { AdapterRegistry } from '../core/registry.js';
import { CommandRegistry } from '../commands/registry.js';
import { PipelineEngine } from '../pipeline/engine.js';
import { normalize } from '../pipeline/stages/normalize.js';
import { createContactResolve } from '../pipeline/stages/contact-resolve.js';
import { createChannelRelay } from '../pipeline/stages/channel-relay.js';
import { slashCommandDetect } from '../pipeline/stages/slash-command.js';
import { createRouteResolve } from '../pipeline/stages/route-resolve.js';
import { createTranscriptLog } from '../pipeline/stages/transcript-log.js';
import { computeConversationId } from '../pipeline/conversation-id.js';
import { processInbound, type InboundMessage } from './api.js';
import type { AppConfig } from '../config/schema.js';

const CHANNEL = 'email:peggy';
const TOPIC = 'thread:0123456789abcdef';

function harness(relays: unknown[] = []) {
  const config = {
    bus: { http_port: 0, db_path: ':memory:', log_level: 'info' },
    adapters: {},
    contacts: {
      chris: { id: 'chris', displayName: 'Chris', platforms: { email: { address: 'chris@example.com' } } },
    },
    topics: ['general'],
    memory: { summarizer_interval_ms: 60000, session_idle_threshold_ms: 1800000, claude_api_model: 'x' },
    pipeline: {
      dedup_window_ms: 30000,
      drop_unrouted: false,
      topic_rules: [],
      priority_weights: { base_score: 0, topic_bonus: 40, vip_sender_bonus: 20, urgency_keyword_bonus: 15 },
      urgency_keywords: [],
      vip_contacts: [],
      relays,
      routes: [{ match: { channel: CHANNEL }, target: { adapterId: 'cc', recipientId: 'agent:peggy' } }],
    },
  } as unknown as AppConfig;
  const db = new Database(':memory:');
  runMigrations(db);
  const queue = new MessageQueue(db);
  const registry = new AdapterRegistry();
  const commandRegistry = new CommandRegistry();
  const handler = vi.fn(async () => ({ body: 'ran' }));
  commandRegistry.register({ name: 'status', description: 'd', usage: '/status', scope: 'bus', handler });
  const pipeline = new PipelineEngine();
  const deps = { queue, pipeline, config, db, registry, commandRegistry };
  pipeline.use({ slot: 10, name: 'normalize', stage: normalize });
  pipeline.use({ slot: 20, name: 'contact-resolve', stage: createContactResolve(config) });
  pipeline.use({ slot: 25, name: 'channel-relay', stage: createChannelRelay(config, deps) });
  pipeline.use({ slot: 40, name: 'slash-command', stage: slashCommandDetect });
  pipeline.use({ slot: 70, name: 'route-resolve', stage: createRouteResolve(config, db) });
  pipeline.use({ slot: 80, name: 'transcript-log', stage: createTranscriptLog(db, config), critical: false });
  return { db, queue, deps, handler, commandRegistry };
}

function guestMessage(body: string, metadata: Record<string, unknown> = {}): InboundMessage {
  // The address deliberately matches the contact's: a guest is never resolved, whatever its address.
  return { channel: CHANNEL, sender: 'chris@example.com', topic: TOPIC, payload: { type: 'text', body }, metadata };
}
const GUEST = { guest: { address: 'bob@other.com', conversationContactId: 'chris' } };

describe('processInbound — guest messages (E21 reply-all)', () => {
  afterEach(() => vi.restoreAllMocks());

  it("joins the inviter's conversation without resolving the sender to a contact", async () => {
    const { queue, deps, db } = harness();
    const res = await processInbound(guestMessage('hello'), deps, GUEST);
    expect(res).toMatchObject({ ok: true, queued: true });
    const env = queue.getById((res as { id: string }).id)!.envelope;
    expect(env.sender).toBe('chris@example.com'); // left as given, not contact:chris
    expect(env.metadata['conversation_id']).toBe(computeConversationId('chris', CHANNEL, TOPIC));
    expect(env.metadata['guest_sender']).toBe('bob@other.com');
    expect(env.metadata['reply_recipient']).toBe('contact:chris');
    const session = db.prepare(`SELECT contact_id FROM sessions`).get() as { contact_id: string };
    expect(session.contact_id).toBe('chris');
  });

  it('never runs a slash command or a pending follow-up capture', async () => {
    const { queue, deps, handler, commandRegistry } = harness();
    commandRegistry.registerFollowUp(CHANNEL, 'chris@example.com', 'status', () => true, 60_000);
    const res = await processInbound(guestMessage('/status now'), deps, GUEST);
    expect(handler).not.toHaveBeenCalled();
    expect(res).toMatchObject({ queued: true });
    const env = queue.getById((res as { id: string }).id)!.envelope;
    expect(env.payload).toEqual({ type: 'text', body: '/status now' });
    expect(env.metadata['slash_command']).toBeUndefined();
  });

  it('is never relayed to another channel', async () => {
    const { db, deps } = harness([{ match: { channel: CHANNEL }, target: { channel: 'telegram:peggy', template: '{{body}}' } }]);
    await processInbound(guestMessage('hello'), deps, GUEST);
    const rows = db.prepare(`SELECT channel FROM message_queue`).all() as Array<{ channel: string }>;
    expect(rows.map((r) => r.channel)).toEqual([CHANNEL]);
  });

  it('a caller cannot set the reserved guest or reply-recipient markers', async () => {
    const { queue, deps } = harness();
    const res = await processInbound(
      { ...guestMessage('hi', { guest_sender: 'x@y.com', reply_recipient: 'contact:kate' }), sender: 'chris@example.com' },
      deps,
    );
    const env = queue.getById((res as { id: string }).id)!.envelope;
    expect(env.sender).toBe('contact:chris');
    expect(env.metadata['guest_sender']).toBeUndefined();
    expect(env.metadata['reply_recipient']).toBeUndefined();
  });
});
