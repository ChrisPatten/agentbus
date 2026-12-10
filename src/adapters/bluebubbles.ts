/**
 * BlueBubbles iMessage adapter — platform adapter for AgentBus (E106).
 *
 * Runs in-process with bus-core, modelled on the email adapter. A BlueBubbles
 * server in a macOS VM is signed in to the agent's own Apple ID. It POSTs
 * webhooks to bus-core (`POST /api/v1/bluebubbles/webhook?token=...`, see
 * src/http/bluebubbles-webhook.ts, which authenticates the call and hands the
 * body to `handleWebhookEvent` here); this adapter calls the BlueBubbles REST
 * API (src/adapters/bluebubbles-client.ts) to send.
 *
 * Inbound: only `new-message` events become envelopes, from known contacts
 * only (the Apple ID is reachable by anyone, so the handle allow-list is the
 * safety boundary). Own sends coming back, repeated guids, tapbacks and
 * unknown senders are dropped without waking the agent. Group chats (E107,
 * `groups.enabled`) are each their own conversation: contacts are accepted,
 * other participants only as untrusted guests while an inviter is in the group
 * (see bluebubbles-groups.ts); with groups off they are dropped as in E106.
 *
 * Outbound: the delivery worker calls send(). Text goes through
 * `POST /message/text` with `tempGuid` = the bus message id; Markdown is
 * flattened; `choices` become a numbered list that a typed answer maps back to
 * `[tapped] <label>`.
 *
 * Channel `imessage:<agent>`; adapter id `bluebubbles`. FaceTime, edits and
 * unsends are out of scope.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type Database from 'better-sqlite3';
import type { MessageEnvelope } from '../types/envelope.js';
import type { AdapterInstance, AdapterCapabilities, DeliveryResult, HealthStatus, AdapterRegistry } from '../core/registry.js';
import type { AppConfig, BlueBubblesAdapterConfig } from '../config/schema.js';
import { processInbound, type InboundMessage, type Attachment } from '../http/api.js';
import { resolveMediaConfig, persistAttachmentBuffer } from '../media/attachments.js';
import type { MessageQueue } from '../core/queue.js';
import type { PipelineEngine } from '../pipeline/engine.js';
import type { CommandRegistry } from '../commands/registry.js';
import { ChoiceStore } from '../choices/store.js';
import { sanitizeDisplayName } from './email-thread.js';
import { renderSystemBlock } from '../core/system-block.js';
import { isThreadTopic } from '../pipeline/types.js';
import { resolveChoiceTap } from '../choices/tap.js';
import { parseChoices, parseChoiceCommands } from '../choices/parse.js';
import { DEFAULT_CHOICE_TTL_MS } from '../choices/types.js';
import { checkDocumentPath, resolveSendDirs, MAX_DOCUMENT_BYTES } from '../outbound/documents.js';
import { documentSchema } from '../outbound/telegram-send.js';
import {
  BlueBubblesClient,
  BlueBubblesError,
  type BlueBubblesMessage,
} from './bluebubbles-client.js';
import {
  appendChoicesList,
  configuredHandles,
  directChatGuids,
  flattenMarkdown,
  isGroupChatGuid,
  matchChoiceAnswer,
  maskHandle,
  normalizeHandle,
  SUPPORTED_TAPBACK_EMOJI,
  tapbackFor,
} from './bluebubbles-util.js';
import {
  GROUP_EVENTS,
  GROUP_PARTICIPANT_EVENTS,
  ParticipantCache,
  checkGroupAdmission,
  groupBlockText,
  groupTopic,
  guestBlockText,
  guestMessageBody,
} from './bluebubbles-groups.js';

const HEALTH_INTERVAL_MS = 60_000;
const SEEN_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const TYPING_MAX_MS = 120_000;
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const SEND_ATTEMPTS = 3;
const BACKOFF_MS = [500, 2000];

export interface BlueBubblesAdapterDeps {
  config: AppConfig;
  queue: MessageQueue;
  pipeline: PipelineEngine;
  db: Database.Database;
  registry?: AdapterRegistry;
  commandRegistry?: CommandRegistry;
  pauseSet?: Set<string>;
  /** Validated `adapters.bluebubbles` block. */
  instanceConfig: BlueBubblesAdapterConfig;
  /** Environment holding the secrets (tests); defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Disable the 60 s health timer (tests). */
  noHealthTimer?: boolean;
  /** Delays after a send at which the message row is re-read to catch a late failure (ms). Default 5 s and 30 s. */
  postSendCheckMs?: number[];
  /** Clock for the participant cache (tests). */
  now?: () => number;
  /** Called once when a send that the server accepted turns out to have failed in Messages. */
  onSendFailed?: (envelope: MessageEnvelope, reason: string) => void;
}

/** What happened to a webhook event (logged, and asserted on in tests). */
export type WebhookOutcome =
  | 'delivered'
  | 'choice-answered'
  | 'ignored:event'
  | 'ignored:malformed'
  | 'ignored:from-me'
  | 'ignored:duplicate'
  | 'ignored:association'
  | 'ignored:group'
  | 'ignored:group-sender'
  | 'group-updated'
  | 'ignored:unknown-sender'
  | 'ignored:empty'
  | 'error';

interface Health {
  reachable: boolean;
  checkedAt: string | null;
  serverVersion: string | null;
  privateApi: boolean | null;
  helperConnected: boolean | null;
  lastError: string | null;
}

/** What the group admission decided about a message (E107). */
interface GroupInbound {
  topic: string;
  /** Contact whose conversation the group is. */
  owner: string;
  /** Normalised handle when the sender is an admitted guest, else null. */
  guestHandle: string | null;
  groupName: string;
  /** Normalised handles of the other participants, null when unknown. */
  participants: string[] | null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class BlueBubblesAdapter implements AdapterInstance {
  readonly id = 'bluebubbles';
  readonly name = 'bluebubbles';
  readonly capabilities: AdapterCapabilities;
  /** The channel this adapter serves: `imessage:<agent>`. */
  readonly channel: string;

  private readonly deps: BlueBubblesAdapterDeps;
  private readonly cfg: BlueBubblesAdapterConfig;
  private readonly tag = '[bluebubbles]';
  private readonly env: Record<string, string | undefined>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly choiceStore: ChoiceStore;

  private client: BlueBubblesClient | null = null;
  private missingSecret: string | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private lastInboundAt: string | null = null;
  private lastOutboundAt: string | null = null;
  private lastSendError: { at: string; message: string } | null = null;
  private privateApiFallbackAt: string | null = null;
  private deadLettered = 0;
  private readonly sends = new Map<string, { guid: string | null; state: 'provisional' | 'delivered' | 'failed'; at: string; envelope?: MessageEnvelope }>();
  private readonly sendByGuid = new Map<string, string>();
  private sendFailures = 0;
  private sendRecoveries = 0;
  private lastSendFailure: { at: string; bus_message_id: string; error_code: number } | null = null;
  private health_: Health = { reachable: false, checkedAt: null, serverVersion: null, privateApi: null, helperConnected: null, lastError: 'not checked yet' };

  /** Normalised handle → contact id. */
  private readonly handleToContact = new Map<string, string>();
  /** Contact id → normalised handles, config order. */
  private readonly contactHandles = new Map<string, string[]>();
  /** In-flight inbound work, so tests (and stop) can wait for it. */
  private readonly pending = new Set<Promise<unknown>>();
  private readonly typing = new Map<string, ReturnType<typeof setTimeout>>();
  /** E107: contact ids whose presence in a group admits non-contact participants as guests, config order. */
  private readonly guestInviters: string[] = [];
  private readonly participants: ParticipantCache;

  constructor(deps: BlueBubblesAdapterDeps) {
    this.deps = deps;
    this.cfg = deps.instanceConfig;
    this.env = deps.env ?? process.env;
    this.sleep = deps.sleep ?? defaultSleep;
    this.channel = `imessage:${this.cfg.agent}`;
    this.choiceStore = new ChoiceStore(deps.db);
    this.capabilities = {
      send: true,
      react: true,
      markRead: this.cfg.private_api,
      typing: this.cfg.private_api,
      registerCommands: false,
      maxMessageLength: 10_000,
      channels: [this.channel],
    };

    for (const contact of Object.values(deps.config.contacts)) {
      const handles = configuredHandles(contact.platforms.bluebubbles?.handle);
      if (handles.length === 0) continue;
      this.contactHandles.set(contact.id, handles);
      for (const h of handles) if (!this.handleToContact.has(h)) this.handleToContact.set(h, contact.id);
    }

    for (const id of this.cfg.guest_inviters) {
      if (this.contactHandles.has(id)) this.guestInviters.push(id);
      else console.warn(`${this.tag} guest_inviters: "${id}" is not a contact with an iMessage handle; ignored`);
    }
    this.participants = new ParticipantCache(
      async (chatGuid) => {
        if (!this.client) return null;
        const chat = await this.client.getChatParticipants(chatGuid);
        return chat ? { displayName: chat.displayName, handles: chat.handles.map(normalizeHandle) } : null;
      },
      deps.now,
    );

    const password = this.env[this.cfg.password_env];
    if (!password) this.missingSecret = `${this.cfg.password_env} is not set`;
    else {
      this.client = new BlueBubblesClient({
        serverUrl: this.cfg.server_url,
        password,
        timeoutMs: this.cfg.request_timeout_ms,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    }
  }

  // ── Lifecycle and health ────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.stopping = false;
    if (this.missingSecret) {
      console.error(`${this.tag} ${this.missingSecret}; the adapter is up but cannot send or reach the server`);
      this.health_.lastError = this.missingSecret;
    }
    if (!this.env[this.cfg.webhook_token_env]) {
      console.error(`${this.tag} ${this.cfg.webhook_token_env} is not set; the webhook route will refuse every call`);
    }
    this.pruneSeen();
    // Never block or crash startup on an unreachable server.
    void this.checkHealth();
    if (!this.deps.noHealthTimer) {
      this.healthTimer = setInterval(() => {
        void this.checkHealth();
        this.pruneSeen();
      }, HEALTH_INTERVAL_MS);
      this.healthTimer.unref?.();
    }
    console.log(`${this.tag} Started (channel ${this.channel}, server ${this.cfg.server_url})`);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
    for (const t of this.typing.values()) clearTimeout(t);
    this.typing.clear();
    await this.flush();
  }

  /** Pings the server and `GET /server/info`; never throws. */
  async checkHealth(): Promise<void> {
    const at = new Date().toISOString();
    if (!this.client) {
      this.health_ = { ...this.health_, reachable: false, checkedAt: at, lastError: this.missingSecret };
      return;
    }
    try {
      await this.client.ping();
      let info = null;
      try {
        info = await this.client.serverInfo();
      } catch (err) {
        console.warn(`${this.tag} server/info failed: ${String(err instanceof Error ? err.message : err)}`);
      }
      const wasUp = this.health_.reachable;
      this.health_ = {
        reachable: true,
        checkedAt: at,
        serverVersion: info?.serverVersion ?? this.health_.serverVersion,
        privateApi: info ? info.privateApi && info.helperConnected : this.health_.privateApi,
        helperConnected: info ? info.helperConnected : this.health_.helperConnected,
        lastError: null,
      };
      if (!wasUp) console.log(`${this.tag} Server reachable (version ${this.health_.serverVersion ?? 'unknown'}, private API ${this.health_.privateApi ? 'connected' : 'not connected'})`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.health_.reachable || this.health_.checkedAt === null) console.warn(`${this.tag} Server unreachable: ${message}`);
      this.health_ = { ...this.health_, reachable: false, checkedAt: at, lastError: message };
    }
  }

  async health(): Promise<HealthStatus> {
    const h = this.health_;
    const details = {
      reachable: h.reachable,
      server_version: h.serverVersion,
      private_api_connected: h.privateApi,
      last_inbound_at: this.lastInboundAt,
      last_outbound_at: this.lastOutboundAt,
      last_checked_at: h.checkedAt,
      channel: this.channel,
      ...(h.lastError ? { last_error: h.lastError } : {}),
      ...(this.lastSendError ? { last_send_error: this.lastSendError } : {}),
      ...(this.privateApiFallbackAt ? { private_api_fallback_at: this.privateApiFallbackAt } : {}),
      ...(this.deadLettered > 0 ? { failed_sends: this.deadLettered } : {}),
      sends: this.sendCounts(),
      ...(this.lastSendFailure ? { last_send_failure: this.lastSendFailure } : {}),
    };
    const lastActivity = [this.lastInboundAt, this.lastOutboundAt].filter((x): x is string => !!x).sort().pop();
    return {
      status: h.reachable ? (this.cfg.private_api && h.privateApi === false ? 'degraded' : 'healthy') : 'unhealthy',
      ...(lastActivity ? { lastActivity } : {}),
      details,
    };
  }

  private sendCounts(): Record<string, number> {
    const c = { provisional: 0, delivered: 0, failed: 0 };
    for (const r of this.sends.values()) c[r.state]++;
    return { ...c, recovered: this.sendRecoveries, failures_seen: this.sendFailures };
  }

  /** Waits for webhook events that are still being processed. */
  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  // ── Delivery tracking ───────────────────────────────────────────────────────

  /**
   * A 200 from `POST /message/text` is provisional: Messages can still fail the
   * send afterwards (row error 22, not delivered), and a failed message stays
   * failed until someone retries it in Messages. We record each send by
   * `tempGuid` (the bus message id) and its BlueBubbles guid, follow
   * `updated-message` / `message-send-error` webhooks, and also check the
   * message row a few seconds after the send. A failure is logged, shown in the
   * adapter status and reported through `onSendFailed` (the bus records it as a
   * delivery failure the agent sees). There is no automatic resend in E106.
   */
  private trackSend(envelope: MessageEnvelope, guid: string | undefined): void {
    const tempGuid = envelope.id;
    this.sends.set(tempGuid, { guid: guid || null, state: 'provisional', at: new Date().toISOString(), envelope });
    for (const delay of this.deps.postSendCheckMs ?? [5000, 30000]) {
      const t = setTimeout(() => void this.checkSend(tempGuid), delay);
      t.unref?.();
    }
    if (guid) this.sendByGuid.set(guid, tempGuid);
    if (this.sends.size > 500) {
      const oldest = this.sends.keys().next().value as string;
      const old = this.sends.get(oldest);
      this.sends.delete(oldest);
      if (old?.guid) this.sendByGuid.delete(old.guid);
    }
  }

  /** Re-reads the message row of a send still provisional. Never throws. */
  private async checkSend(tempGuid: string): Promise<void> {
    const rec = this.sends.get(tempGuid);
    if (this.stopping || !rec || rec.state !== 'provisional' || !rec.guid || !this.client) return;
    try {
      const row = await this.client.getMessage(rec.guid);
      if (row) this.trackSendUpdate({ ...row, guid: rec.guid, tempGuid }, false);
    } catch (err) {
      console.debug(`${this.tag} post-send check failed: ${String(err instanceof Error ? err.message : err)}`);
    }
  }

  private trackSendUpdate(m: BlueBubblesMessage, isSendErrorEvent: boolean): void {
    const tempGuid = (m.tempGuid && this.sends.has(m.tempGuid) ? m.tempGuid : undefined) ?? (m.guid ? this.sendByGuid.get(m.guid) : undefined);
    if (!tempGuid) {
      if (isSendErrorEvent) {
        const message = `message ${m.tempGuid ?? m.guid ?? 'unknown'} failed to send (error ${m.error ?? '?'}); not one this adapter tracks`;
        this.lastSendError = { at: new Date().toISOString(), message };
        console.warn(`${this.tag} ${message}`);
      }
      return;
    }
    const rec = this.sends.get(tempGuid)!;
    if (!rec.guid && m.guid) {
      rec.guid = m.guid;
      this.sendByGuid.set(m.guid, tempGuid);
    }
    const err = typeof m.error === 'number' ? m.error : 0;
    const delivered = m.isDelivered === true || (typeof m.dateDelivered === 'number' && m.dateDelivered > 0);
    if (isSendErrorEvent || err !== 0) {
      if (rec.state !== 'failed') {
        rec.state = 'failed';
        this.sendFailures++;
        this.lastSendFailure = { at: new Date().toISOString(), bus_message_id: tempGuid, error_code: err };
        const reason = `iMessage send failed in Messages after the server accepted it (error ${err}); it stays failed until retried in Messages`;
        console.warn(`${this.tag} Send ${tempGuid}: ${reason}`);
        this.lastSendError = { at: this.lastSendFailure.at, message: reason };
        if (rec.envelope && this.deps.onSendFailed) {
          try {
            this.deps.onSendFailed(rec.envelope, reason);
          } catch (e) {
            console.error(`${this.tag} onSendFailed threw: ${String(e)}`);
          }
        }
      }
    } else if (delivered && rec.state !== 'delivered') {
      if (rec.state === 'failed') {
        this.sendRecoveries++;
        if (this.lastSendError?.message.includes('stays failed')) this.lastSendError = null;
        console.log(`${this.tag} Send ${tempGuid} was delivered after an earlier failure (retried in Messages)`);
      }
      rec.state = 'delivered';
    }
  }

  // ── Inbound ─────────────────────────────────────────────────────────────────

  /** Starts processing a webhook body without blocking the HTTP response (BlueBubbles must get a quick 200). */
  acceptWebhook(body: unknown): void {
    const p = this.handleWebhookEvent(body)
      .catch((err) => console.error(`${this.tag} Webhook handling failed: ${String(err instanceof Error ? err.message : err)}`))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /** Handles one webhook body `{ type, data }`. Never throws for bad input. */
  async handleWebhookEvent(body: unknown): Promise<WebhookOutcome> {
    if (!body || typeof body !== 'object') return 'ignored:malformed';
    const { type, data } = body as { type?: unknown; data?: unknown };
    if (typeof type !== 'string') return 'ignored:malformed';

    if (type === 'message-send-error') {
      this.trackSendUpdate((data ?? {}) as BlueBubblesMessage, true);
      return 'ignored:event';
    }
    if (type === 'updated-message') {
      // Delivery state of our own sends; edits and unsends are out of scope.
      this.trackSendUpdate((data ?? {}) as BlueBubblesMessage, false);
      return 'ignored:event';
    }
    if ((GROUP_EVENTS as readonly string[]).includes(type)) return this.handleGroupEvent(type, data);
    if (type !== 'new-message') return 'ignored:event';
    if (!data || typeof data !== 'object') return 'ignored:malformed';
    const msg = data as BlueBubblesMessage;
    if (typeof msg.guid !== 'string' || msg.guid.length === 0) return 'ignored:malformed';

    if (msg.isFromMe === true) return 'ignored:from-me';
    if (msg.associatedMessageGuid) {
      console.debug(`${this.tag} Tapback/association message ${msg.guid} ignored`);
      return 'ignored:association';
    }

    const chatGuid = msg.chats?.[0]?.guid ?? null;
    const isGroup = !!chatGuid && (isGroupChatGuid(chatGuid) || msg.chats?.[0]?.style === 43);
    if (isGroup && !this.cfg.groups.enabled) {
      console.log(`${this.tag} Group chat message dropped (adapters.bluebubbles.groups.enabled is false)`);
      return 'ignored:group';
    }

    // Allow-list first, so strangers leave no trace beyond an info line.
    const rawHandle = msg.handle?.address ?? '';
    const handle = normalizeHandle(rawHandle);
    const senderContact = rawHandle ? this.handleToContact.get(handle) : undefined;
    let group: GroupInbound | null = null;
    if (isGroup) {
      group = await this.admitGroupMessage(chatGuid!, msg, rawHandle ? handle : '', senderContact);
      if (!group) return 'ignored:group-sender';
    } else if (!senderContact) {
      console.log(`${this.tag} Message from unknown handle ${rawHandle ? maskHandle(handle) : '(none)'} dropped`);
      return 'ignored:unknown-sender';
    }
    const contactId = senderContact; // undefined for a guest
    const guest = group?.guestHandle ?? null;
    const topic = group?.topic ?? 'general';

    // Dedupe: claim the guid synchronously (BlueBubbles can redeliver, even concurrently).
    const claimed = this.deps.db
      .prepare(`INSERT OR IGNORE INTO bluebubbles_messages (adapter_id, guid, chat_guid, seen_at) VALUES (?, ?, ?, ?)`)
      .run(this.id, msg.guid, chatGuid, new Date().toISOString()).changes;
    if (claimed === 0) {
      console.debug(`${this.tag} Duplicate message ${msg.guid} ignored`);
      return 'ignored:duplicate';
    }

    const text = (msg.text ?? '').replace(/￼/g, '').trim();
    const attachmentRefs = msg.attachments ?? [];
    if (!text && attachmentRefs.length === 0) return 'ignored:empty';

    this.lastInboundAt = new Date().toISOString();
    // The per-contact 1:1 chat memory is for direct chats only: a group guid must never become a contact's DM.
    if (chatGuid && !isGroup && contactId) {
      this.deps.db
        .prepare(
          `INSERT INTO bluebubbles_chats (adapter_id, contact_id, chat_guid, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(adapter_id, contact_id) DO UPDATE SET chat_guid = excluded.chat_guid, updated_at = excluded.updated_at`,
        )
        .run(this.id, contactId, chatGuid, this.lastInboundAt);
    }

    const busId = randomUUID();
    const metadata: Record<string, unknown> = {
      chat_guid: chatGuid,
      bb_message_guid: msg.guid,
      raw_handle: rawHandle,
      platform_message_id: msg.guid,
    };
    if (group) metadata['imessage_group'] = true;
    let body_ = text || '[iMessage with no text]';
    let outcome: WebhookOutcome = 'delivered';

    // A typed answer to an open choice prompt comes back as a tap. Contacts only: a guest's "1" is never an answer.
    const prompt = contactId && text && attachmentRefs.length === 0 ? this.choiceStore.findOpenForContact(this.channel, contactId) : null;
    const promptHere = prompt && (group ? prompt.topic === topic : !isThreadTopic(prompt.topic)) ? prompt : null;
    const answerIndex = promptHere ? matchChoiceAnswer(text, promptHere.labels) : null;
    let reopen: string | null = null;
    if (contactId && promptHere && answerIndex !== null) {
      const tap = resolveChoiceTap(this.choiceStore, promptHere.id, answerIndex, contactId);
      if (tap.outcome === 'answered') {
        body_ = tap.body;
        Object.assign(metadata, tap.metadata);
        reopen = promptHere.id;
        outcome = 'choice-answered';
      }
    }

    // A guest's attachments are not fetched: a stranger's files stay on the server.
    const { attachments, failed } = guest ? { attachments: [] as Attachment[], failed: 0 } : await this.downloadAttachments(attachmentRefs);
    if (failed > 0) body_ = `${body_}\n[${failed} attachment${failed === 1 ? '' : 's'} could not be downloaded]`;

    const blocks: string[] = [];
    if (group) {
      const shared = {
        busId,
        topic,
        groupName: group.groupName,
        participants: group.participants,
        handleToContact: this.handleToContact,
      };
      if (guest) {
        blocks.push(renderSystemBlock('imessage-group', groupBlockText({ ...shared, from: `guest ${guest} (not a contact)` })));
        blocks.push(renderSystemBlock('imessage-guest', guestBlockText({ ...shared, handle: guest, owner: group.owner })));
        body_ = guestMessageBody({ handle: guest, owner: group.owner, text, attachments: attachmentRefs.length });
      } else {
        blocks.push(renderSystemBlock('imessage-group', groupBlockText({ ...shared, from: `contact ${contactId}` })));
      }
    }

    const message: InboundMessage = {
      id: busId,
      channel: this.channel,
      sender: guest ? `guest:${guest}` : `contact:${contactId}`,
      topic,
      payload: { type: 'text', body: body_ },
      metadata,
    };
    if (attachments.length > 0) message.attachments = attachments;
    if (typeof msg.dateCreated === 'number') message.timestamp = new Date(msg.dateCreated).toISOString();

    try {
      await processInbound(
        message,
        this.deps,
        group
          ? guest
            ? { blocks, guest: { address: guest, conversationContactId: group.owner } }
            : { blocks, conversationContactId: group.owner }
          : {},
      );
      console.log(
        `${this.tag} Delivered ${guest ? `guest message (${maskHandle(guest)}, invited via ${group!.owner})` : `message from contact ${contactId}`}` +
          `${group ? ` in group ${topic}` : ''}${outcome === 'choice-answered' ? ' (choice answer)' : ''}`,
      );
      return outcome;
    } catch (err) {
      if (reopen) this.choiceStore.reopen(reopen);
      // Let a redelivery try again.
      this.deps.db.prepare(`DELETE FROM bluebubbles_messages WHERE adapter_id = ? AND guid = ?`).run(this.id, msg.guid);
      console.error(`${this.tag} Inbound pipeline failed for ${msg.guid}: ${String(err instanceof Error ? err.message : err)}`);
      return 'error';
    }
  }

  // ── Group chats (E107) ──────────────────────────────────────────────────────

  /**
   * Decides whether a group message may reach the agent (see `checkGroupAdmission`)
   * and records the group (topic, guid, owner, name). Null when it is dropped; the
   * drop is logged with the sender masked and never the group's name or text.
   */
  private async admitGroupMessage(chatGuid: string, msg: BlueBubblesMessage, handle: string, senderContact: string | undefined): Promise<GroupInbound | null> {
    const topic = groupTopic(chatGuid);
    const known = this.deps.db
      .prepare(`SELECT owner_contact, display_name FROM bluebubbles_groups WHERE adapter_id = ? AND topic = ?`)
      .get(this.id, topic) as { owner_contact: string; display_name: string | null } | undefined;
    // One participant read per message: the cache answers unless the entry is stale or an event cleared it.
    const people = await this.participants.get(chatGuid);
    const handles = people?.handles ?? null;
    const admission = checkGroupAdmission({
      senderHandle: handle,
      senderContact,
      participants: handles,
      handleToContact: this.handleToContact,
      inviters: this.guestInviters,
      storedOwner: known?.owner_contact ?? null,
      maxGuests: this.cfg.groups.max_guests,
    });
    if (!admission.ok) {
      console.log(`${this.tag} Group message from ${handle ? maskHandle(handle) : '(none)'} dropped: ${admission.reason}`);
      return null;
    }
    const groupName = msg.chats?.[0]?.displayName || people?.displayName || known?.display_name || '';
    const now = new Date().toISOString();
    // The owner is recorded once, with the group, and kept (the participant list may change later).
    // Replies need the topic -> chat mapping, so the row is written even when the participant list is unknown.
    {
      this.deps.db
        .prepare(
          `INSERT INTO bluebubbles_groups (adapter_id, topic, chat_guid, owner_contact, display_name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(adapter_id, topic) DO UPDATE SET chat_guid = excluded.chat_guid, display_name = excluded.display_name, updated_at = excluded.updated_at`,
        )
        .run(this.id, topic, chatGuid, admission.owner, groupName || null, now, now);
      if (!known && !handles) console.warn(`${this.tag} Participants of group ${topic} unavailable; its owner was taken to be the sender`);
    }
    return {
      topic,
      owner: admission.owner,
      guestHandle: admission.kind === 'guest' ? admission.handle : null,
      groupName,
      participants: handles,
    };
  }

  /** `participant-*` and `group-name-change` webhooks: forget the cached participants, note a new name. */
  private handleGroupEvent(type: string, data: unknown): WebhookOutcome {
    if (!this.cfg.groups.enabled) return 'ignored:event';
    const m = (data && typeof data === 'object' ? data : {}) as BlueBubblesMessage;
    const chatGuid = m.chats?.[0]?.guid;
    if ((GROUP_PARTICIPANT_EVENTS as readonly string[]).includes(type)) {
      // An event naming no chat clears every list: a stale list is never worth keeping.
      this.participants.invalidate(chatGuid);
      console.log(`${this.tag} ${type} in ${chatGuid ? groupTopic(chatGuid) : 'a group (chat not named)'}; participant list will be re-read`);
      return 'group-updated';
    }
    if (type === 'group-name-change' && chatGuid) {
      const name = (m.groupTitle ?? m.chats?.[0]?.displayName ?? '').trim();
      this.deps.db
        .prepare(`UPDATE bluebubbles_groups SET display_name = ?, updated_at = ? WHERE adapter_id = ? AND topic = ?`)
        .run(name || null, new Date().toISOString(), this.id, groupTopic(chatGuid));
      console.log(`${this.tag} group-name-change in ${groupTopic(chatGuid)}`);
      return 'group-updated';
    }
    return 'ignored:event';
  }

  /** The `thread:<hash>` topic's group chat guid, or null when this adapter has not admitted a message from it. */
  private groupChatGuid(topic: string): string | null {
    const row = this.deps.db
      .prepare(`SELECT chat_guid FROM bluebubbles_groups WHERE adapter_id = ? AND topic = ?`)
      .get(this.id, topic) as { chat_guid: string } | undefined;
    return row?.chat_guid ?? null;
  }

  /** AdapterInstance.getTopicContext: the group's name, for a new session in it. */
  getTopicContext(channel: string, topic: string): string | null {
    if (channel !== this.channel || !isThreadTopic(topic)) return null;
    const row = this.deps.db
      .prepare(`SELECT display_name FROM bluebubbles_groups WHERE adapter_id = ? AND topic = ?`)
      .get(this.id, topic) as { display_name: string | null } | undefined;
    if (!row) return null;
    return `[Topic context] iMessage group chat${row.display_name ? ` named ${sanitizeDisplayName(row.display_name)} (unverified)` : ''}`;
  }

  private async downloadAttachments(refs: NonNullable<BlueBubblesMessage['attachments']>): Promise<{ attachments: Attachment[]; failed: number }> {
    const attachments: Attachment[] = [];
    if (refs.length === 0) return { attachments, failed: 0 };
    const media = resolveMediaConfig(this.deps.config, this.channel);
    if (!media || !this.client) {
      console.warn(`${this.tag} Received ${refs.length} attachment(s) but no agent with media config is routed from "${this.channel}" (or no client); skipping`);
      return { attachments, failed: refs.length };
    }
    let failed = 0;
    for (const ref of refs) {
      try {
        if ((ref.totalBytes ?? 0) > MAX_ATTACHMENT_BYTES) throw new Error(`too large (${ref.totalBytes} bytes)`);
        const buf = await this.client.downloadAttachment(ref.guid);
        const mimeType = ref.mimeType || undefined;
        const filename = ref.transferName?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim() || undefined;
        const { local_path } = persistAttachmentBuffer(this.deps.db, media, buf, { mime_type: mimeType, original_filename: filename });
        const a: Attachment = { type: mimeType?.startsWith('image/') ? 'image' : 'file', local_path };
        if (mimeType) a.mime_type = mimeType;
        if (filename) a.original_filename = filename;
        attachments.push(a);
      } catch (err) {
        failed++;
        console.error(`${this.tag} Attachment download failed: ${String(err instanceof Error ? err.message : err)}`);
      }
    }
    return { attachments, failed };
  }

  private pruneSeen(): void {
    try {
      this.deps.db.prepare(`DELETE FROM bluebubbles_messages WHERE seen_at < ?`).run(new Date(Date.now() - SEEN_RETENTION_MS).toISOString());
    } catch (err) {
      console.warn(`${this.tag} Prune failed: ${String(err)}`);
    }
  }

  // ── Outbound ────────────────────────────────────────────────────────────────

  /**
   * The chat to send to for a `contact:` recipient: the one they last wrote from;
   * else an existing 1:1 chat for their first handle, found on the server
   * (`any;-;<handle>` on macOS 26, `iMessage;-;<handle>` before); else
   * `any;-;<handle>`.
   */
  private async resolveChatGuid(recipient: string): Promise<{ chatGuid: string; contactId: string } | { error: string }> {
    const contactId = recipient.startsWith('contact:') ? recipient.slice('contact:'.length) : null;
    if (!contactId) return { error: `Recipient "${recipient}" is not a contact` };
    const handles = this.contactHandles.get(contactId);
    if (!handles || handles.length === 0) return { error: `Contact "${contactId}" has no iMessage handle (contacts.${contactId}.platforms.bluebubbles.handle)` };
    const row = this.deps.db
      .prepare(`SELECT chat_guid FROM bluebubbles_chats WHERE adapter_id = ? AND contact_id = ?`)
      .get(this.id, contactId) as { chat_guid: string } | undefined;
    if (row) return { chatGuid: row.chat_guid, contactId };
    const candidates = directChatGuids(handles[0]!);
    for (const guid of candidates) {
      try {
        if (this.client && (await this.client.chatExists(guid))) return { chatGuid: guid, contactId };
      } catch {
        break; // server trouble: the send itself will report it
      }
    }
    return { chatGuid: candidates[0]!, contactId };
  }

  async send(envelope: MessageEnvelope): Promise<DeliveryResult> {
    if (envelope.payload.type !== 'text') {
      return { success: false, error: `Unsupported payload type: ${envelope.payload.type}`, retryable: false };
    }
    if (!this.client) return { success: false, error: `BlueBubbles is not configured: ${this.missingSecret}`, retryable: false };
    // A `thread:` topic on this channel is a group chat (E107): the reply goes to the whole group.
    const groupGuid = isThreadTopic(envelope.topic) ? this.groupChatGuid(envelope.topic) : null;
    if (isThreadTopic(envelope.topic) && !groupGuid) {
      return { success: false, error: `No iMessage group chat is known for topic "${envelope.topic}"`, retryable: false };
    }
    const target = groupGuid ? this.groupTarget(envelope.recipient, groupGuid) : await this.resolveChatGuid(envelope.recipient);
    if ('error' in target) return { success: false, error: target.error, retryable: false };
    const { chatGuid, contactId } = target;
    this.stopTyping(chatGuid);

    try {
      return await this.deliver(envelope, chatGuid, contactId);
    } catch (err) {
      return this.failure(err);
    }
  }

  /** A group send: the chat is the group's; the recipient contact only owns a choice prompt. */
  private groupTarget(recipient: string, chatGuid: string): { chatGuid: string; contactId: string } | { error: string } {
    const contactId = recipient.startsWith('contact:') ? recipient.slice('contact:'.length) : null;
    if (!contactId) return { error: `Recipient "${recipient}" is not a contact` };
    return { chatGuid, contactId };
  }

  private failure(err: unknown): DeliveryResult {
    const e = err instanceof BlueBubblesError ? err : null;
    const message = err instanceof Error ? err.message : String(err);
    this.lastSendError = { at: new Date().toISOString(), message };
    this.deadLettered++;
    console.error(`${this.tag} Send failed: ${message}`);
    return { success: false, error: message, retryable: e?.retryable ?? false };
  }

  private async deliver(envelope: MessageEnvelope, chatGuid: string, contactId: string): Promise<DeliveryResult> {
    const payload = envelope.payload;
    if (payload.type !== 'text') return { success: false, error: 'Unsupported payload type', retryable: false };
    {
      let sent: BlueBubblesMessage;
      const fileSend = envelope.metadata['bluebubbles_send'];
      if (fileSend !== undefined) {
        const r = await this.sendFile(envelope, chatGuid, fileSend);
        if ('error' in r) return { success: false, error: r.error, retryable: false };
        sent = r.sent;
      } else {
        const choices = parseChoices(envelope.metadata['choices'], this.tag);
        let text = flattenMarkdown(payload.body);
        if (choices) text = appendChoicesList(text, choices.labels.map((l, i) => choices.buttons?.[i] ? { label: l, ...choices.buttons[i]! } : l));
        if (text.length === 0) return { success: false, error: 'Message body is empty after flattening Markdown', retryable: false };
        sent = await this.withRetry(envelope.id, (method) => this.client!.sendText({ chatGuid, tempGuid: envelope.id, message: text, method }));
        if (choices) this.recordChoicePrompt(envelope, contactId, choices, chatGuid);
      }
      this.lastOutboundAt = new Date().toISOString();
      this.lastSendError = null;
      // The contact's remembered 1:1 chat is never replaced by a group.
      if (!isGroupChatGuid(chatGuid)) this.rememberChat(contactId, chatGuid);
      this.trackSend(envelope, sent.guid);
      this.afterReply(chatGuid);
      return { success: true, ...(sent.guid ? { platformMessageId: sent.guid } : {}) };
    }
  }

  private rememberChat(contactId: string, chatGuid: string): void {
    this.deps.db
      .prepare(
        `INSERT INTO bluebubbles_chats (adapter_id, contact_id, chat_guid, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(adapter_id, contact_id) DO UPDATE SET chat_guid = excluded.chat_guid, updated_at = excluded.updated_at`,
      )
      .run(this.id, contactId, chatGuid, new Date().toISOString());
  }

  /**
   * Retries a send on network errors, timeouts and 5xx with backoff. `tempGuid`
   * (the bus message id) makes a retry idempotent: a server that still holds the
   * first attempt answers "already queued", which counts as sent. A Private API
   * failure falls back once to AppleScript for plain sends.
   */
  private async withRetry<T>(tempGuid: string, call: (method: 'private-api' | 'apple-script') => Promise<T>): Promise<T> {
    let method: 'private-api' | 'apple-script' = this.cfg.private_api ? 'private-api' : 'apple-script';
    let lastErr: unknown;
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!);
      try {
        return await call(method);
      } catch (err) {
        lastErr = err;
        if (!(err instanceof BlueBubblesError)) throw err;
        if (/already queued/i.test(err.serverMessage ?? '')) return { guid: '', tempGuid } as unknown as T;
        if (method === 'private-api' && /private ?api/i.test(err.serverMessage ?? '')) {
          console.warn(`${this.tag} Private API send failed (${err.serverMessage}); falling back to AppleScript`);
          this.privateApiFallbackAt = new Date().toISOString();
          method = 'apple-script';
          attempt--; // the fallback does not use up a retry
          if (attempt < -1) break;
          continue;
        }
        if (!err.retryable) throw err;
      }
    }
    throw lastErr;
  }

  /** `send_document`: the file goes through the attachment endpoint, then the caption as text. */
  private async sendFile(envelope: MessageEnvelope, chatGuid: string, raw: unknown): Promise<{ sent: BlueBubblesMessage } | { error: string }> {
    const parsed = documentSchema.safeParse(raw);
    if (!parsed.success) return { error: 'Invalid metadata.bluebubbles_send' };
    const spec = parsed.data;
    const check = checkDocumentPath(spec.path, resolveSendDirs(this.deps.config, this.cfg.send_paths), MAX_DOCUMENT_BYTES);
    if (!check.ok) return { error: `Cannot send ${spec.path}: ${check.error}` };
    const data = readFileSync(check.realPath);
    const name = basename(check.realPath);
    const sent = await this.withRetry(envelope.id, (method) =>
      this.client!.sendAttachment({ chatGuid, tempGuid: envelope.id, name, method, data }),
    );
    if (spec.caption) {
      const caption = flattenMarkdown(spec.caption);
      if (caption) await this.withRetry(`${envelope.id}-caption`, (method) => this.client!.sendText({ chatGuid, tempGuid: `${envelope.id}-caption`, message: caption, method }));
    }
    return { sent };
  }

  private recordChoicePrompt(envelope: MessageEnvelope, contactId: string, choices: NonNullable<ReturnType<typeof parseChoices>>, chatGuid: string): void {
    try {
      const commands = parseChoiceCommands(envelope.metadata['choice_commands'], choices.labels.length, this.tag);
      const prompt = this.choiceStore.create(
        {
          id: randomUUID(),
          channel: this.channel,
          topic: envelope.topic || 'general',
          contactId,
          labels: choices.labels,
          commands: commands ?? null,
          buttons: choices.buttons ?? null,
          platformMessageId: null,
          busMessageId: envelope.id,
        },
        DEFAULT_CHOICE_TTL_MS,
      );
      this.choiceStore.supersedeOpenForContact(this.channel, contactId, prompt.id);
      void chatGuid;
    } catch (err) {
      console.warn(`${this.tag} Could not record choice prompt: ${String(err)}`);
    }
  }

  /** Mark the chat read after the agent has replied (Private API only); best effort. */
  private afterReply(chatGuid: string): void {
    if (!this.cfg.private_api || !this.client) return;
    this.client.markRead(chatGuid).catch((err) => console.debug(`${this.tag} markRead failed: ${String(err instanceof Error ? err.message : err)}`));
  }

  // ── Tapbacks, typing, read ──────────────────────────────────────────────────

  /** `react_to_message`: `platformMessageId` is the BlueBubbles message guid. Throws on an emoji with no tapback. */
  async react(platformMessageId: string, reaction: string): Promise<void> {
    const tapback = tapbackFor(reaction);
    if (!tapback) throw new Error(`"${reaction}" is not an iMessage tapback. Supported: ${SUPPORTED_TAPBACK_EMOJI}`);
    if (!this.client) throw new Error(`BlueBubbles is not configured: ${this.missingSecret}`);
    if (!this.cfg.private_api) throw new Error('Tapbacks need the BlueBubbles Private API (adapters.bluebubbles.private_api)');
    let chatGuid = (
      this.deps.db.prepare(`SELECT chat_guid FROM bluebubbles_messages WHERE adapter_id = ? AND guid = ?`).get(this.id, platformMessageId) as
        | { chat_guid: string | null }
        | undefined
    )?.chat_guid;
    if (!chatGuid) chatGuid = (await this.client.getMessage(platformMessageId))?.chats?.[0]?.guid;
    if (!chatGuid) throw new Error(`Cannot find the chat of message ${platformMessageId}`);
    await this.client.react({ chatGuid, selectedMessageGuid: platformMessageId, reaction: tapback });
  }

  async markRead(platformMessageId: string): Promise<void> {
    const row = this.deps.db.prepare(`SELECT chat_guid FROM bluebubbles_messages WHERE adapter_id = ? AND guid = ?`).get(this.id, platformMessageId) as
      | { chat_guid: string | null }
      | undefined;
    if (row?.chat_guid && this.client && this.cfg.private_api) await this.client.markRead(row.chat_guid);
  }

  /** Typing indicator while a turn runs: started here, stopped when the reply is sent (or after 2 minutes). */
  startTyping(contactId: string, channel?: string, topic?: string): void {
    if (!this.cfg.private_api || !this.client) return;
    if (channel && channel !== this.channel) return;
    // Only a chat we already know (the contact has written): typing never opens a conversation.
    // A group topic (E107) types in that group.
    const groupGuid = topic && isThreadTopic(topic) ? this.groupChatGuid(topic) : null;
    const row = groupGuid
      ? { chat_guid: groupGuid }
      : (this.deps.db
          .prepare(`SELECT chat_guid FROM bluebubbles_chats WHERE adapter_id = ? AND contact_id = ?`)
          .get(this.id, contactId) as { chat_guid: string } | undefined);
    if (!row || this.typing.has(row.chat_guid)) return;
    const chatGuid = row.chat_guid;
    this.client.setTyping(chatGuid, true).catch((err) => console.debug(`${this.tag} typing start failed: ${String(err instanceof Error ? err.message : err)}`));
    const timer = setTimeout(() => this.stopTyping(chatGuid), TYPING_MAX_MS);
    timer.unref?.();
    this.typing.set(chatGuid, timer);
  }

  private stopTyping(chatGuid: string): void {
    const timer = this.typing.get(chatGuid);
    if (!timer) return;
    clearTimeout(timer);
    this.typing.delete(chatGuid);
    this.client?.setTyping(chatGuid, false).catch((err) => console.debug(`${this.tag} typing stop failed: ${String(err instanceof Error ? err.message : err)}`));
  }

  /** The webhook shared secret (from the environment variable named in config); read by the webhook route. */
  get webhookToken(): string | undefined {
    return this.env[this.cfg.webhook_token_env] || undefined;
  }
}
