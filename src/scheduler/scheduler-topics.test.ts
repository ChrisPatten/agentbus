/**
 * Scheduled jobs keep their `sched:` topic through the real inbound pipeline,
 * so each gets its own conversation.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/schema.js';
import { MessageQueue } from '../core/queue.js';
import { AdapterRegistry } from '../core/registry.js';
import { CommandRegistry } from '../commands/registry.js';
import { PipelineEngine } from '../pipeline/engine.js';
import { normalize } from '../pipeline/stages/normalize.js';
import { createContactResolve } from '../pipeline/stages/contact-resolve.js';
import { createDedup } from '../pipeline/stages/dedup.js';
import { createTopicClassify } from '../pipeline/stages/topic-classify.js';
import { createPriorityScore } from '../pipeline/stages/priority-score.js';
import { createRouteResolve } from '../pipeline/stages/route-resolve.js';
import { createTranscriptLog } from '../pipeline/stages/transcript-log.js';
import { createHttpServer, processInbound } from '../http/api.js';
import { AppConfigSchema } from '../config/schema.js';
import { Scheduler } from './scheduler.js';

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const config = AppConfigSchema.parse({
    bus: { db_path: ':memory:' }, adapters: {}, memory: {}, topics: ['general'],
    contacts: { chris: { id: 'chris', displayName: 'Chris', platforms: {} } },
    agents: { 'agent:peggy': { pending_context: { channels: ['telegram:peggy'] } } },
    schedules: [
      { id: 'brief', cron: '30 6 * * *', channel: 'system:peggy', sender: 'system:scheduler', prompt: 'brief', label: 'Morning Brief' },
      { id: 'review', cron: '0 18 * * 0', channel: 'telegram:peggy', sender: 'system:peggy', prompt: 'review', label: 'Weekly review' },
    ],
  });
  const queue = new MessageQueue(db);
  const registry = new AdapterRegistry();
  const commandRegistry = new CommandRegistry();
  const pipeline = new PipelineEngine();
  pipeline.use({ slot: 10, name: 'normalize', stage: normalize });
  pipeline.use({ slot: 20, name: 'contact-resolve', stage: createContactResolve(config) });
  pipeline.use({ slot: 30, name: 'dedup', stage: createDedup(db, config.pipeline.dedup_window_ms) });
  pipeline.use({ slot: 50, name: 'topic-classify', stage: createTopicClassify(config) });
  pipeline.use({ slot: 60, name: 'priority-score', stage: createPriorityScore(config) });
  pipeline.use({ slot: 70, name: 'route-resolve', stage: createRouteResolve(config, db) });
  pipeline.use({ slot: 80, name: 'transcript-log', stage: createTranscriptLog(db, config), critical: false });
  const deps = { db, config, queue, pipeline, registry, commandRegistry, pauseSet: new Set<string>() };
  const queued = () => db.prepare('SELECT channel, topic, priority, metadata FROM message_queue ORDER BY channel, topic').all() as
    Array<{ channel: string; topic: string; priority: string; metadata: string }>;
  return { db, deps, queued };
}

describe('scheduled topics through the inbound pipeline', () => {
  it('gives each cron schedule its own conversation, on a system channel and on a primary one', async () => {
    const { db, deps, queued } = setup();
    const scheduler = new Scheduler({ ...deps, processInbound });
    scheduler.loadConfig();
    db.prepare(`UPDATE scheduled_items SET fire_at = '2000-01-01T00:00:00.000Z'`).run();

    await scheduler.tick();

    const rows = queued();
    expect(rows.map((r) => [r.channel, r.topic, r.priority])).toEqual([
      ['system:peggy', 'sched:morning-brief', 'normal'],
      ['telegram:peggy', 'sched:weekly-review', 'normal'],
    ]);
    expect(new Set(rows.map((r) => JSON.parse(r.metadata).conversation_id)).size).toBe(2);
  });

  it('keeps the topic of a local script posting to /api/v1/inbound on a system channel', async () => {
    const { deps, queued } = setup();
    const server = await createHttpServer(deps);
    const post = (channel: string, extra: Record<string, unknown> = {}) => server.inject({
      method: 'POST', url: '/api/v1/inbound',
      payload: { channel, sender: 'system:scheduler', topic: 'sched:paper-inbox', payload: { type: 'text', body: `scan ${channel}` }, ...extra },
    });
    await post('system:peggy');
    // No request field can claim the trust bus code has.
    await post('telegram:peggy', { trustedTopic: true, metadata: { trustedTopic: true, scheduled: true } });
    await server.close();
    expect(queued().map((r) => [r.channel, r.topic])).toEqual([
      ['system:peggy', 'sched:paper-inbox'],
      ['telegram:peggy', 'general'],
    ]);
  });
});
