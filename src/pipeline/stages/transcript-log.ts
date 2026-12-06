import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppConfig } from '../../config/schema.js';
import type { PipelineStage } from '../types.js';
import { isMainConversation } from '../../app/main.js';

/**
 * Stage 80 — Transcript Log (critical: false)
 *
 * Last stage in the pipeline. Writes session state and message transcripts
 * to SQLite. All DB calls use better-sqlite3 (synchronous), so there is no
 * async interleaving risk within this stage.
 *
 * Prerequisite: ctx.conversationId must be set by Stage 70 (route-resolve).
 * If it is null (e.g. route-resolve was skipped or ran out of order) the
 * stage emits a warning and returns ctx unchanged rather than crashing — the
 * pipeline continues and the caller loses only the transcript row.
 *
 * Session lifecycle (per conversation_id):
 *   - No active session → INSERT a new session row.
 *   - Active session, gap ≤ session_idle_threshold_ms → extend (UPDATE
 *     last_activity + increment message_count).
 *   - Active session, gap > threshold:
 *       · headless-managed session (claude_session_id IS NOT NULL) → extend.
 *         E20 headless sessions are long-lived and never torn down on idle;
 *         the same claude_session_id resumes across pauses. Journaling (not
 *         teardown) captures durable knowledge while paused.
 *       · app Main (E69) → extend. Main rotates on its own idle period
 *         (SessionTracker), never on this gap.
 *       · otherwise (MCP cc.ts path) → end old (set ended_at), INSERT new.
 *
 * After session resolution:
 *   - Upserts conversation_registry (sets last_seen on every message).
 *   - Inserts a transcripts row with the envelope body and full metadata
 *     blob (includes dedup_key, priority_score, raw_received_at, etc.).
 *
 * Registered as critical: false — a DB error here logs to stderr but does
 * not abort delivery. The dedup stage already recorded the key in its
 * in-memory Map so the message will not be re-processed even if the
 * transcript row is missing.
 */
export function createTranscriptLog(db: Database.Database, config: AppConfig): PipelineStage {
  return async (ctx) => {
    const e = ctx.envelope;
    const now = new Date().toISOString();
    const idleThresholdMs = config.memory.session_idle_threshold_ms;

    // The author, for the transcript row.
    const authorId = e.sender.startsWith('contact:')
      ? e.sender.slice('contact:'.length)
      : e.sender;
    // The conversation's contact, for the session and registry rows: the
    // author, or a guest's inviter (E21 reply-all), whose conversation it joins.
    const contactId = ctx.conversationContactId ?? authorId;

    if (!ctx.conversationId) {
      console.warn('[pipeline:transcript-log] ctx.conversationId is null — skipping transcript');
      return ctx;
    }
    const conversationId = ctx.conversationId;
    const boundSessionId = e.channel === 'app' && typeof e.metadata?.['bound_session_id'] === 'string'
      ? e.metadata['bound_session_id'] : null;

    // The owning agent's route target recipientId (e.g. "agent:pokeclaude",
    // "agent:peggy-pool-3"), if this batch is headed to a cc-headless or
    // cc-pool agent — null otherwise (E23, extended for cc-pool in E48).
    // Stamped on session creation so journaling dispatch/`/clear`/`/cost` can
    // route to the owning agent's own runner/threshold_ms instead of a single
    // global. For cc-pool, Stage ~72's pool-route-resolve stage has already
    // rewritten the route's recipientId from the pool's logical agent id
    // (e.g. "agent:peggy") to the concrete leased pane's own id by the time
    // this stage runs, so what's stamped here is always the specific pane
    // that is actually handling (or will handle) this conversation.
    const agentId =
      ctx.routes.find((r) => r.adapterId === 'cc-headless' || r.adapterId === 'cc-pool')
        ?.recipientId ?? null;

    // Find active session for this conversation
    const activeSession = boundSessionId ? undefined : db
      .prepare(
        `SELECT id, last_activity, claude_session_id FROM sessions
         WHERE conversation_id = ? AND ended_at IS NULL
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .get(conversationId) as
      | { id: string; last_activity: string; claude_session_id: string | null }
      | undefined;

    let sessionId: string;

    if (boundSessionId) {
      const bound = db.prepare(`SELECT id FROM sessions WHERE id = ? AND conversation_id = ? AND contact_id = ? AND ended_at IS NULL`)
        .get(boundSessionId, conversationId, contactId);
      if (!bound) return null;
      sessionId = boundSessionId;
      db.prepare(`UPDATE sessions SET last_activity = ?, message_count = message_count + 1 WHERE id = ?`).run(now, sessionId);
    } else if (!activeSession) {
      // No active session — create one, counting this first message
      sessionId = randomUUID();
      db.prepare(
        `INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity, message_count, agent_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(sessionId, conversationId, e.channel, contactId, now, now, agentId);
      ctx.sessionCreated = true;
    } else {
      const lastActivity = new Date(activeSession.last_activity).getTime();
      const gapMs = Date.now() - lastActivity;

      // Headless-managed sessions (claude_session_id set by cc-headless only)
      // are long-lived: a gap never tears them down, it just extends them.
      const isHeadless = activeSession.claude_session_id !== null;

      if (gapMs > idleThresholdMs && !isHeadless && !isMainConversation(db, conversationId)) {
        // Gap exceeded threshold (legacy MCP path) — end old session, start new,
        // counting this first message.
        db.prepare(`UPDATE sessions SET ended_at = ? WHERE id = ?`).run(now, activeSession.id);
        sessionId = randomUUID();
        db.prepare(
          `INSERT INTO sessions (id, conversation_id, channel, contact_id, started_at, last_activity, message_count, agent_id)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        ).run(sessionId, conversationId, e.channel, contactId, now, now, agentId);
        ctx.sessionCreated = true;
      } else {
        // Extend existing session (gap within threshold, or a long-lived
        // headless session resuming after a pause).
        sessionId = activeSession.id;
        db.prepare(
          `UPDATE sessions SET last_activity = ?, message_count = message_count + 1 WHERE id = ?`,
        ).run(now, sessionId);
      }
    }

    ctx.sessionId = sessionId;

    // Upsert conversation_registry
    if (boundSessionId) {
      db.prepare(`UPDATE conversation_registry SET last_seen = ? WHERE id = ?`).run(now, conversationId);
    } else {
      db.prepare(
        `INSERT INTO conversation_registry (id, contact_id, channel, topic, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`,
      ).run(conversationId, contactId, e.channel, e.topic, now, now);
    }

    // Insert transcript row
    db.prepare(
      `INSERT INTO transcripts (id, message_id, conversation_id, session_id, created_at, channel, contact_id, direction, body, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, json(?))`,
    ).run(
      randomUUID(),
      e.id,
      conversationId,
      sessionId,
      now,
      e.channel,
      authorId,
      'inbound',
      e.payload.type === 'reaction'
        ? `[reaction:${e.payload.removed ? 'removed' : 'added'} ${e.payload.emoji} → ${e.payload.target_message_id}]`
        : e.payload.body,
      JSON.stringify(e.metadata),
    );

    return ctx;
  };
}
