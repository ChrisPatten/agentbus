import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../db/schema.js';
import { createTopicClassify } from './topic-classify.js';
import type { PipelineContext } from '../types.js';
import type { AppConfig } from '../../config/schema.js';
import type { MessageEnvelope } from '../../types/envelope.js';

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function makeConfig(overrides: Partial<AppConfig['pipeline']> = {}): AppConfig {
  return {
    bus: { http_port: 0, db_path: ':memory:', log_level: 'info' },
    adapters: {},
    contacts: {},
    topics: ['general', 'code', 'health', 'urgent'],
    memory: { summarizer_interval_ms: 60000, session_idle_threshold_ms: 1800000, claude_api_model: 'claude-opus-4-6' },
    pipeline: {
      dedup_window_ms: 30000,
      drop_unrouted: false,
      topic_rules: [],
      priority_weights: { base_score: 0, topic_bonus: 40, vip_sender_bonus: 20, urgency_keyword_bonus: 15 },
      urgency_keywords: [],
      vip_contacts: [],
      routes: [],
      ...overrides,
    },
  } as unknown as AppConfig;
}

function makeCtx(envelope: Partial<MessageEnvelope> = {}, config?: AppConfig): PipelineContext {
  return {
    envelope: {
      id: 'test-id',
      timestamp: new Date().toISOString(),
      channel: 'telegram',
      topic: 'general',
      sender: 'contact:alice',
      recipient: 'agent:claude',
      reply_to: null,
      priority: 'normal',
      payload: { type: 'text', body: 'hello' },
      metadata: {},
      ...envelope,
    },
    contact: null,
    dedupKey: null,
    isSlashCommand: false,
    slashCommand: null,
    topics: [],
    priorityScore: 0,
    routes: [],
    conversationId: null,
    sessionId: null,
    sessionCreated: false,
    config: config ?? makeConfig(),
    db: makeDb(),
  };
}

describe('topic-classify stage', () => {
  it('preserves an authorized app binding to a foreign ordinary topic', async () => {
    const config = makeConfig({ topic_rules: [{ topic: 'code', keywords: ['bug'] }] });
    const ctx = makeCtx({ channel: 'app', topic: 'foreign-topic', payload: { type: 'text', body: 'bug' },
      metadata: { bound_session_id: 'session-id' } }, config);
    const result = await createTopicClassify(config)(ctx);
    expect(result!.envelope.topic).toBe('foreign-topic');
    expect(result!.topics).toEqual(['foreign-topic']);
  });
  it('defaults to general when no rules and topic is general', async () => {
    const stage = createTopicClassify(makeConfig());
    const ctx = makeCtx({ topic: 'general' });
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('general');
    expect(result!.topics).toEqual(['general']);
  });

  it('preserves existing non-general topic that is in config.topics', async () => {
    const stage = createTopicClassify(makeConfig());
    const ctx = makeCtx({ topic: 'code' });
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('code');
    expect(result!.topics).toEqual(['code']);
  });

  it('does not preserve unrecognized non-general topic (applies rules instead)', async () => {
    const stage = createTopicClassify(makeConfig());
    const ctx = makeCtx({ topic: 'unknown-topic' });
    const result = await stage(ctx);
    // unknown-topic is not in config.topics, so it falls through to rules → defaults to general
    expect(result!.envelope.topic).toBe('general');
  });

  it('preserves a per-thread topic (thread:<hash>) even though it is not in config.topics', async () => {
    const config = makeConfig({ topic_rules: [{ topic: 'code', keywords: ['bug'] }] });
    const stage = createTopicClassify(config);
    const ctx = makeCtx(
      { topic: 'thread:abc123def456', payload: { type: 'text', body: 'I found a bug' } },
      config,
    );
    const result = await stage(ctx);
    // Thread topic wins over keyword rules so the email thread keeps its session.
    expect(result!.envelope.topic).toBe('thread:abc123def456');
    expect(result!.topics).toEqual(['thread:abc123def456']);
  });

  it('matches topic by keyword', async () => {
    const config = makeConfig({
      topic_rules: [{ topic: 'code', keywords: ['bug', 'python', 'typescript'] }],
    });
    const stage = createTopicClassify(config);
    const ctx = makeCtx({ topic: 'general', payload: { type: 'text', body: 'I found a bug in the code' } }, config);
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('code');
    expect(result!.topics).toEqual(['code']);
  });

  it('keyword match is case-insensitive', async () => {
    const config = makeConfig({
      topic_rules: [{ topic: 'health', keywords: ['doctor', 'medicine'] }],
    });
    const stage = createTopicClassify(config);
    const ctx = makeCtx({ topic: 'general', payload: { type: 'text', body: 'I need to see a DOCTOR' } }, config);
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('health');
  });

  it('matches topic by regex pattern', async () => {
    const config = makeConfig({
      topic_rules: [{ topic: 'code', pattern: '\\bPR #\\d+\\b' }],
    });
    const stage = createTopicClassify(config);
    const ctx = makeCtx({ topic: 'general', payload: { type: 'text', body: 'Review PR #42 please' } }, config);
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('code');
  });

  it('first matching rule wins', async () => {
    const config = makeConfig({
      topic_rules: [
        { topic: 'code', keywords: ['bug'] },
        { topic: 'urgent', keywords: ['bug'] },
      ],
    });
    const stage = createTopicClassify(config);
    const ctx = makeCtx({ topic: 'general', payload: { type: 'text', body: 'there is a bug' } }, config);
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('code');
  });

  it('falls back to general when no rule matches', async () => {
    const config = makeConfig({
      topic_rules: [{ topic: 'code', keywords: ['typescript'] }],
    });
    const stage = createTopicClassify(config);
    const ctx = makeCtx({ topic: 'general', payload: { type: 'text', body: 'what is for dinner?' } }, config);
    const result = await stage(ctx);
    expect(result!.envelope.topic).toBe('general');
  });

  it('never returns null', async () => {
    const stage = createTopicClassify(makeConfig());
    const ctx = makeCtx();
    const result = await stage(ctx);
    expect(result).not.toBeNull();
  });
});

describe('primary channels are exempt from topic_rules (E83)', () => {
  const rules = [{ topic: 'code', keywords: ['bug', 'deploy'] }];
  const withPrimary = () => ({ ...makeConfig({ topic_rules: rules }), agents: { 'agent:peggy': { pending_context: { channels: ['telegram:peggy'] } } } }) as unknown as AppConfig;

  it('keeps a listed DM in general even when a rule matches, so it stays one conversation', async () => {
    const config = withPrimary();
    const stage = createTopicClassify(config);
    const result = await stage(makeCtx({ channel: 'telegram:peggy', topic: 'general', payload: { type: 'text', body: 'there is a bug in the deploy' } }, config));
    expect(result!.envelope.topic).toBe('general');
    expect(result!.topics).toEqual(['general']);
  });

  it('still applies the rules to an unlisted channel, a group of the listed bot and a thread topic is preserved', async () => {
    const config = withPrimary();
    const stage = createTopicClassify(config);
    for (const channel of ['telegram:pokeclaude', 'telegram:peggy:group:-1001']) {
      const result = await stage(makeCtx({ channel, topic: 'general', payload: { type: 'text', body: 'there is a bug' } }, config));
      expect(result!.envelope.topic).toBe('code');
    }
    const thread = await stage(makeCtx({ channel: 'telegram:peggy', topic: 'thread:0123456789abcdef', payload: { type: 'text', body: 'bug' } }, config));
    expect(thread!.envelope.topic).toBe('thread:0123456789abcdef');
  });

  it('changes nothing when no channel is listed', async () => {
    const config = makeConfig({ topic_rules: rules });
    const result = await createTopicClassify(config)(makeCtx({ channel: 'telegram:peggy', payload: { type: 'text', body: 'bug' } }, config));
    expect(result!.envelope.topic).toBe('code');
  });
});


describe('schedule topics (sched:<slug>)', () => {
  const rules = [{ topic: 'code', keywords: ['bug'] }];
  const config = { ...makeConfig({ topic_rules: rules }), agents: { 'agent:peggy': { pending_context: { channels: ['telegram:peggy'] } } } } as unknown as AppConfig;
  const run = async (envelope: Partial<MessageEnvelope>, trusted = false) => {
    const ctx = makeCtx({ payload: { type: 'text', body: 'there is a bug' }, ...envelope }, config);
    if (trusted) ctx.trustedTopic = true;
    return (await createTopicClassify(config)(ctx))!;
  };

  it.each(['system', 'system:peggy'])('keeps one posted on the system channel %s, ahead of topic_rules', async (channel) => {
    const result = await run({ channel, topic: 'sched:paper-inbox' });
    expect(result.envelope.topic).toBe('sched:paper-inbox');
    expect(result.topics).toEqual(['sched:paper-inbox']);
  });

  it.each(['telegram:peggy', 'telegram:peggy:group:-1001', 'email:peggy'])('keeps a bus-assigned one on %s', async (channel) => {
    expect((await run({ channel, topic: 'sched:weekly-review' }, true)).envelope.topic).toBe('sched:weekly-review');
  });

  it('does not let outside input pick a conversation', async () => {
    expect((await run({ channel: 'telegram:peggy', topic: 'sched:morning-brief' })).envelope.topic).toBe('general');
    expect((await run({ channel: 'email', topic: 'sched:morning-brief' })).envelope.topic).toBe('code');
    expect((await run({ channel: 'systemic', topic: 'sched:morning-brief' })).envelope.topic).toBe('code');
  });

  it('treats a bare prefix as an unrecognized topic', async () => {
    expect((await run({ channel: 'system:peggy', topic: 'sched:' })).envelope.topic).toBe('code');
  });

  it('still rewrites other unrecognized topics from trusted sources', async () => {
    expect((await run({ channel: 'telegram:peggy', topic: 'reports' }, true)).envelope.topic).toBe('general');
  });
});
