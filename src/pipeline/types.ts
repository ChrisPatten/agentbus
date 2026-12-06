import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { MessageEnvelope } from '../types/envelope.js';
import type { AppConfig } from '../config/schema.js';

/**
 * Reserved topic prefix that encodes a per-thread identity (e.g. an email
 * thread). A topic like `thread:<hash>` makes route-resolve compute a distinct
 * conversation_id per thread without the topic having to be a configured label.
 * topic-classify preserves these verbatim; priority-score does not treat them as
 * a classified non-general topic for the topic_bonus.
 */
export const THREAD_TOPIC_PREFIX = 'thread:';

/** True when a topic encodes a per-thread identity (see THREAD_TOPIC_PREFIX). */
export function isThreadTopic(topic: string): boolean {
  return topic.startsWith(THREAD_TOPIC_PREFIX);
}

/**
 * Reserved topic prefix for a schedule's own conversation (`sched:<slug>`, see
 * src/scheduler/default-topic.ts). topic-classify preserves one only from a
 * trusted source: a system channel, or bus code that sets `trustedTopic`.
 */
export const SCHEDULE_TOPIC_PREFIX = 'sched:';

/** True when a topic names a schedule's own conversation (see SCHEDULE_TOPIC_PREFIX). */
export function isScheduleTopic(topic: string): boolean {
  return topic.startsWith(SCHEDULE_TOPIC_PREFIX) && topic.length > SCHEDULE_TOPIC_PREFIX.length;
}

/** True for the bus's internal channels (`system`, `system:<name>`), which no chat platform delivers to. */
export function isSystemChannel(channel: string): boolean {
  return channel === 'system' || channel.startsWith('system:');
}

/** Map a channel-specific thread key to the reserved `thread:<hash>` topic used for routing. */
export function topicForThreadKey(threadKey: string): string {
  const hash = createHash('sha256').update(threadKey).digest('hex').slice(0, 16);
  return `${THREAD_TOPIC_PREFIX}${hash}`;
}

/**
 * True when `channel` matches `matchChannel` exactly, or is a group derived
 * from it (`${matchChannel}:group:<chatId>`, e.g. a Telegram group under a
 * DM bot instance, E28). Lets a config-declared `match.channel` rule
 * (route-resolve, channel-relay) written against a bot's base DM channel
 * also apply to any group that bot is added to, with no separate per-group
 * rule — matching E28's "one bot instance, one agent" design (a group's
 * messages route to the same agent its DM does, unless a rule explicitly
 * targets the group's exact derived channel).
 */
export function channelMatches(matchChannel: string, channel: string): boolean {
  return channel === matchChannel || channel.startsWith(`${matchChannel}:group:`);
}

/** Resolved contact info attached during contact-resolve stage */
export interface ResolvedContact {
  id: string;
  displayName: string;
  platforms: Record<string, unknown>;
}

/** Parsed slash command info attached during slash-command detect stage */
export interface SlashCommandInfo {
  name: string;
  args: string[];
  argsRaw: string;
  /** True for `//name` — forward to the provider even if the bus defines `name` (E71). */
  forceProvider?: boolean;
}

/** A resolved route target for enqueue */
export interface RouteTarget {
  adapterId: string;
  recipientId: string;
}

/** The mutable context that flows through all pipeline stages */
export interface PipelineContext {
  /** The envelope being built/enriched */
  envelope: MessageEnvelope;
  /** Resolved contact (null if unknown sender) */
  contact: ResolvedContact | null;
  /** Dedup key computed by dedup stage */
  dedupKey: string | null;
  /** Whether this message is a slash command */
  isSlashCommand: boolean;
  /** Parsed slash command info */
  slashCommand: SlashCommandInfo | null;
  /** Classified topics from topic-classify stage */
  topics: string[];
  /** Numeric priority score (0–100) from priority-score stage */
  priorityScore: number;
  /** Resolved route targets from route-resolve stage */
  routes: RouteTarget[];
  /** Conversation ID (sha256 hash) computed during route-resolve */
  conversationId: string | null;
  /** Session ID for transcript logging */
  sessionId: string | null;
  /** Whether Stage 80 created a brand-new session (vs. extending an existing one) */
  sessionCreated: boolean;
  /**
   * The envelope's topic was chosen by bus code (the scheduler, or a reply
   * into a conversation the bus already knows), not by outside input. Set only
   * through `processInbound`'s in-process options; no HTTP caller can set it.
   */
  trustedTopic?: boolean;
  /**
   * The sender is an untrusted guest (a non-contact admitted into an email
   * thread by a trusted contact). Contact-resolve never resolves it, no slash
   * command, follow-up capture, relay or journal-hold notice runs for it. Set
   * only through `processInbound`'s in-process options; no HTTP caller can set it.
   */
  guest?: boolean;
  /**
   * Contact whose conversation this message joins when that is not the
   * sender's own (a guest's message joins its inviter's thread conversation).
   * Route-resolve, pool-route-resolve and transcript-log key the conversation
   * and session on it; the envelope's sender is left as is. In-process only.
   */
  conversationContactId?: string;
  /** Reason the pipeline was aborted (set by the stage returning null) */
  abortReason?: string;
  /** Infrastructure references — stages read these, never mutate */
  config: AppConfig;
  db: Database.Database;
}

/** A pipeline stage: pure async function that transforms context */
export type PipelineStage = (ctx: PipelineContext) => Promise<PipelineContext | null>;

/** Registration record for a stage in the engine */
export interface PipelineStageDefinition {
  name: string;
  /** Execution slot — lower numbers run first (10, 20, 30, … 80) */
  slot: number;
  stage: PipelineStage;
  /** If false, errors in this stage are logged but don't abort. Default: true */
  critical?: boolean;
}
