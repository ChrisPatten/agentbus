/**
 * E90/E91 — the Intercom service: surfaces, the follow engine and the event fan-out.
 *
 * A surface (the iPhone web app, later the Compact) follows ONE existing
 * conversation, normally Chris's Telegram DM with Peggy. The engine
 *
 *  - turns a surface `send` into an inbound message that looks exactly like a
 *    Telegram message from the followed contact in the followed chat (same
 *    contact, channel, topic, conversation, session and pane), plus a silent
 *    Telegram echo that is never routed back as inbound or as an agent reply;
 *  - mirrors the conversation's activity (queued, running, idle, E79 status
 *    text) to the surface whoever started the turn;
 *  - opens an interaction window on a surface send and, while it is open,
 *    turns the agent's outbound messages in that conversation into durable
 *    `reply` events. The window closes `interaction_grace_s` after the agent's
 *    turn ends. Nothing else in the conversation reaches the surface.
 *
 * It is not a registry adapter: it owns no delivery channel. DeliveryWorker
 * calls {@link IntercomService.onDelivered}; the typing, tool-status and
 * turn-ended routes call the `on*` activity hooks.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppConfig, IntercomAdapterConfig, IntercomFollowConfig, NotificationsConfig } from '../config/schema.js';
import { shareContextToConversation } from '../app/context-share.js';
import type { MessageEnvelope } from '../types/envelope.js';
import type { AdapterRegistry } from '../core/registry.js';
import type { InboundAbort, InboundMessage, InboundResult, InboundSystemOptions } from '../http/api.js';
import { computeConversationId } from '../pipeline/conversation-id.js';
import { renderSystemBlock } from '../core/system-block.js';
import { VERSION } from '../version.js';
import { CalendarFeed, type CalendarPayload } from './calendar.js';
import { buildDeparture, buildDeskPayload, createPlanSource, deskSignature, liveState, liveTargets, loadCommute, localDay, officeDay, type LiveView, type CommuteConfig, type CommutePlan, type DeskPayload, type DeskSession } from './desk.js';
import { OnMyWayStore } from './on-my-way.js';
import type { LiveSource, LivePrediction } from './mbta.js';
import { resolveGlance, surfaceBody } from './glance.js';
import { createCaptureTranscriber, createTranscriber, VoiceSessions, type Transcriber, type VoiceClient } from './voice.js';
import { CAPTURE_NOTE, CaptureStore, captureMessage, captureStartLabel, type CaptureResult } from './capture.js';
import { agentSpeechText, createSynthesizer, Speaker, speechText, type Synthesizer } from './speech.js';
import {
  acknowledgeNotification, attentionFor, bindingOf, claimReply, expireDue, getNotification, isTerminal, openForSurface, publicNotification, releaseReply, replyMode,
  sweepNotifications, targetsSurface, updateNotification, upsertNotification, listNotifications,
  type Notification, type NotifyInputT, type ReplyBinding, type StateFilter, type UpdateInputT, type UpdateResult, type WriteResult,
} from './notifications-store.js';
import { appendEvent, cursorNeedsReset, eventBounds, getSend, putSend, readEvents, sweepEvents, sweepPairCodes, type StoredEvent } from './store.js';
import {
  SURFACE_PROTOCOL_VERSION, type ActionHandler, type ActionResult, type ConversationMessage, type DeltaFrame, type Device, type DeviceStore,
  type ResourceHub, type ResourceName, type ResourceOp,
} from '../surface/types.js';
import { diffOps } from '../surface/resources.js';
import { conversationIdForEnvelope, messageForLiveAppend } from '../surface/conversations.js';

export const PROTOCOL_VERSION = 1;
export const MAX_SEND_CHARS = 4000;

export interface SocketLike { send(data: string): void; close(code?: number, reason?: string): void; readyState: number; ping?(): void }

export interface Surface {
  id: string;
  profile: string;
  follow: { contact: string; channel: string; topic: string | undefined };
  /** Conversation id of the followed (contact, channel, topic), as the pipeline computes it. */
  conversationId: string;
  /** sha256 of the v1 shared token; empty when the surface has none (E96: devices carry their own credentials). */
  tokenHash: string;
  /** E96 — bare agent ids allowed to publish to this surface. */
  publishers: string[];
  /** Spoken replies allowed on this surface (`surfaces[].speech`); absent means allowed. */
  speech?: boolean;
}

export interface Client {
  socket: SocketLike; surface: Surface; ready: boolean; cursor: number; lastPong: number; clientName?: string;
  /** E96 — the paired device behind this socket (absent for v1 surface-token auth without a device store). */
  device?: Device;
  /** 1 (default) or 2. Only v2 clients receive `delta` and `conversation_append` frames. */
  protocol?: number;
  /** E96 — what the device reports it is showing (`view` frame), e.g. `conversation:<id>`. */
  view?: string | null;
  /** E96 — the rev per resource this socket has been brought to; older frames are not sent again. */
  revs?: Partial<Record<ResourceName, number>>;
  /** E102 — this socket as the speech engine sees it (mute and sleep state, binary sends). Set by the WebSocket route. */
  voice?: VoiceSocket;
  /** Device commands — the ops this client declared in its hello (or a later `capabilities` frame). */
  ops?: DeviceOp[];
}

/** One op a device registered (docs/DEVICE_COMMANDS.md). */
export interface DeviceOp { op: string; usage: string }

/** What `sendCommand` answers: the device's result, or a reason the bus adds (`offline`, `timeout`). */
export type CommandOutcome = { ok: true; data?: unknown } | { ok: false; reason: string; data?: unknown };

export const COMMAND_WAIT_MS = 10_000;
const MAX_OPS = 64;

/** Keeps well-formed `{op, usage}` entries from a hello; anything else is dropped. */
export function parseOps(raw: unknown): DeviceOp[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ops: DeviceOp[] = [];
  for (const o of raw.slice(0, MAX_OPS)) {
    if (!o || typeof o !== 'object') continue;
    const { op, usage } = o as Record<string, unknown>;
    if (typeof op === 'string' && op.length > 0 && op.length <= 40) ops.push({ op, usage: typeof usage === 'string' ? usage.slice(0, 200) : '' });
  }
  return ops;
}

/** E96 — Surface API v2 collaborators. Absent: the service behaves exactly as protocol v1 (shared surface tokens). */
export interface SurfaceApiDeps {
  devices: DeviceStore;
  hub: ResourceHub;
  actions?: ActionHandler;
  /** SHA-256 fingerprint of the surface listener's certificate, for the pairing payload. */
  certFingerprint?: string | null;
  /** Conversations a surface may read (`GET /conversations/:id`, `view`, live appends). Default: only the one it follows. */
  canReadConversation?: (surface: Surface, conversationId: string) => boolean;
}

/** Default faces seeded into an empty `faces` resource. */
const DEFAULT_FACES = ['day', 'status', 'desk'];

export type ActivityState = 'running' | 'queued' | 'idle';
interface Activity { state: ActivityState; status_text: string | null; interaction_id: string | null }

interface Interaction {
  id: string;
  acceptedAt: number;
  firstStatusLogged: boolean;
  firstReplyLogged: boolean;
  closeTimer: NodeJS.Timeout | null;
  /**
   * E105: conversations other than the followed one that this interaction answers (a reply to a notification is
   * injected into the notification's bound conversation). Their agent messages reach the surface as `reply` events
   * while the window is open, and their turn activity and turn end drive it. Keyed by conversation id.
   */
  bound: Map<string, ReplyBinding>;
  /** Spoken replies: the socket that sent this interaction's latest push-to-talk message. Null after a typed send. */
  speak?: {
    to: VoiceSocket; at: number;
    /** E102: the agent has called `speak` for this voice message; the fallback is then not used. */
    spoken: boolean;
    /** E102: the pending fallback (auto-speech of the first reply), cancelled by a `speak` call. */
    fallbackTimer: NodeJS.Timeout | null;
    /** E102: the fallback already ran; later replies are spoken the same way. */
    fallbackRan: boolean;
  } | null;
}

/** E102 — outcome of the agent's `speak` call, as the bus route returns it. */
export type SpeakResult =
  | { ok: true; status: 'spoken' | 'queued'; text: string; surface_id: string; devices: number; echo: string; follow: { channel: string; topic?: string; contact: string }; interaction_message?: boolean }
  | { ok: true; status: 'skipped'; reason: 'asleep' | 'muted' | 'offline' | 'off' }
  | { ok: false; error: string };

interface SurfaceState {
  interaction: Interaction | null;
  activity: Activity;
  staleTimer: NodeJS.Timeout | null;
  quiet: boolean;
  battery: number | null;
}

export interface IntercomDeps {
  config: IntercomAdapterConfig;
  db: Database.Database;
  registry?: Pick<AdapterRegistry, 'lookupPrimaryByChannel'>;
  submitInbound: (message: InboundMessage, system?: InboundSystemOptions) => Promise<InboundResult | InboundAbort>;
  calendar?: CalendarFeed;
  /** E94 — current desk-mode sessions (cc-pool panes). Absent: the desk feed reports none. */
  deskSessions?: () => DeskSession[];
  /** E94 — leave-by timetable; loaded from `adapters.intercom.desk.commute_file` when absent. */
  commute?: CommuteConfig | null;
  /** E94 — office-day plan source; built from `adapters.intercom.desk.plan_file` when absent. */
  plan?: { get(): CommutePlan | null };
  /** Live MBTA predictions for the on-my-way ETA. Absent or null: the scheduled behaviour only. */
  mbta?: LiveSource | null;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (line: string) => void;
  /** E89 — the `notifications` config block (absent or disabled: no notification features). */
  notifications?: NotificationsConfig;
  /** E89 — the full config, for routing the context carry-over into the followed conversation. */
  appConfig?: AppConfig;
  /** E96 — devices, resources and actions. */
  surfaceApi?: SurfaceApiDeps;
  /** E92 — the speech-to-text engine for push-to-talk. Absent: built from `config.voice` and the env; null: voice unavailable. */
  transcriber?: Transcriber | null;
  /** Capture's speech-to-text engine. Absent: built from `config.capture.engine` (`voice`: the push-to-talk one); null: none. */
  captureTranscriber?: Transcriber | null;
  /** Spoken replies — the text-to-speech engine. Absent: built from `config.voice` and the env; null: no speech. */
  synthesizer?: Synthesizer | null;
  /** Capture — the chunk spool and the output folder (each overridden by `capture.spool_dir` / `out_dir`). Absent: Capture is off. */
  captureDirs?: { spool: string; out: string };
}

/** E92 — a socket as push-to-talk and spoken replies see it. */
export interface VoiceSocket extends VoiceClient {
  surface: Surface;
  /** Raw PCM down the socket; false once it is closed. */
  sendBinary(data: Buffer): boolean;
  /** From the device's `state` frame: `volume: 0` or `speech: false`. */
  muted?: boolean;
  /** From the device's `state` frame: `quiet: true` (the Compact sends it while asleep). */
  asleep?: boolean;
  closed?: boolean;
}

export const normalizeTopic = (topic: string | undefined | null): string => (!topic || topic === 'general' ? 'general' : topic);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const bareContact = (id: string) => id.replace(/^contact:/, '');

/** The one-line note the agent sees with every surface message. */
export function agentNote(surfaceId: string, withNotify = false): string {
  const base = `Sent from Intercom (${surfaceId}), a small round glance display. Reply as usual with reply(); keep it to 1-3 sentences, lead with the answer, and pass glance: a plain line of at most 100 characters.`;
  return withNotify ? `${base} ${NOTIFY_GUIDANCE}` : base;
}

/** The per-message line for a push-to-talk message (the long style guide is a separate once-per-session block, E102). */
export const VOICE_NOTE = 'Spoken by push-to-talk: the text is a speech transcript and may contain recognition errors. Answer aloud with speak() following the voice style guide, and put the answer on the screen with reply() and a glance.';

/** N9 — when to raise a dial notification instead of sending a message. */
export const NOTIFY_GUIDANCE =
  'notify() puts a short-lived "needs you soon" item on the dial (leaving time, a bill due today, a draft awaiting approval, a job finished): give it a key so you can resolve it later. ' +
  'Use reply()/send_message for content. When background work started from an Intercom turn finishes, notify with level "info" (or "attention" if a decision is needed) and a key, and reply the result.';

const WRITE_WINDOW_MS = 60_000;
/** Commute alert buttons that mean "I'm catching this train" (labels on E89 notifications and Events; action ids on Events). */
const ON_MY_WAY_LABEL_RE = /^(on my way|taking it)$/i;
const ON_MY_WAY_ACTION_IDS = new Set(['omw', 'taking']);
const DESK_CHECK_MS = 5_000;

export class IntercomService {
  readonly surfaces = new Map<string, Surface>();
  private readonly byTokenHash = new Map<string, Surface>();
  private readonly clients = new Set<Client>();
  private readonly state = new Map<string, SurfaceState>();
  private readonly sendLocks = new Map<string, Promise<void>>();
  /** E102 — push-to-talk message id -> its surface and interaction, so `speak(message_id)` finds the device. */
  private readonly voiceMessages = new Map<string, { surfaceId: string; interactionId: string }>();
  /** E102 — utterances wait their turn per device socket. */
  private readonly speechChains = new WeakMap<object, Promise<void>>();
  private readonly pairHits = new Map<string, number[]>();
  /** Device commands awaiting a `command_result`, by command id. */
  private readonly pendingCommands = new Map<string, { surfaceId: string; settle: (o: CommandOutcome) => void }>();
  /** The ops from each surface's latest hello; kept after the device disconnects so `help` still answers. */
  private readonly opsCache = new Map<string, DeviceOp[]>();
  readonly calendar: CalendarFeed;
  private sweepTimer: NodeJS.Timeout | null = null;
  private calendarTimer: NodeJS.Timeout | null = null;
  private deskTimer: NodeJS.Timeout | null = null;
  private lastDeskSig = '';
  private readonly commute: CommuteConfig | null;
  private readonly plan: { get(): CommutePlan | null };
  private readonly onMyWay: OnMyWayStore;
  private lastCalendarDate = '';
  private readonly writeHits = new Map<string, number[]>();
  /** E92 — push-to-talk recordings per socket. */
  readonly voice: VoiceSessions<VoiceSocket>;
  /** Spoken replies to push-to-talk messages. */
  readonly speaker: Speaker;
  /** Capture — long recordings (null when off). */
  readonly capture: CaptureStore | null;

  constructor(private readonly deps: IntercomDeps) {
    const env = deps.env ?? process.env;
    const transcriber = deps.transcriber !== undefined ? deps.transcriber : createTranscriber(deps.config.voice, env);
    this.voice = new VoiceSessions<VoiceSocket>({
      config: deps.config.voice,
      transcriber,
      submit: (c, clientMsgId, text, engine, notificationId) => notificationId
        ? this.handleVoiceReply(c, clientMsgId, text, engine, notificationId)
        : this.handleSend(c.surface, { client_msg_id: clientMsgId, body: text }, {
          noteLine: VOICE_NOTE,
          metadata: { input: 'voice', transcript_engine: engine },
          echoIcon: '🎙️',
          speakTo: c,
        }),
      preflight: (c, notificationId) => this.voiceReplyCheck(c.surface, notificationId),
      ...(deps.now ? { now: deps.now } : {}),
      log: (l) => this.log(l),
    });
    this.speaker = new Speaker({
      config: deps.config.voice.speech,
      synth: deps.synthesizer !== undefined ? deps.synthesizer : createSynthesizer(deps.config.voice, env),
      log: (l) => this.log(l),
    });
    const cap = deps.config.capture;
    this.capture = cap.enabled && deps.captureDirs
      ? new CaptureStore({
        config: cap, spoolDir: cap.spool_dir || deps.captureDirs.spool, outDir: cap.out_dir || deps.captureDirs.out,
        transcriber: deps.captureTranscriber !== undefined ? deps.captureTranscriber : createCaptureTranscriber(deps.config, env, transcriber),
        language: deps.config.voice.language,
        wake: (r) => this.captureWake(r),
        ...(deps.now ? { now: deps.now } : {}),
        log: (l) => this.log(`capture: ${l}`),
      })
      : null;
    this.calendar = deps.calendar ?? new CalendarFeed(deps.config.calendar);
    this.commute = deps.commute !== undefined ? deps.commute : loadCommute(deps.config.desk.commute_file, (l) => this.log(l));
    this.plan = deps.plan ?? createPlanSource(deps.config.desk.plan_file, (l) => this.log(l));
    this.onMyWay = new OnMyWayStore(deps.db);
    for (const s of deps.config.surfaces) {
      const token = s.token_env ? env[s.token_env] : undefined;
      const tokenOk = !!token && token.length >= 32;
      // E96: with a device store every configured surface is live (devices carry their own credentials);
      // without one a surface needs its v1 shared token, as before.
      if (!tokenOk && !deps.surfaceApi) {
        this.log(`warn: surface "${s.id}" skipped: env ${s.token_env ?? '(token_env)'} is ${token ? 'shorter than 32 characters' : 'not set'}`);
        continue;
      }
      const follow = { contact: bareContact(s.follow.contact), channel: s.follow.channel, topic: s.follow.topic };
      const surface: Surface = {
        id: s.id, profile: s.profile, follow,
        conversationId: computeConversationId(follow.contact, follow.channel, normalizeTopic(follow.topic)),
        tokenHash: tokenOk ? sha256(token) : '',
        publishers: s.publishers,
        speech: s.speech,
      };
      this.surfaces.set(s.id, surface);
      if (surface.tokenHash) this.byTokenHash.set(surface.tokenHash, surface);
      this.state.set(s.id, { interaction: null, activity: { state: 'idle', status_text: null, interaction_id: null }, staleTimer: null, quiet: false, battery: null });
    }
    if (deps.surfaceApi) {
      deps.surfaceApi.devices.syncFromConfig(deps.config.surfaces.map((s) => ({
        id: s.id, profile: s.profile, max_devices: s.max_devices, ...(s.token_env ? { token_env: s.token_env } : {}),
        follow: { contact: bareContact(s.follow.contact), channel: s.follow.channel, ...(s.follow.topic ? { topic: s.follow.topic } : {}) },
      })), env);
      for (const s of this.surfaces.values()) { this.seedFaces(s.id); this.syncNotices(s); this.resetDeviceLinks(s.id); }
    }
  }

  get surfaceApi(): SurfaceApiDeps | undefined { return this.deps.surfaceApi; }

  /** At startup no socket is open: a `device` item left `connected` by a crash or a late close is cleared. */
  private resetDeviceLinks(surfaceId: string): void {
    const hub = this.deps.surfaceApi!.hub;
    try {
      const ops = Object.entries(hub.snapshot(surfaceId, 'device').items)
        .filter(([, d]) => d['connected'] === true)
        .map(([id]) => ({ op: 'patch' as const, id, value: { connected: false } }));
      if (ops.length) hub.apply(surfaceId, 'device', ops);
    } catch (err) { this.log(`warn: device link reset failed for ${surfaceId}: ${String(err)}`); }
  }

  private seedFaces(surfaceId: string): void {
    const hub = this.deps.surfaceApi!.hub;
    try {
      if (Object.keys(hub.snapshot(surfaceId, 'faces').items).length > 0) return;
      hub.apply(surfaceId, 'faces', DEFAULT_FACES.map((id, order) => ({ op: 'set' as const, id, value: { id, order, enabled: true } })));
    } catch (err) { this.log(`warn: faces seed failed for ${surfaceId}: ${String(err)}`); }
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private log(line: string): void { (this.deps.log ?? ((l) => console.log(`[intercom] ${l}`)))(line); }
  private mark(surface: Surface, interaction: Interaction, mark: string): void {
    this.log(JSON.stringify({ evt: 'latency', mark, surface_id: surface.id, interaction_id: interaction.id, ms: this.now() - interaction.acceptedAt }));
  }

  private started = false;

  start(): void {
    // Idempotent: the main port and the surface listener (E96) both mount the routes that start it.
    if (this.started) return;
    this.started = true;
    const sweep = () => {
      try {
        sweepEvents(this.deps.db, this.deps.config.event_retention_days);
        sweepPairCodes(this.deps.db);
      } catch (err) { this.log(`warn: sweep failed: ${String(err)}`); }
    };
    sweep();
    this.notificationTick();
    this.sweepTimer = setInterval(sweep, 60 * 60 * 1000);
    this.sweepTimer.unref();
    // Push the calendar every 5 minutes and at a date change.
    this.calendarTimer = setInterval(() => { void this.pushCalendar(); this.notificationTick(); }, 60_000);
    this.calendarTimer.unref();
    // E94 — desk summary: checked every 5 s, pushed only when it changed, so never more than one per 5 s.
    this.deskTimer = setInterval(() => { void this.pushDesk(); this.surfaceTick(); }, DESK_CHECK_MS);
    this.deskTimer.unref();
    this.capture?.start();
  }

  /** Capture — a recording was saved: tell the agent in the surface's followed conversation (once per capture id). */
  private async captureWake(r: CaptureResult): Promise<void> {
    const surface = this.surfaces.get(r.surfaceId);
    if (!surface) { this.log(`warn: capture ${r.id}: surface ${r.surfaceId} is not configured; no message`); return; }
    const body = captureMessage(r, captureStartLabel(r.startedAt, this.deps.config.capture.timezone));
    const ack = await this.handleSend(surface, { client_msg_id: `capture-${r.id}`.slice(0, 100), body }, {
      noteLine: CAPTURE_NOTE,
      metadata: { input: 'capture', capture_id: r.id, capture_json: r.json },
      echoIcon: '⏺️',
    });
    if (ack['status'] !== 'queued') this.log(`warn: capture ${r.id} message not queued: ${JSON.stringify(ack)}`);
  }

  /** E96 — collaborators that keep computed resources (sessions, approvals, notices) in sync; run on the 5 s tick. */
  private readonly tickHooks: (() => void)[] = [];
  onSurfaceTick(fn: () => void): void { this.tickHooks.push(fn); }

  /** Runs the revocation check and the tick hooks now (also called every 5 s once started). */
  surfaceTick(): void {
    const api = this.deps.surfaceApi;
    if (!api) return;
    // A device revoked from the CLI (another process) loses its sockets within one tick.
    for (const c of [...this.clients]) {
      if (!c.device) continue;
      const d = api.devices.get(c.device.id);
      if (!d || d.revoked_at) this.closeClient(c, 4403, 'revoked');
    }
    for (const fn of this.tickHooks) { try { fn(); } catch (err) { this.log(`warn: surface tick failed: ${String(err)}`); } }
  }

  stop(): void {
    this.started = false;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.calendarTimer) clearInterval(this.calendarTimer);
    if (this.deskTimer) clearInterval(this.deskTimer);
    for (const st of this.state.values()) {
      if (st.staleTimer) clearTimeout(st.staleTimer);
      if (st.interaction?.closeTimer) clearTimeout(st.interaction.closeTimer);
      if (st.interaction?.speak?.fallbackTimer) clearTimeout(st.interaction.speak.fallbackTimer);
    }
    this.sweepTimer = this.calendarTimer = this.deskTimer = null;
    this.voice.stop();
    this.speaker.stop();
    this.capture?.stop();
  }

  // ── Auth ─────────────────────────────────────────────────────────────────

  /** E96 — resolve a credential: a paired device (when the device store is on), else a v1 surface token. */
  authenticate(token: string | undefined): { surface: Surface; device?: Device } | null {
    if (!token) return null;
    const api = this.deps.surfaceApi;
    if (api) {
      const device = api.devices.authenticate(token);
      const surface = device ? this.surfaces.get(device.surface_id) : undefined;
      return device && surface ? { surface, device } : null;
    }
    const surface = this.surfaceForToken(token);
    return surface ? { surface } : null;
  }

  surfaceForToken(token: string | undefined): Surface | null {
    if (!token) return null;
    if (this.deps.surfaceApi) return this.authenticate(token)?.surface ?? null;
    const hash = sha256(token);
    const found = this.byTokenHash.get(hash);
    if (!found) return null;
    return timingSafeEqual(Buffer.from(found.tokenHash), Buffer.from(hash)) ? found : null;
  }

  /** Sliding-window limit on pairing attempts per remote address. */
  pairAllowed(remote: string): boolean {
    const now = this.now();
    const hits = (this.pairHits.get(remote) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= this.deps.config.pair_rate_limit_per_min) { this.pairHits.set(remote, hits); return false; }
    hits.push(now);
    this.pairHits.set(remote, hits);
    if (this.pairHits.size > 1000) for (const [k, v] of this.pairHits) if (v.every((t) => now - t >= 60_000)) this.pairHits.delete(k);
    return true;
  }

  tokenFor(surfaceId: string): string | null {
    const s = this.deps.config.surfaces.find((x) => x.id === surfaceId);
    return s?.token_env ? (this.deps.env ?? process.env)[s.token_env] ?? null : null;
  }

  connectedClients(surfaceId: string): number {
    let n = 0;
    for (const c of this.clients) if (c.surface.id === surfaceId && c.ready) n++;
    return n;
  }

  health(surface: Surface, device?: Device) {
    return {
      ok: true, surface_id: surface.id,
      follow: this.followJson(surface), version: VERSION,
      connected_clients: this.connectedClients(surface.id),
      ...(device ? { device_id: device.id, scope: device.scope, protocol: SURFACE_PROTOCOL_VERSION } : {}),
    };
  }

  followJson(surface: Surface): { contact: string; channel: string; topic?: string; conversation_id: string } {
    return { contact: surface.follow.contact, channel: surface.follow.channel, ...(surface.follow.topic ? { topic: surface.follow.topic } : {}), conversation_id: surface.conversationId };
  }

  // ── Sockets ──────────────────────────────────────────────────────────────

  private raw(socket: SocketLike, frame: Record<string, unknown>): void {
    try { if (socket.readyState === 1) socket.send(JSON.stringify(frame)); } catch { /* the client catches up from its cursor */ }
  }
  sendFrame(client: Client, frame: Record<string, unknown>): void { this.raw(client.socket, frame); }

  /** Complete the handshake: welcome, replay, then the activity snapshot and calendar. */
  async attach(client: Client, cursor: number, clientName?: string, revs?: Partial<Record<ResourceName, number>>): Promise<void> {
    const surface = client.surface;
    const { latest } = eventBounds(this.deps.db, surface.id);
    const reset = cursorNeedsReset(this.deps.db, surface.id, cursor);
    client.cursor = reset ? latest : cursor;
    if (clientName) client.clientName = clientName;
    if (client.ops) this.opsCache.set(surface.id, client.ops);
    const api = this.deps.surfaceApi;
    const v2 = client.protocol === SURFACE_PROTOCOL_VERSION && !!api;
    // Attach-time writes happen first, then pending coalesced deltas go to the other sockets, so no
    // frame is in flight across this resume and this socket sees nothing before its resume frames.
    if (client.device) this.markDevice(client, { connected: true });
    if (v2) api.hub.flush();
    this.clients.add(client);
    this.raw(client.socket, {
      type: 'welcome', version: v2 ? SURFACE_PROTOCOL_VERSION : PROTOCOL_VERSION, surface_id: surface.id, follow: this.followJson(surface),
      latest_seq: latest, reset, server_time: new Date(this.now()).toISOString(),
      ...(v2 ? { device_id: client.device?.id ?? null, scope: client.device?.scope ?? 'interactive', revs: api.hub.revs(surface.id) } : {}),
    });
    if (!reset) this.replay(client);
    // v2: bring each resource up to date (nothing, one coalesced delta, or a reset) before live deltas flow.
    if (v2) {
      client.revs = { ...(revs ?? {}) };
      for (const frame of api.hub.resume(surface.id, revs ?? {})) this.sendDelta(client, frame);
      client.revs = api.hub.revs(surface.id);
    }
    client.ready = true;
    const st = this.state.get(surface.id)!;
    this.raw(client.socket, { type: 'event', event: 'activity', data: st.activity });
    if (st.interaction) this.raw(client.socket, { type: 'event', event: 'interaction', data: { interaction_id: st.interaction.id, state: 'open' } });
    if (this.notificationsOn) {
      // A fresh client gets the full open set without replaying days of history, then the attention summary.
      try {
        for (const n of openForSurface(this.deps.db, surface.id)) this.raw(client.socket, { type: 'event', event: 'notification', data: publicNotification(n) });
        this.raw(client.socket, { type: 'event', event: 'attention', data: attentionFor(this.deps.db, surface.id) });
      } catch (err) { this.log(`warn: notification snapshot failed: ${String(err)}`); }
    }
    try {
      const cal = await this.calendar.today();
      this.lastCalendarDate = cal.date;
      this.lastCalendarPush = this.now();
      this.raw(client.socket, { type: 'event', event: 'calendar', data: cal });
    } catch (err) {
      this.log(`warn: calendar unavailable: ${String(err)}`);
    }
    try { this.raw(client.socket, { type: 'event', event: 'desk', data: await this.desk() }); }
    catch (err) { this.log(`warn: desk snapshot failed: ${String(err)}`); }
  }

  /** E94 — the desk summary (agent sessions, counts, next departure). Read-only; no message text. */
  async desk(now: Date = new Date(this.now())): Promise<DeskPayload> {
    const plan = this.plan.get();
    const tz = this.deps.config.calendar.timezone;
    const date = localDay(now, tz).date;
    const cfg = this.deps.config.desk.mbta;
    const flagged = this.onMyWay.active(date, now.getTime(), cfg.on_my_way_timeout_min);
    const live = await this.liveView(now, plan, flagged);
    for (const t of liveTargets({ now, commute: this.commute, plan, onMyWay: flagged })) {
      if (flagged.has(t.number) && liveState(t.schedMs, live?.get(t.number), now.getTime()) === 'departed') { this.onMyWay.clear(date, t.number); flagged.delete(t.number); }
    }
    return buildDeskPayload({
      now, sessions: this.deps.deskSessions?.() ?? [],
      departure: buildDeparture({ now, commute: this.commute, plan, live, onMyWay: flagged }),
    });
  }

  /** Live predictions for the trains near their departure (or flagged). Null when disabled; an unreachable stop leaves its trains out (unknown). */
  private async liveView(now: Date, plan: CommutePlan | null, flagged: ReadonlySet<string>): Promise<LiveView | null> {
    const src = this.deps.mbta;
    if (!src) return null;
    const targets = liveTargets({ now, commute: this.commute, plan, onMyWay: flagged });
    if (!targets.length) return null;
    const cfg = this.deps.config.desk.mbta;
    const out = new Map<string, LivePrediction | null>();
    for (const side of ['am', 'pm'] as const) {
      const mine = targets.filter((t) => t.side === side);
      if (!mine.length) continue;
      const got = await src.get({ stop: side === 'am' ? cfg.am_stop : cfg.pm_stop, direction: side === 'am' ? 1 : 0 });
      if (got) for (const t of mine) out.set(t.number, got.get(t.number) ?? null);
    }
    return out;
  }

  /** The Commute notification's "On my way" / "Taking it" tap (E89 path): flag that train so the face shows its live ETA. */
  private noteOnMyWay(n: { key: string | null; source: string }, label: string): void {
    if (!ON_MY_WAY_LABEL_RE.test(label.trim()) || n.source.toLowerCase() !== 'commute') return;
    const m = /^commute-(?:am|pm-(\d+))$/.exec(n.key ?? '');
    if (!m) return;
    this.noteOnMyWayTrain(m[1] ?? null);
  }

  /**
   * The commute watcher's urgent Event (Surface v2) fired a button: `commute-am-<date>` with `omw`, or
   * `commute-pm-<date>-<train>` with `taking` (or the "On my way" / "Taking it" label). Flags the train like
   * the notification tap. A tap on another day's Event (local date in the calendar timezone) is ignored.
   */
  noteEventFired(info: { eventId: string; actionId: string; label: string }): void {
    if (!ON_MY_WAY_ACTION_IDS.has(info.actionId) && !ON_MY_WAY_LABEL_RE.test(info.label.trim())) return;
    const m = /^commute-(?:am-(\d{4}-\d{2}-\d{2})|pm-(\d{4}-\d{2}-\d{2})-(\d+))$/.exec(info.eventId);
    if (!m) return;
    const date = m[1] ?? m[2];
    const today = localDay(new Date(this.now()), this.deps.config.calendar.timezone).date;
    if (date !== today) { this.log(`intercom: on my way ignored for event ${info.eventId} (not today, ${today})`); return; }
    this.noteOnMyWayTrain(m[3] ?? null);
  }

  /** Flag `train` (null = today's office-day AM train) as on my way for today, then push the desk. */
  private noteOnMyWayTrain(train: string | null): void {
    const now = new Date(this.now());
    const tz = this.deps.config.calendar.timezone;
    const number = train ?? (this.commute ? officeDay(this.commute, this.plan.get(), now)?.am : null);
    if (!number) return;
    this.onMyWay.set(localDay(now, tz).date, number, now.getTime());
    this.log(`intercom: on my way flagged for train ${number}`);
    void this.pushDesk();
  }

  private async pushDesk(): Promise<void> {
    let ready = false;
    for (const c of this.clients) if (c.ready) { ready = true; break; }
    if (!ready) return;
    try {
      const payload = await this.desk();
      const sig = deskSignature(payload);
      if (sig === this.lastDeskSig) return;
      this.lastDeskSig = sig;
      for (const c of this.clients) if (c.ready) this.raw(c.socket, { type: 'event', event: 'desk', data: payload });
    } catch (err) { this.log(`warn: desk push failed: ${String(err)}`); }
  }

  detach(client: Client): void {
    if (!this.clients.delete(client)) return;
    if (client.device && ![...this.clients].some((c) => c.device?.id === client.device!.id)) this.markDevice(client, { connected: false });
  }

  // ── Surface API v2 (E96) ─────────────────────────────────────────────────

  /** Resource hub sink: push a delta to the surface's ready v2 sockets. */
  pushDelta(surfaceId: string, frame: DeltaFrame): void {
    for (const c of this.clients) {
      if (c.surface.id === surfaceId && c.ready && c.protocol === SURFACE_PROTOCOL_VERSION) this.sendDelta(c, frame);
    }
  }

  /** Send unless the socket already has this rev (a frame coalesced before its resume). */
  private sendDelta(client: Client, frame: DeltaFrame): void {
    const known = client.revs?.[frame.resource];
    if (known !== undefined && frame.rev <= known) return;
    if (known !== undefined && !('reset' in frame) && frame.base_rev !== known && this.deps.surfaceApi) {
      // Coalesced across this socket's rev: send what it actually lacks instead.
      for (const f of this.deps.surfaceApi.hub.resume(client.surface.id, { [frame.resource]: known })) this.raw(client.socket, f as unknown as Record<string, unknown>);
    } else {
      this.raw(client.socket, frame as unknown as Record<string, unknown>);
    }
    (client.revs ??= {})[frame.resource] = frame.rev;
  }

  /** Apply ops to a resource; errors are logged, never thrown (computed resources sync on the next tick). */
  applyResource(surfaceId: string, resource: ResourceName, ops: ResourceOp[]): void {
    if (!this.deps.surfaceApi || ops.length === 0) return;
    try { this.deps.surfaceApi.hub.apply(surfaceId, resource, ops); }
    catch (err) { this.log(`warn: ${resource} update failed for ${surfaceId}: ${String(err)}`); }
  }

  private closeClient(client: Client, code: number, reason: string): void {
    this.detach(client);
    try { client.socket.close(code, reason); } catch { /* already closing */ }
  }

  /** Close every socket of a device (revocation). Returns how many were closed. */
  closeDevice(deviceId: string): number {
    let n = 0;
    for (const c of [...this.clients]) if (c.device?.id === deviceId) { this.closeClient(c, 4403, 'revoked'); n++; }
    return n;
  }

  /** Update the device's item in the `device` resource (link state, battery, quiet, view). */
  private markDevice(client: Client, patch: Record<string, unknown>): void {
    const api = this.deps.surfaceApi;
    const d = client.device;
    if (!api || !d) return;
    const nowIso = new Date(this.now()).toISOString();
    // Best effort: also runs from socket close handlers, possibly during shutdown.
    try {
      api.devices.touch(d.id);
      const existing = api.hub.get(client.surface.id, 'device', d.id);
      const value = existing
        ? { ...patch, last_seen_at: nowIso }
        : { id: d.id, name: d.name, profile: d.profile, scope: d.scope, connected: false, last_seen_at: nowIso, battery: null, quiet: false, view: null, ...patch };
      this.applyResource(client.surface.id, 'device', [{ op: existing ? 'patch' : 'set', id: d.id, value }]);
    } catch (err) { this.log(`warn: device state update failed: ${String(err)}`); }
  }

  /** E96 S96.7 — may this surface read that conversation (transcript page, live appends)? */
  canReadConversation(surface: Surface, conversationId: string): boolean {
    const check = this.deps.surfaceApi?.canReadConversation;
    return check ? check(surface, conversationId) : conversationId === surface.conversationId;
  }

  /**
   * `{"type":"view","view":"conversation:<id>"|null}`. A conversation the surface may not read is
   * refused (the view is cleared), so live appends never reach a device that could not page it.
   */
  setView(client: Client, view: unknown): boolean {
    let next = typeof view === 'string' && view.length <= 200 ? view : null;
    let ok = true;
    if (next?.startsWith('conversation:') && !this.canReadConversation(client.surface, next.slice('conversation:'.length))) { next = null; ok = false; }
    client.view = next;
    this.markDevice(client, { view: client.view });
    return ok;
  }

  /** `{"type":"action",...}` frame and `POST /api/v1/surface/actions`. */
  async handleAction(surface: Surface, device: Device | undefined, request: unknown): Promise<ActionResult> {
    const key = typeof (request as { idempotency_key?: unknown })?.idempotency_key === 'string' ? (request as { idempotency_key: string }).idempotency_key : '';
    const actions = this.deps.surfaceApi?.actions;
    if (!actions || !device || device.surface_id !== surface.id) return { type: 'action_result', idempotency_key: key, status: 'failed', reason: 'invalid' };
    return actions.handle(device, request);
  }

  /** E96 S96.7 — push a transcript line to v2 devices viewing that conversation. */
  appendConversation(conversationId: string, message: ConversationMessage): void {
    const view = `conversation:${conversationId}`;
    for (const c of this.clients) {
      if (c.ready && c.protocol === SURFACE_PROTOCOL_VERSION && c.view === view && this.canReadConversation(c.surface, conversationId)) {
        this.raw(c.socket, { type: 'event', event: 'conversation_append', data: { conversation_id: conversationId, message } });
      }
    }
  }

  /** E96 S96.7 — a delivered or accepted message, appended live for devices viewing its conversation. Never throws. */
  liveAppend(envelope: MessageEnvelope, conversationId?: string | null): void {
    if (!this.deps.surfaceApi || this.clients.size === 0) return;
    try {
      const id = conversationId ?? conversationIdForEnvelope(envelope);
      if (!id || !this.isViewed(id)) return;
      const message = messageForLiveAppend(envelope, this.deps.db, new Date(this.now()));
      if (message) this.appendConversation(id, message);
    } catch (err) { this.log(`warn: live append failed: ${String(err)}`); }
  }

  /** True when some v2 device is viewing this conversation (cheap check before building a message). */
  isViewed(conversationId: string): boolean {
    const view = `conversation:${conversationId}`;
    for (const c of this.clients) if (c.ready && c.view === view) return true;
    return false;
  }

  private replay(client: Client): void {
    for (;;) {
      const batch = readEvents(this.deps.db, client.surface.id, client.cursor, 500);
      for (const e of batch) this.pushStored(client, e);
      if (batch.length < 500) return;
    }
  }

  private pushStored(client: Client, e: StoredEvent): void {
    if (e.seq <= client.cursor) return;
    client.cursor = e.seq;
    this.raw(client.socket, { type: 'event', event: e.event, seq: e.seq, data: e.data });
  }

  /** Append a durable event and push it to the surface's ready sockets. */
  private emitDurable(surface: Surface, event: string, data: Record<string, unknown>): number {
    const seq = appendEvent(this.deps.db, surface.id, event, data);
    for (const c of this.clients) {
      if (c.surface.id !== surface.id || !c.ready) continue;
      c.cursor = Math.max(c.cursor, seq);
      this.raw(c.socket, { type: 'event', event, seq, data });
    }
    return seq;
  }

  private emitEphemeral(surface: Surface, event: string, data: unknown): void {
    for (const c of this.clients) if (c.surface.id === surface.id && c.ready) this.raw(c.socket, { type: 'event', event, data });
  }

  private async pushCalendar(): Promise<void> {
    if (this.clients.size === 0) return;
    try {
      const cal = await this.calendar.today();
      const fresh = cal.date !== this.lastCalendarDate || this.calendarDue();
      if (!fresh) return;
      this.lastCalendarDate = cal.date;
      this.lastCalendarPush = this.now();
      for (const c of this.clients) if (c.ready) this.raw(c.socket, { type: 'event', event: 'calendar', data: cal as CalendarPayload });
    } catch (err) { this.log(`warn: calendar push failed: ${String(err)}`); }
  }
  private lastCalendarPush = 0;
  private calendarDue(): boolean { return this.now() - this.lastCalendarPush >= 5 * 60_000; }

  setSurfaceState(surface: Surface, frame: { quiet?: unknown; battery?: unknown }, client?: Client): void {
    const st = this.state.get(surface.id)!;
    st.quiet = frame.quiet === true;
    st.battery = typeof frame.battery === 'number' ? frame.battery : null;
    this.log(JSON.stringify({ evt: 'surface_state', surface_id: surface.id, ...(client?.device ? { device_id: client.device.id } : {}), quiet: st.quiet, battery: st.battery }));
    if (client) this.markDevice(client, { quiet: st.quiet, battery: st.battery });
  }

  // ── Follow matching ──────────────────────────────────────────────────────

  private matches(surface: Surface, channel: string | undefined, topic: string | undefined | null, contactId?: string | null): boolean {
    if (channel !== surface.follow.channel) return false;
    if (normalizeTopic(topic) !== normalizeTopic(surface.follow.topic)) return false;
    if (contactId && bareContact(contactId) !== surface.follow.contact) return false;
    return true;
  }

  // ── Interaction window and activity ──────────────────────────────────────

  private setActivity(surface: Surface, next: Partial<Activity>): void {
    const st = this.state.get(surface.id)!;
    const merged: Activity = { ...st.activity, ...next };
    if (merged.state === 'idle') merged.status_text = null;
    const same = merged.state === st.activity.state && merged.status_text === st.activity.status_text && merged.interaction_id === st.activity.interaction_id;
    st.activity = merged;
    if (!same) this.emitEphemeral(surface, 'activity', merged);
    if (st.staleTimer) clearTimeout(st.staleTimer);
    st.staleTimer = null;
    if (merged.state !== 'idle') {
      st.staleTimer = setTimeout(() => this.noteTurnEnded(surface, 'stale'), this.deps.config.activity_stale_s * 1000);
      st.staleTimer.unref();
    }
  }

  private openInteraction(surface: Surface): Interaction {
    const st = this.state.get(surface.id)!;
    if (st.interaction) {
      if (st.interaction.closeTimer) clearTimeout(st.interaction.closeTimer);
      st.interaction.closeTimer = null;
      return st.interaction;
    }
    const interaction: Interaction = { id: randomUUID(), acceptedAt: this.now(), firstStatusLogged: false, firstReplyLogged: false, closeTimer: null, bound: new Map() };
    st.interaction = interaction;
    this.emitEphemeral(surface, 'interaction', { interaction_id: interaction.id, state: 'open' });
    return interaction;
  }

  private closeInteraction(surface: Surface, id?: string): void {
    const st = this.state.get(surface.id)!;
    const i = st.interaction;
    if (!i || (id && i.id !== id)) return;
    if (i.closeTimer) clearTimeout(i.closeTimer);
    if (i.speak?.fallbackTimer) clearTimeout(i.speak.fallbackTimer);
    st.interaction = null;
    this.emitEphemeral(surface, 'interaction', { interaction_id: i.id, state: 'closed' });
    if (st.activity.interaction_id === i.id) this.setActivity(surface, { interaction_id: null });
  }

  /** The followed conversation shows signs of a running turn. `text` is the E79 status line, when there is one. */
  private noteRunning(surface: Surface, text: string | null): void {
    const st = this.state.get(surface.id)!;
    const i = st.interaction;
    if (i) {
      if (i.closeTimer) { clearTimeout(i.closeTimer); i.closeTimer = null; }
      if (!i.firstStatusLogged && text) { i.firstStatusLogged = true; this.mark(surface, i, 'first_status'); }
    }
    this.setActivity(surface, {
      state: 'running',
      status_text: text ?? (st.activity.state === 'running' ? st.activity.status_text : null),
      interaction_id: i?.id ?? null,
    });
  }

  /** The turn ended: idle now; the window closes after the grace period. */
  noteTurnEnded(surface: Surface, why = 'turn-ended'): void {
    const st = this.state.get(surface.id)!;
    this.setActivity(surface, { state: 'idle', status_text: null });
    const i = st.interaction;
    if (!i) return;
    if (i.closeTimer) clearTimeout(i.closeTimer);
    const grace = this.deps.config.interaction_grace_s * 1000;
    if (grace === 0) { this.closeInteraction(surface, i.id); return; }
    i.closeTimer = setTimeout(() => this.closeInteraction(surface, i.id), grace);
    i.closeTimer.unref();
    this.log(JSON.stringify({ evt: 'window_closing', surface_id: surface.id, interaction_id: i.id, why, grace_s: grace / 1000 }));
  }

  // ── Activity hooks (called from the HTTP layer) ──────────────────────────

  /** `/api/v1/adapters/:id/typing` */
  onTyping(input: { channel: string; contactId?: string | null; topic?: string | null; conversationId?: string | null }): void {
    try { for (const s of this.followersOf(input)) this.noteRunning(s, null); } catch (err) { console.error(`[intercom] onTyping failed: ${String(err)}`); }
  }

  /** `/api/v1/adapters/:id/tool-status` */
  onToolStatus(input: { channel: string; contactId?: string | null; topic?: string | null; conversationId?: string | null; text: string }): void {
    try { for (const s of this.followersOf(input)) this.noteRunning(s, input.text.trim().slice(0, 80) || null); } catch (err) { console.error(`[intercom] onToolStatus failed: ${String(err)}`); }
  }

  /** A turn ended in this conversation (Stop hook). */
  onTurnEnded(conversationId: string | null | undefined): void {
    if (!conversationId) return;
    try { for (const s of this.surfaces.values()) if (s.conversationId === conversationId || this.state.get(s.id)?.interaction?.bound.has(conversationId)) this.noteTurnEnded(s); } catch (err) { console.error(`[intercom] onTurnEnded failed: ${String(err)}`); }
  }

  private followersOf(input: { channel: string; contactId?: string | null; topic?: string | null; conversationId?: string | null }): Surface[] {
    const out: Surface[] = [];
    for (const s of this.surfaces.values()) {
      if (input.conversationId ? input.conversationId === s.conversationId : this.matches(s, input.channel, input.topic, input.contactId)) { out.push(s); continue; }
      const i = this.state.get(s.id)?.interaction;
      if (i && this.boundMatch(i, input)) out.push(s);                         // E105: the bound conversation of an open interaction
    }
    return out;
  }

  /** E105: does this (channel, topic, contact) or conversation id name a conversation bound to the interaction? */
  private boundMatch(i: Interaction, input: { channel?: string | undefined; contactId?: string | null | undefined; topic?: string | null | undefined; conversationId?: string | null | undefined }): boolean {
    if (i.bound.size === 0) return false;
    if (input.conversationId) return i.bound.has(input.conversationId);
    for (const b of i.bound.values()) {
      if (input.channel === b.channel && normalizeTopic(input.topic) === normalizeTopic(b.topic) && (!input.contactId || bareContact(input.contactId) === b.contact)) return true;
    }
    return false;
  }

  // ── Agent outbound → reply events ────────────────────────────────────────

  /** DeliveryWorker hook: an outbound message was delivered. Never throws. */
  onDelivered(envelope: MessageEnvelope): void {
    this.liveAppend(envelope);
    try {
      if (this.surfaces.size === 0) return;
      const meta = envelope.metadata ?? {};
      if (!envelope.sender.startsWith('agent:')) return;                       // bus notices, command replies, echoes
      if (meta['intercom_echo'] === true || meta['system_only'] === true || meta['context_only'] === true || meta['bus_notice'] === true) return;
      if (envelope.payload.type !== 'text') return;
      if (meta['intercom_spoken'] === true) return;                              // E102: the record of a `speak` call; the device was already shown it
      for (const s of this.surfaces.values()) {
        const st = this.state.get(s.id)!;
        const i = st.interaction;
        const followed = this.matches(s, envelope.channel, envelope.topic, envelope.recipient);
        if (!followed && !(i && this.boundMatch(i, { channel: envelope.channel, topic: envelope.topic, contactId: envelope.recipient }))) continue;
        if (!i) continue;                                                       // out of window: not delivered to the surface
        const body = envelope.payload.body;
        const { text, cut } = surfaceBody(body);
        const tsend = meta['telegram_send'] as { kind?: unknown } | undefined;
        const hasAttachments = !!tsend && (tsend.kind === 'document' || tsend.kind === 'photo');
        const hasChoices = meta['choices'] !== undefined && meta['choices'] !== null;
        const moreOnTelegram = hasAttachments || !!tsend || hasChoices || cut;
        if (!i.firstReplyLogged) { i.firstReplyLogged = true; this.mark(s, i, 'first_reply'); }
        const glance = resolveGlance(meta['glance'], body);
        this.emitDurable(s, 'reply', {
          message_id: envelope.id, interaction_id: i.id,
          glance, body: text,
          has_attachments: hasAttachments, more_on_telegram: moreOnTelegram,
          created_at: new Date(this.now()).toISOString(),
        });
        this.replySpeech(s, i, body, glance);
      }
    } catch (err) {
      this.log(`warn: onDelivered failed: ${String(err)}`);
    }
  }

  /** Why this socket cannot be spoken to right now (physical reasons only), or null. */
  private socketBlock(sock: VoiceSocket): 'asleep' | 'muted' | 'gone' | null {
    if (sock.closed) return 'gone';
    if (sock.asleep) return 'asleep';
    if (sock.muted) return 'muted';
    return null;
  }

  /** Why the fallback would not speak a reply in this interaction, or null when it will. */
  speechBlocked(surface: Surface, i: Interaction): string | null {
    const cfg = this.deps.config.voice.speech;
    const sp = i.speak;
    if (!sp) return 'not_voice';
    if (!cfg.enabled || !this.speaker.available) return 'off';
    if (surface.speech === false) return 'surface_off';
    return this.socketBlock(sp.to);
  }

  /** One utterance at a time per device: a new one waits for the one playing. Returns true when it had to wait. */
  private enqueueSpeech(target: VoiceSocket, text: string): boolean {
    const prev = this.speechChains.get(target);
    const busy = !!prev || this.speaker.speaking(target.id);
    const run = (prev ?? Promise.resolve()).then(() => (target.closed ? undefined : this.speaker.speak(target, text)));
    const tail = run.catch(() => undefined).then(() => { if (this.speechChains.get(target) === tail) this.speechChains.delete(target); });
    this.speechChains.set(target, tail);
    return busy;
  }

  private maybeSpeak(surface: Surface, i: Interaction, body: string, glance: string): void {
    const why = this.speechBlocked(surface, i);
    if (why) { if (why !== 'not_voice') this.log(JSON.stringify({ evt: 'speech_skipped', surface_id: surface.id, interaction_id: i.id, why })); return; }
    const text = speechText(body, glance, this.deps.config.voice.speech.max_chars);
    if (!text) return;
    this.enqueueSpeech(i.speak!.to, text);
  }

  /**
   * E102 — fallback auto-speech for a reply (off by default: `voice.speech.fallback`). When on and the agent never
   * called `speak` for this voice message, the first reply's glance (or short body) is spoken after
   * `voice.speech.fallback_grace_s`, unless `speak` arrives first.
   */
  private replySpeech(surface: Surface, i: Interaction, body: string, glance: string): void {
    const sp = i.speak;
    if (!sp) return;
    const cfg = this.deps.config.voice.speech;
    if (sp.spoken || !cfg.fallback) return;
    if (sp.fallbackRan) { this.maybeSpeak(surface, i, body, glance); return; }
    if (sp.fallbackTimer) return;                                               // the first reply's fallback is already pending
    const run = (): void => {
      sp.fallbackTimer = null;
      if (this.state.get(surface.id)?.interaction !== i || i.speak !== sp || sp.spoken) return;
      sp.fallbackRan = true;
      this.log(JSON.stringify({ evt: 'speech_fallback', surface_id: surface.id, interaction_id: i.id }));
      this.maybeSpeak(surface, i, body, glance);
    };
    if (cfg.fallback_grace_s <= 0) run();
    else { sp.fallbackTimer = setTimeout(run, cfg.fallback_grace_s * 1000); sp.fallbackTimer.unref?.(); }
  }

  /** Surfaces `speak` may target: speech on for the bus and for the surface. */
  private speechSurfaces(): Surface[] {
    return [...this.surfaces.values()].filter((s) => s.speech !== false);
  }

  // ── Device commands ──────────────────────────────────────────────────────

  /** Ops the surface's device last declared (empty until one has said hello with `ops`). */
  surfaceOps(surfaceId: string): DeviceOp[] { return this.opsCache.get(surfaceId) ?? []; }

  /** A later `capabilities` frame (or hello) replaces the client's op list and the surface's cache. */
  setClientOps(client: Client, raw: unknown): void {
    const ops = parseOps(raw);
    if (!ops) return;
    client.ops = ops;
    this.opsCache.set(client.surface.id, ops);
    this.log(JSON.stringify({ evt: 'device_ops', surface_id: client.surface.id, ops: ops.map((o) => o.op) }));
  }

  /**
   * Sends a `command` frame to the surface's connected device and (with `wait`) awaits its `command_result`.
   * `help` is answered here from the cached ops. No connected client answers `offline` at once; commands are never queued.
   */
  async sendCommand(surfaceId: string, input: { op: string; args?: unknown; ttlS?: number; wait?: boolean; waitMs?: number; extraOps?: DeviceOp[] }): Promise<CommandOutcome> {
    const { op } = input;
    const note = (outcome: CommandOutcome, extra: Record<string, unknown> = {}): CommandOutcome => {
      this.log(JSON.stringify({ evt: 'device_command_done', surface_id: surfaceId, op, ok: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.reason }), ...extra }));
      return outcome;
    };
    const argText = input.args === undefined ? undefined : typeof input.args === 'string' ? input.args : JSON.stringify(input.args);
    if (op === 'help') {
      this.log(JSON.stringify({ evt: 'device_command', surface_id: surfaceId, op, ...(argText ? { args: argText.slice(0, 200) } : {}), local: true }));
      const ops = [...this.surfaceOps(surfaceId), ...(input.extraOps ?? [])];
      const want = typeof input.args === 'string' ? input.args.trim() : '';
      if (want) {
        const hit = ops.find((o) => o.op === want);
        return note(hit ? { ok: true, data: hit } : { ok: false, reason: 'unknown_op', data: ops.length ? `known ops: ${ops.map((o) => o.op).join(', ')}` : 'no ops known for this surface yet' }, { local: true });
      }
      return note({ ok: true, data: ops }, { local: true });
    }
    const targets = [...this.clients].filter((c) => c.surface.id === surfaceId && c.ready);
    // Prefer a client that declared ops (a device that runs commands) over a plain web client.
    const withOps = targets.filter((c) => c.ops);
    const chosen = (withOps.length ? withOps : targets).slice(-1)[0];
    if (!chosen) {
      this.log(JSON.stringify({ evt: 'device_command', surface_id: surfaceId, op, ...(argText ? { args: argText.slice(0, 200) } : {}), sent: false }));
      return note({ ok: false, reason: 'offline' });
    }
    const id = randomUUID();
    const ttl = Math.max(1, Math.min(Math.trunc(input.ttlS ?? 120), 3600));
    const wait = input.wait !== false;
    this.log(JSON.stringify({ evt: 'device_command', id, surface_id: surfaceId, op, ...(argText ? { args: argText.slice(0, 200) } : {}), ttl_s: ttl, wait }));
    const result = wait ? new Promise<CommandOutcome>((resolve) => {
      const timer = setTimeout(() => { this.pendingCommands.delete(id); resolve({ ok: false, reason: 'timeout' }); }, input.waitMs ?? COMMAND_WAIT_MS);
      timer.unref?.();
      this.pendingCommands.set(id, { surfaceId, settle: (o) => { clearTimeout(timer); this.pendingCommands.delete(id); resolve(o); } });
    }) : null;
    this.raw(chosen.socket, { type: 'command', id, op, ...(input.args === undefined ? {} : { args: input.args }), ttl_s: ttl });
    if (!result) return note({ ok: true, data: { sent: true, id } }, { id });
    return note(await result, { id });
  }

  /** A device's `command_result`: settles the waiting call, or is logged when nobody waits (late, repeated or unknown id). */
  handleCommandResult(client: Client, frame: Record<string, unknown>): void {
    const id = typeof frame['id'] === 'string' ? frame['id'] : '';
    const ok = frame['ok'] === true;
    const reason = typeof frame['reason'] === 'string' && frame['reason'] ? frame['reason'] : 'failed';
    const outcome: CommandOutcome = ok
      ? { ok: true, ...(frame['data'] !== undefined ? { data: frame['data'] } : {}) }
      : { ok: false, reason, ...(frame['data'] !== undefined ? { data: frame['data'] } : {}) };
    const pending = id ? this.pendingCommands.get(id) : undefined;
    const mine = pending && pending.surfaceId === client.surface.id;
    this.log(JSON.stringify({ evt: 'device_command_result', id, surface_id: client.surface.id, ok, ...(ok ? {} : { reason }), awaited: !!mine }));
    if (mine) pending.settle(outcome);
  }

  /**
   * E102 — the agent's `speak({ text, message_id?, surface? })`. There are no policy limits: the agent follows the
   * owner's voice guide. Only physical reasons stop it: no connected device, asleep, volume 0.
   *
   * Target: a `message_id` that is a push-to-talk message of a still-open interaction speaks on the socket that sent
   * it; any other call (a Telegram session, a scheduled run) speaks on every connected, awake, audible socket of the
   * named `surface`, or of the only speech-enabled one. Returns at once; synthesis and paced streaming run behind it.
   * Does not touch the screen: that is `reply`'s job.
   */
  speakFor(input: { text: string; messageId?: string | undefined; surface?: string | undefined }): SpeakResult {
    const cfg = this.deps.config.voice.speech;
    const prepared = agentSpeechText(input.text);
    if ('error' in prepared) return { ok: false, error: 'text is empty after removing Markdown, links and emoji.' };
    if (!cfg.enabled || !this.speaker.available) return { ok: true, status: 'skipped', reason: 'off' };

    const ref = input.messageId ? this.voiceMessages.get(input.messageId) : undefined;
    let surface: Surface | undefined;
    let interaction: Interaction | null = null;
    if (ref) {
      surface = this.surfaces.get(ref.surfaceId);
      const i = surface ? this.state.get(surface.id)?.interaction ?? null : null;
      if (i && i.id === ref.interactionId && i.speak) interaction = i;
    } else if (input.surface) {
      surface = this.surfaces.get(input.surface);
      if (!surface) return { ok: false, error: `unknown surface "${input.surface}"; speech surfaces: ${this.speechSurfaces().map((s) => s.id).join(', ') || 'none'}.` };
      if (surface.speech === false) return { ok: true, status: 'skipped', reason: 'off' };
    } else {
      const eligible = this.speechSurfaces();
      if (eligible.length === 0) return { ok: true, status: 'skipped', reason: 'off' };
      if (eligible.length > 1) return { ok: false, error: `several surfaces can speak (${eligible.map((s) => s.id).join(', ')}); name one in \`surface\`.` };
      surface = eligible[0];
    }
    if (!surface || surface.speech === false) return { ok: true, status: 'skipped', reason: 'off' };

    const sockets: VoiceSocket[] = interaction
      ? [interaction.speak!.to]
      : [...this.clients].filter((c) => c.surface.id === surface!.id && c.ready && c.voice).map((c) => c.voice!);
    const blocks = sockets.map((x) => this.socketBlock(x));
    const playable = sockets.filter((_, n) => blocks[n] === null);
    if (playable.length === 0) {
      const reason = blocks.includes('asleep') ? 'asleep' : blocks.includes('muted') ? 'muted' : 'offline';
      this.log(JSON.stringify({ evt: 'speech_skipped', surface_id: surface.id, why: reason, via: 'speak' }));
      return { ok: true, status: 'skipped', reason };
    }
    if (interaction) {
      interaction.speak!.spoken = true;
      if (interaction.speak!.fallbackTimer) { clearTimeout(interaction.speak!.fallbackTimer); interaction.speak!.fallbackTimer = null; }
    }
    let waited = false;
    for (const sock of playable) waited = this.enqueueSpeech(sock, prepared.tts) || waited;
    const f = surface.follow;
    return {
      ok: true, status: waited ? 'queued' : 'spoken', text: prepared.visible, surface_id: surface.id, devices: playable.length,
      echo: `🔊 ${prepared.visible}`, follow: { channel: f.channel, ...(f.topic ? { topic: f.topic } : {}), contact: f.contact },
      ...(interaction ? { interaction_message: true } : {}),
    };
  }

  // ── Surface send ─────────────────────────────────────────────────────────

  async handleSend(surface: Surface, frame: { client_msg_id?: unknown; body?: unknown }, extra: { noteLine?: string; metadata?: Record<string, unknown>; echoIcon?: string; speakTo?: VoiceSocket; /** E105: inject into this bound conversation instead of the followed one */ binding?: ReplyBinding } = {}): Promise<Record<string, unknown>> {
    const clientMsgId = typeof frame.client_msg_id === 'string' ? frame.client_msg_id : '';
    if (!clientMsgId || clientMsgId.length > 100) return { type: 'error', code: 'invalid_frame' };
    const reject = (reason: string, messageId = ''): Record<string, unknown> => ({ type: 'ack', client_msg_id: clientMsgId, status: 'rejected', reason, ...(messageId ? { message_id: messageId } : {}) });
    const body = typeof frame.body === 'string' ? frame.body : '';
    if (body.trim().length < 1 || Array.from(body).length > MAX_SEND_CHARS) return reject('invalid_body');

    const lockKey = `${surface.id}:${clientMsgId}`;
    while (this.sendLocks.has(lockKey)) await this.sendLocks.get(lockKey);
    let release!: () => void;
    this.sendLocks.set(lockKey, new Promise<void>((r) => { release = r; }));
    try {
      const existing = getSend(this.deps.db, surface.id, clientMsgId);
      if (existing) return existing;                                           // idempotent on client_msg_id

      const messageId = randomUUID();
      const interaction = this.openInteraction(surface);
      interaction.acceptedAt = this.now();
      interaction.firstStatusLogged = false;
      interaction.firstReplyLogged = false;

      const bound = extra.binding;
      const inbound: InboundMessage = {
        id: messageId,
        channel: bound ? bound.channel : surface.follow.channel,
        ...(bound ? (normalizeTopic(bound.topic) !== 'general' ? { topic: bound.topic } : {}) : (surface.follow.topic ? { topic: surface.follow.topic } : {})),
        sender: `contact:${bound ? bound.contact : surface.follow.contact}`,
        payload: { type: 'text', body },
        metadata: { origin: 'intercom', surface_id: surface.id, interaction_id: interaction.id, client_msg_id: clientMsgId, ...extra.metadata },
      };
      let result: InboundResult | InboundAbort;
      try {
        // A bound reply goes back into a conversation the bus already knows, `sched:` topic included.
        result = await this.deps.submitInbound(inbound, { ...(bound ? { trustedTopic: true } : {}), blocks: [renderSystemBlock('intercom', extra.noteLine ? `${agentNote(surface.id, this.notificationsOn)}\n${extra.noteLine}` : agentNote(surface.id, this.notificationsOn), { surface: surface.id })] });
      } catch (err) {
        this.log(`warn: submitInbound failed: ${String(err)}`);
        this.abortIfUnused(surface, interaction.id);
        return reject('internal_error');                                       // not stored: the client may retry the same id
      }
      const queued = result.queued && result.enqueued_count > 0;
      const command = !result.queued && result.reason === 'command_handled';
      if (!queued) {
        this.abortIfUnused(surface, interaction.id);
        const ack = command
          ? { type: 'ack', client_msg_id: clientMsgId, status: 'command', message_id: messageId }
          : reject(result.queued ? 'no_route' : (result.reason ?? 'rejected'), messageId);
        putSend(this.deps.db, surface.id, clientMsgId, messageId, ack);
        return ack;
      }
      this.mark(surface, interaction, 'inbound_accepted');
      if (this.state.get(surface.id)!.activity.state === 'idle') {
        this.setActivity(surface, { state: 'queued', interaction_id: interaction.id });
      } else {
        this.setActivity(surface, { interaction_id: interaction.id });
      }
      // Spoken replies follow a push-to-talk message only; a typed send in the same window turns them off.
      if (interaction.speak?.fallbackTimer) clearTimeout(interaction.speak.fallbackTimer);
      interaction.speak = extra.speakTo ? { to: extra.speakTo, at: this.now(), spoken: false, fallbackTimer: null, fallbackRan: false } : null;
      if (extra.speakTo) {
        this.voiceMessages.set(messageId, { surfaceId: surface.id, interactionId: interaction.id });
        if (this.voiceMessages.size > 200) this.voiceMessages.delete(this.voiceMessages.keys().next().value as string);
      }
      if (bound) interaction.bound.set(bound.conversation_id, bound);
      const ack = { type: 'ack', client_msg_id: clientMsgId, status: 'queued', message_id: messageId, interaction_id: interaction.id };
      putSend(this.deps.db, surface.id, clientMsgId, messageId, ack);
      void this.echo(surface, body, extra.echoIcon, bound);
      return ack;
    } finally {
      this.sendLocks.delete(lockKey);
      release();
    }
  }

  /** An interaction opened for a send that never reached the agent is dropped again. */
  private abortIfUnused(surface: Surface, interactionId: string): void {
    const st = this.state.get(surface.id)!;
    if (st.interaction?.id !== interactionId) return;
    if (st.activity.state === 'idle') this.closeInteraction(surface, interactionId);
  }

  /** The silent `⌨️ text` echo into the followed Telegram chat. Bookkeeping only: it bypasses the queue and DeliveryWorker. */
  private async echo(surface: Surface, body: string, icon = '⌨️', bound?: ReplyBinding): Promise<void> {
    if (!this.deps.config.echo_to_followed) return;
    const channel = bound ? bound.channel : surface.follow.channel;
    try {
      const adapter = this.deps.registry?.lookupPrimaryByChannel(channel);
      if (!adapter) { this.log(`warn: no adapter for ${channel}; echo skipped`); return; }
      const echo: MessageEnvelope = {
        id: randomUUID(), timestamp: new Date(this.now()).toISOString(),
        channel, topic: normalizeTopic(bound ? bound.topic : surface.follow.topic),
        sender: 'system:bus', recipient: `contact:${bound ? bound.contact : surface.follow.contact}`, reply_to: null, priority: 'normal',
        payload: { type: 'text', body: `${icon} ${body}\n— via Intercom` },
        metadata: { adapter_id: adapter.id, silent: true, no_preview: true, intercom_echo: true, bus_notice: true },
      };
      const res = await adapter.send(echo);
      if (!res.success) this.log(`warn: echo failed: ${res.error ?? 'unknown'}`);
    } catch (err) {
      this.log(`warn: echo failed: ${String(err)}`);
    }
  }

  // ── Notifications (E89) ──────────────────────────────────────────────────

  get notificationsOn(): boolean { return this.deps.notifications?.enabled === true; }

  /** Sliding-window write limit per source label. */
  writeAllowed(source: string): boolean {
    const now = this.now();
    const hits = (this.writeHits.get(source) ?? []).filter((t) => now - t < WRITE_WINDOW_MS);
    if (hits.length >= (this.deps.notifications?.rate_limit_per_min ?? 30)) { this.writeHits.set(source, hits); return false; }
    hits.push(now);
    this.writeHits.set(source, hits);
    if (this.writeHits.size > 1000) for (const [k, v] of this.writeHits) if (v.every((t) => now - t >= WRITE_WINDOW_MS)) this.writeHits.delete(k);
    return true;
  }

  /**
   * E105 — resolve where replies to this notification go. `conversation_id` must be one the bus has seen; or
   * `channel` (+ `topic`, default general, + `contact`, default the notification's contact). Required with a reply mode.
   */
  prepareBinding(input: NotifyInputT): { ok: true; binding: ReplyBinding | null } | { ok: false; error: string; detail: string } {
    const mode = input.reply?.mode ?? 'none';
    const hasRef = input.conversation_id !== undefined || input.channel !== undefined || input.topic !== undefined || input.contact !== undefined;
    if (!hasRef) {
      return mode === 'none' ? { ok: true, binding: null }
        : { ok: false, error: 'binding_required', detail: `reply.mode ${mode} needs conversation_id, or channel (and topic)` };
    }
    if (input.conversation_id !== undefined) {
      const row = this.deps.db.prepare(`SELECT id, contact_id, channel, topic FROM conversation_registry WHERE id = ?`).get(input.conversation_id) as { id: string; contact_id: string; channel: string; topic: string } | undefined;
      if (!row) return { ok: false, error: 'unknown_conversation', detail: `conversation_id ${input.conversation_id} is not a conversation this bus has seen` };
      return { ok: true, binding: { conversation_id: row.id, channel: row.channel, topic: row.topic, contact: row.contact_id } };
    }
    if (!input.channel) return { ok: false, error: 'invalid_body', detail: 'topic or contact without channel: pass conversation_id, or channel' };
    const contact = bareContact(input.contact ?? input.contact_id ?? 'chris');
    const topic = normalizeTopic(input.topic);
    return { ok: true, binding: { conversation_id: computeConversationId(contact, input.channel, topic), channel: input.channel, topic, contact } };
  }

  raise(input: NotifyInputT, binding: ReplyBinding | null = null): WriteResult {
    const res = upsertNotification(this.deps.db, input, this.now(), binding);
    this.publish(res.notification, res.contentChanged);
    return res;
  }

  patch(patch: UpdateInputT): UpdateResult {
    const res = updateNotification(this.deps.db, patch, this.now());
    if (!('error' in res)) this.publish(res.notification, res.contentChanged && res.notification.state === 'active');
    return res;
  }

  list(state: StateFilter, limit: number): Notification[] { return listNotifications(this.deps.db, state, limit); }

  private targetedSurfaces(n: Notification): Surface[] {
    return [...this.surfaces.values()].filter((s) => targetsSurface(n, s.id));
  }

  /** Durable `notification` event plus a fresh `attention` to every targeted surface; optionally the context carry-over. */
  private publish(n: Notification, carryContext: boolean): void {
    try {
      for (const s of this.targetedSurfaces(n)) {
        this.emitDurable(s, 'notification', publicNotification(n));
        this.emitAttention(s);
        this.syncNotices(s);
      }
      if (carryContext && n.state === 'active') this.carryContext(n);
    } catch (err) { this.log(`warn: notification publish failed: ${String(err)}`); }
  }

  private emitAttention(surface: Surface): void {
    this.emitEphemeral(surface, 'attention', attentionFor(this.deps.db, surface.id));
  }

  private clock(iso: string): string {
    const tz = this.deps.config.calendar.timezone;
    try { return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).format(new Date(iso)); }
    catch { return iso.slice(11, 16); }
  }

  /** Hand what the dial shows to each targeted surface's followed conversation as hidden pending context. */
  private carryContext(n: Notification): void {
    const cfg = this.deps.appConfig;
    if (!cfg || this.deps.notifications?.context_to_followed === false) return;
    const seen = new Set<string>();
    for (const s of this.targetedSurfaces(n)) {
      if (seen.has(s.conversationId)) continue;
      seen.add(s.conversationId);
      const actions = n.actions.length > 0 ? ` Actions: ${n.actions.map((a) => a.label).join(' / ')}.` : '';
      const text = `[Shown on Intercom at ${this.clock(n.updated_at)}] (${n.level}) ${n.title}${n.body ? `: ${/[.!?]$/.test(n.body) ? n.body : `${n.body}.`}` : '.'}${actions}`;
      const res = shareContextToConversation(this.deps.db, cfg, {
        contactId: s.follow.contact, channel: s.follow.channel, topic: normalizeTopic(s.follow.topic), body: text, source: `Intercom: ${n.source}`,
      });
      if (!res.ok) this.log(`warn: notification context not written for ${s.id}: ${res.error}`);
    }
  }

  /** 60 s tick: expire items past `expires_at` (telling the surfaces) and delete old terminal rows. */
  notificationTick(): void {
    if (!this.notificationsOn) return;
    try {
      for (const n of expireDue(this.deps.db, this.now())) { this.publish(n, false); this.onReplyExpired(n); }
      sweepNotifications(this.deps.db, this.deps.notifications?.retention_days ?? 14, this.now());
    } catch (err) { this.log(`warn: notification tick failed: ${String(err)}`); }
  }

  /**
   * `{"type":"notification_ack"}` from a surface. Returns an error frame, or null on success.
   * E105: with `skip: true` on a reply-mode notification still awaiting its answer, the item is closed to replies
   * (`reply_state: skipped`) and a context-only "skipped" note goes into the bound conversation; the job is not woken.
   */
  handleNotificationAck(surface: Surface, frame: { id?: unknown; skip?: unknown }): Record<string, unknown> | null {
    const id = typeof frame.id === 'string' ? frame.id : '';
    const n = id ? getNotification(this.deps.db, id) : null;
    if (!this.notificationsOn || !n || isTerminal(n) || !targetsSurface(n, surface.id)) return { type: 'error', code: 'notification_not_found' };
    if (frame.skip === true && replyMode(n) !== 'none' && !n.reply_via) {
      const claim = claimReply(this.deps.db, id, 'skip', surface.id, this.now());
      if ('notification' in claim) {
        this.publish(claim.notification, false);
        this.noteToBound(claim.notification, `Notification "${n.title}" was skipped at ${this.clock(new Date(this.now()).toISOString())}.`);
        return null;
      }
    }
    const res = acknowledgeNotification(this.deps.db, id, surface.id, this.now());
    if (res?.changed) this.publish(res.notification, false);
    return null;
  }

  private rejectAck(clientMsgId: string, reason: string): Record<string, unknown> {
    return { type: 'ack', client_msg_id: clientMsgId, status: 'rejected', reason };
  }

  /** Why a reply by `input` to this notification is refused right now, or null. Reply-mode notifications only. */
  private replyRefusal(n: Notification, input: 'voice' | 'choice'): string | null {
    if (n.state === 'expired') return 'notification_expired';
    if (n.state === 'resolved') return 'notification_not_found';
    const mode = replyMode(n);
    if (mode === 'none' || !bindingOf(n)) return 'reply_not_allowed';
    if (input === 'voice' ? mode === 'choices' : mode === 'voice') return 'reply_not_allowed';
    if (n.reply_via) return 'already_replied';
    return null;
  }

  /** E105 — `audio_start` with a `notification_id`: may this press answer it? Also hands the engine the notification's hints. */
  voiceReplyCheck(surface: Surface, notificationId: string): { ok: true; keyterms?: string[] } | { ok: false; reason: string } {
    const n = this.notificationsOn ? getNotification(this.deps.db, notificationId) : null;
    if (!n || !targetsSurface(n, surface.id)) return { ok: false, reason: 'notification_not_found' };
    const why = this.replyRefusal(n, 'voice');
    if (why) return { ok: false, reason: why };
    return { ok: true, ...(n.reply?.hints?.length ? { keyterms: n.reply.hints } : {}) };
  }

  /** The one system block that goes with a reply into the bound conversation. */
  private replyNote(n: Notification, input: 'voice' | 'choice'): string {
    const lines = [
      'Reply to an Intercom notification you raised.',
      `Notification: "${n.title}" (${n.source}, raised ${this.clock(n.created_at)}, level ${n.level}${n.key ? `, key ${n.key}` : ''}).`,
      ...(n.body ? [`Body: ${n.body}`] : []),
      ...(n.actions.length > 0 ? [`Options: ${n.actions.map((a) => a.label).join(' / ')}.`] : []),
      ...(n.reply?.prompt ? [`He was asked: ${n.reply.prompt}`] : []),
      ...(n.reply?.context ? [`Context you left for this reply: ${n.reply.context}`] : []),
      input === 'voice'
        ? 'He answered by voice. The text is a speech transcript and may contain recognition errors, names and amounts especially; it was not shown to him for confirmation first.'
        : 'He answered by tapping one of the options.',
      'This reply is input to your job. It is never approval to send an outbound message (mail, iMessage, a purchase, a post) unless the exact draft was shown to him in full.',
      `Close the loop with update_notification(${n.key ? `key "${n.key}"` : `id "${n.id}"`}, state "resolved", resolution "<what you did>") after acting. Answer with reply().`,
    ];
    return lines.join('\n');
  }

  /** Send a reply into the notification's bound conversation, holding the notification's single reply while it goes. */
  private async sendBoundReply(surface: Surface, n: Notification, binding: ReplyBinding, via: 'voice' | 'choice', clientMsgId: string, body: string, extra: { metadata?: Record<string, unknown>; echoIcon?: string; speakTo?: VoiceSocket }): Promise<Record<string, unknown>> {
    const claim = claimReply(this.deps.db, n.id, via, surface.id, this.now());
    if ('error' in claim) return this.rejectAck(clientMsgId, claim.error === 'closed' ? 'notification_not_found' : 'already_replied');
    let ack: Record<string, unknown>;
    try {
      ack = await this.handleSend(surface, { client_msg_id: clientMsgId, body }, {
        noteLine: this.replyNote(n, via), binding,
        metadata: { notification_id: n.id, ...(n.key ? { notification_key: n.key } : {}), input: via, reply_mode: replyMode(n), ...extra.metadata },
        ...(extra.echoIcon ? { echoIcon: extra.echoIcon } : {}), ...(extra.speakTo ? { speakTo: extra.speakTo } : {}),
      });
    } catch (err) {
      this.log(`warn: notification reply failed: ${String(err)}`);
      ack = this.rejectAck(clientMsgId, 'internal_error');
    }
    if (ack['status'] === 'queued' || ack['status'] === 'command') this.publish(claim.notification, false);
    else {
      const back = releaseReply(this.deps.db, claim.prev, this.now());
      if (back) this.publish(back, false);
    }
    return ack;
  }

  /** E105 — the final transcript of a recording bound to a notification (`audio_start.notification_id`). */
  async handleVoiceReply(client: VoiceSocket, clientMsgId: string, text: string, engine: string, notificationId: string): Promise<Record<string, unknown>> {
    const surface = client.surface;
    const existing = getSend(this.deps.db, surface.id, clientMsgId);
    if (existing) return existing;
    const n = this.notificationsOn ? getNotification(this.deps.db, notificationId) : null;
    if (!n || !targetsSurface(n, surface.id)) return this.rejectAck(clientMsgId, 'notification_not_found');
    const why = this.replyRefusal(n, 'voice');
    if (why) return this.rejectAck(clientMsgId, why);
    return this.sendBoundReply(surface, n, bindingOf(n)!, 'voice', clientMsgId, `[reply to "${n.title}"] ${text}`, {
      metadata: { transcript_engine: engine }, echoIcon: '🎙️', speakTo: client,
    });
  }

  /**
   * `{"type":"notification_action"}`: acknowledge, then send `[tapped] <label>` into the followed conversation like a
   * surface `send`. E105: a notification with a binding sends it into the bound conversation instead, and a reply-mode
   * one takes a single answer (`already_replied`, `reply_not_allowed`, `notification_expired` as rejected acks).
   */
  async handleNotificationAction(surface: Surface, frame: { client_msg_id?: unknown; id?: unknown; index?: unknown }): Promise<Record<string, unknown>> {
    const clientMsgId = typeof frame.client_msg_id === 'string' ? frame.client_msg_id : '';
    if (!clientMsgId || clientMsgId.length > 100 || typeof frame.id !== 'string' || !Number.isInteger(frame.index)) return { type: 'error', code: 'invalid_frame' };
    const lockKey = `${surface.id}:${clientMsgId}`;
    while (this.sendLocks.has(lockKey)) await this.sendLocks.get(lockKey);       // a retry waits for the attempt in flight
    const existing = getSend(this.deps.db, surface.id, clientMsgId);
    if (existing) return existing;                                             // idempotent on client_msg_id, even if the item has since been resolved
    const n = getNotification(this.deps.db, frame.id);
    if (!this.notificationsOn || !n || !targetsSurface(n, surface.id)) return { type: 'error', code: 'notification_not_found' };
    const mode = replyMode(n);
    if (isTerminal(n)) {
      return mode === 'none' ? { type: 'error', code: 'notification_not_found' } : this.rejectAck(clientMsgId, n.state === 'expired' ? 'notification_expired' : 'notification_not_found');
    }
    const action = n.actions[frame.index as number];
    if (!action) return { type: 'error', code: 'invalid_frame' };
    const binding = bindingOf(n);
    const noteLine = `On the Intercom notification "${n.title}" (${n.source}, raised ${this.clock(n.created_at)})`.replace(/\s+/g, ' ');
    if (mode !== 'none') {
      const why = this.replyRefusal(n, 'choice');
      if (why) return this.rejectAck(clientMsgId, why);
      this.noteOnMyWay(n, action.label);
      return this.sendBoundReply(surface, n, binding!, 'choice', clientMsgId, `[tapped] ${action.label}`, {});
    }
    const acked = acknowledgeNotification(this.deps.db, n.id, surface.id, this.now());
    if (acked?.changed) this.publish(acked.notification, false);
    this.noteOnMyWay(n, action.label);
    return this.handleSend(surface, { client_msg_id: clientMsgId, body: `[tapped] ${action.label}` }, {
      noteLine,
      metadata: { notification_id: n.id },
      ...(binding ? { binding } : {}),
    });
  }

  /** A hidden context-only note in the notification's bound conversation (no wake). Nothing without a binding. */
  private noteToBound(n: Notification, text: string): void {
    const binding = bindingOf(n);
    const cfg = this.deps.appConfig;
    if (!binding || !cfg) return;
    const res = shareContextToConversation(this.deps.db, cfg, { contactId: binding.contact, channel: binding.channel, topic: normalizeTopic(binding.topic), body: text, source: `Intercom: ${n.source}` });
    if (!res.ok) this.log(`warn: notification note not written for ${n.id}: ${res.error}`);
  }

  /** An unanswered reply-mode notification expired: a context-only note (`on_expire: note`), or a system turn (`wake`). */
  private onReplyExpired(n: Notification): void {
    const binding = bindingOf(n);
    if (!binding || replyMode(n) === 'none' || n.reply_via) return;
    const at = this.clock(n.updated_at);
    if (n.reply?.on_expire !== 'wake') { this.noteToBound(n, `Notification "${n.title}" expired unanswered at ${at}.`); return; }
    const text = `Notification "${n.title}"${n.key ? ` (key ${n.key})` : ''} expired unanswered at ${at}. Do the default named in its context, or log it and stop.` +
      (n.reply?.context ? `\nContext you left: ${n.reply.context}` : '');
    const inbound: InboundMessage = {
      channel: binding.channel,
      ...(normalizeTopic(binding.topic) !== 'general' ? { topic: binding.topic } : {}),
      sender: `contact:${binding.contact}`,
      payload: { type: 'text', body: `[notification expired] ${n.title}` },
      metadata: { origin: 'intercom', notification_id: n.id, ...(n.key ? { notification_key: n.key } : {}), notification_expired: true },
    };
    void this.deps.submitInbound(inbound, { systemOnly: true, trustedTopic: true, blocks: [renderSystemBlock('intercom', text)] })
      .then((r) => { if (!(r.queued && r.enqueued_count > 0)) this.log(`warn: expiry wake for ${n.id} not queued`); })
      .catch((err) => this.log(`warn: expiry wake for ${n.id} failed: ${String(err)}`));
  }

  /** E96 — mirror the surface's open notifications into its `notices` resource. */
  syncNotices(surface: Surface): void {
    const api = this.deps.surfaceApi;
    if (!api) return;
    const next: Record<string, Record<string, unknown>> = {};
    if (this.notificationsOn) {
      for (const n of openForSurface(this.deps.db, surface.id)) next[n.id] = publicNotification(n) as unknown as Record<string, unknown>;
    }
    this.applyResource(surface.id, 'notices', diffOps(api.hub.snapshot(surface.id, 'notices').items, next));
  }

  /**
   * E96 — `notices:<id>` actions from the shared action handler: the E89 notification action
   * path (`[tapped] <label>` into the followed conversation), with the idempotency key as `client_msg_id`.
   */
  async noticeAction(device: Device, noticeId: string, actionId: string, idempotencyKey: string): Promise<ActionResult> {
    const base = { type: 'action_result' as const, idempotency_key: idempotencyKey };
    const surface = this.surfaces.get(device.surface_id);
    const index = /^\d{1,3}$/.test(actionId) ? Number(actionId) : NaN;
    if (!surface || !Number.isInteger(index)) return { ...base, status: 'failed', reason: 'invalid' };
    const ack = await this.handleNotificationAction(surface, { client_msg_id: idempotencyKey, id: noticeId, index });
    if (ack['type'] === 'error') return { ...base, status: 'failed', reason: ack['code'] === 'notification_not_found' ? 'not_found' : 'invalid' };
    const messageId = typeof ack['message_id'] === 'string' ? { message_id: ack['message_id'] } : {};
    if (ack['status'] === 'queued' || ack['status'] === 'command') return { ...base, status: 'done', ...messageId };
    return { ...base, status: 'failed', reason: ack['reason'] === 'notification_not_found' ? 'not_found' : String(ack['reason'] ?? 'rejected'), ...messageId };
  }

  // ── Test/inspection helpers ──────────────────────────────────────────────

  inspect(surfaceId: string): { activity: Activity; interaction_id: string | null } {
    const st = this.state.get(surfaceId)!;
    return { activity: st.activity, interaction_id: st.interaction?.id ?? null };
  }
}
