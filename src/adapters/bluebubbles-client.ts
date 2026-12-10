/**
 * BlueBubbles REST client (E106). Thin wrapper over fetch: authentication
 * (`?password=` on every call), a per-call timeout, and uniform error handling.
 *
 * The password is only ever placed in the query string of the outgoing request.
 * It is never part of an error message, a log line or a thrown value: errors
 * name the method and path only.
 *
 * API shapes follow BlueBubbles Server v1.9.x (see docs/BLUEBUBBLES_ADAPTER.md).
 * Every JSON response is `{ status, message, data?, error? }`.
 */

export class BlueBubblesError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 for a network error / timeout. */
    readonly httpStatus: number,
    /** True for failures worth retrying (network, timeout, 5xx). */
    readonly retryable: boolean,
    /** The server's `error.message` / `message` text, when it sent one. */
    readonly serverMessage?: string,
  ) {
    super(message);
    this.name = 'BlueBubblesError';
  }
}

export interface BlueBubblesClientOptions {
  serverUrl: string;
  password: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

export interface BlueBubblesServerInfo {
  serverVersion: string | null;
  osVersion: string | null;
  privateApi: boolean;
  helperConnected: boolean;
  proxyService: string | null;
}

export interface BlueBubblesWebhook {
  id: number;
  url: string;
  events: string[];
}

/** The parts of a BlueBubbles message object this adapter reads. */
export interface BlueBubblesMessage {
  guid: string;
  tempGuid?: string;
  text?: string | null;
  isFromMe?: boolean;
  dateCreated?: number;
  error?: number;
  isDelivered?: boolean;
  dateDelivered?: number | null;
  associatedMessageGuid?: string | null;
  associatedMessageType?: string | null;
  handle?: { address?: string | null } | null;
  chats?: Array<{ guid: string; style?: number; displayName?: string | null }>;
  /** Group events (`group-name-change`): the new title. */
  groupTitle?: string | null;
  attachments?: Array<{ guid: string; mimeType?: string | null; transferName?: string | null; totalBytes?: number | null }>;
}

type Json = Record<string, unknown>;

export class BlueBubblesClient {
  private readonly base: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: BlueBubblesClientOptions) {
    this.base = opts.serverUrl.replace(/\/+$/, '');
    this.password = opts.password;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private url(path: string, query?: Record<string, string>): string {
    const q = new URLSearchParams({ password: this.password, ...(query ?? {}) });
    return `${this.base}/api/v1/${path}?${q.toString()}`;
  }

  private async raw(method: string, path: string, init: { query?: Record<string, string>; json?: unknown; form?: FormData }): Promise<Response> {
    const label = `${method} /api/v1/${path}`;
    const headers: Record<string, string> = {};
    let body: BodyInit | undefined;
    if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.json);
    } else if (init.form) {
      body = init.form;
    }
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, init.query), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const why = name === 'TimeoutError' || name === 'AbortError' ? `timed out after ${this.timeoutMs} ms` : 'connection failed';
      throw new BlueBubblesError(`BlueBubbles ${label}: ${why}`, 0, true);
    }
    return res;
  }

  private async call(method: string, path: string, init: { query?: Record<string, string>; json?: unknown; form?: FormData } = {}): Promise<Json> {
    const label = `${method} /api/v1/${path}`;
    const res = await this.raw(method, path, init);
    let payload: Json | null = null;
    try {
      payload = (await res.json()) as Json;
    } catch {
      payload = null;
    }
    if (!res.ok || (payload && typeof payload['status'] === 'number' && (payload['status'] as number) >= 400)) {
      const errObj = payload?.['error'];
      const serverMessage =
        (errObj && typeof errObj === 'object' ? ((errObj as Json)['message'] as string | undefined) : undefined) ??
        (typeof payload?.['message'] === 'string' ? (payload['message'] as string) : undefined);
      const code = res.ok ? ((payload?.['status'] as number | undefined) ?? res.status) : res.status;
      throw new BlueBubblesError(`BlueBubbles ${label}: HTTP ${code}${serverMessage ? ` (${serverMessage})` : ''}`, code, code >= 500, serverMessage);
    }
    return payload ?? {};
  }

  /** Liveness: `GET /ping`. */
  async ping(): Promise<void> {
    await this.call('GET', 'ping');
  }

  /** `GET /server/info`: version and Private API state. */
  async serverInfo(): Promise<BlueBubblesServerInfo> {
    const data = ((await this.call('GET', 'server/info'))['data'] ?? {}) as Json;
    return {
      serverVersion: typeof data['server_version'] === 'string' ? data['server_version'] : null,
      osVersion: typeof data['os_version'] === 'string' ? data['os_version'] : null,
      privateApi: data['private_api'] === true,
      helperConnected: data['helper_connected'] === true,
      proxyService: typeof data['proxy_service'] === 'string' ? data['proxy_service'] : null,
    };
  }

  /** `POST /message/text`. `tempGuid` is the bus message id, so a retry cannot double-send. */
  async sendText(args: { chatGuid: string; tempGuid: string; message: string; method: 'private-api' | 'apple-script' }): Promise<BlueBubblesMessage> {
    const res = await this.call('POST', 'message/text', { json: args });
    return (res['data'] ?? {}) as BlueBubblesMessage;
  }

  /** `POST /message/attachment` (multipart). */
  async sendAttachment(args: {
    chatGuid: string;
    tempGuid: string;
    name: string;
    method: 'private-api' | 'apple-script';
    data: Uint8Array;
    mimeType?: string;
  }): Promise<BlueBubblesMessage> {
    const form = new FormData();
    form.set('chatGuid', args.chatGuid);
    form.set('tempGuid', args.tempGuid);
    form.set('name', args.name);
    form.set('method', args.method);
    form.set('attachment', new Blob([args.data as BlobPart], { type: args.mimeType ?? 'application/octet-stream' }), args.name);
    const res = await this.call('POST', 'message/attachment', { form });
    return (res['data'] ?? {}) as BlueBubblesMessage;
  }

  /** `POST /message/react` (Private API). `reaction` is love, like, dislike, laugh, emphasize or question. */
  async react(args: { chatGuid: string; selectedMessageGuid: string; reaction: string; partIndex?: number }): Promise<void> {
    await this.call('POST', 'message/react', { json: { partIndex: 0, ...args } });
  }

  /** `GET /message/:guid?with=chats`: used to find a message's chat. */
  async getMessage(guid: string): Promise<BlueBubblesMessage | null> {
    try {
      const res = await this.call('GET', `message/${encodeURIComponent(guid)}`, { query: { with: 'chats' } });
      return (res['data'] ?? null) as BlueBubblesMessage | null;
    } catch (err) {
      if (err instanceof BlueBubblesError && err.httpStatus === 404) return null;
      throw err;
    }
  }

  /** `GET /chat/:guid`: true when the chat exists (404 "Chat does not exist!" is false). */
  async chatExists(chatGuid: string): Promise<boolean> {
    try {
      await this.call('GET', `chat/${encodeURIComponent(chatGuid)}`);
      return true;
    } catch (err) {
      if (err instanceof BlueBubblesError && err.httpStatus === 404) return false;
      throw err;
    }
  }

  /**
   * `GET /chat/:guid?with=participants` (E107): the display name and the other
   * participants' handles (BlueBubbles leaves the agent's own Apple ID out).
   * Null when the chat does not exist.
   */
  async getChatParticipants(chatGuid: string): Promise<{ displayName: string; handles: string[] } | null> {
    try {
      const res = await this.call('GET', `chat/${encodeURIComponent(chatGuid)}`, { query: { with: 'participants' } });
      const data = (res['data'] ?? {}) as Json;
      const list = Array.isArray(data['participants']) ? (data['participants'] as Json[]) : [];
      const handles = list.map((p) => (typeof p['address'] === 'string' ? p['address'] : '')).filter((a) => a.length > 0);
      return { displayName: typeof data['displayName'] === 'string' ? data['displayName'] : '', handles };
    } catch (err) {
      if (err instanceof BlueBubblesError && err.httpStatus === 404) return null;
      throw err;
    }
  }

  /** `POST /chat/:guid/read` (Private API). */
  async markRead(chatGuid: string): Promise<void> {
    await this.call('POST', `chat/${encodeURIComponent(chatGuid)}/read`);
  }

  /** `POST` / `DELETE /chat/:guid/typing` (Private API). */
  async setTyping(chatGuid: string, on: boolean): Promise<void> {
    await this.call(on ? 'POST' : 'DELETE', `chat/${encodeURIComponent(chatGuid)}/typing`);
  }

  /** `GET /attachment/:guid/download`: the file's bytes. */
  async downloadAttachment(guid: string): Promise<Buffer> {
    const res = await this.raw('GET', `attachment/${encodeURIComponent(guid)}/download`, {});
    if (!res.ok) {
      throw new BlueBubblesError(`BlueBubbles GET /api/v1/attachment/:guid/download: HTTP ${res.status}`, res.status, res.status >= 500);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  // ── Webhooks (registration CLI) ─────────────────────────────────────────────

  async listWebhooks(): Promise<BlueBubblesWebhook[]> {
    const data = ((await this.call('GET', 'webhook'))['data'] ?? []) as Array<Json>;
    return data.map((w) => ({
      id: Number(w['id']),
      url: String(w['url'] ?? ''),
      events: Array.isArray(w['events']) ? (w['events'] as unknown[]).map(String) : [],
    }));
  }

  /**
   * `POST /webhook`. `blockPrivateAddresses: false` is sent explicitly: a server
   * that has "Allow API webhooks to reach local network addresses" off refuses a
   * LAN target either way, and says so in the error.
   */
  async createWebhook(url: string, events: string[]): Promise<BlueBubblesWebhook> {
    const w = ((await this.call('POST', 'webhook', { json: { url, events, blockPrivateAddresses: false } }))['data'] ?? {}) as Json;
    return { id: Number(w['id']), url: String(w['url'] ?? url), events: Array.isArray(w['events']) ? (w['events'] as unknown[]).map(String) : events };
  }

  async deleteWebhook(id: number): Promise<void> {
    await this.call('DELETE', `webhook/${id}`);
  }
}
