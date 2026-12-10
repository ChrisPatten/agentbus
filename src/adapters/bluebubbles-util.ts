/**
 * BlueBubbles adapter helpers (E106): pure functions with no I/O, so they are
 * shared by the adapter, the webhook route, the contact-resolve stage and the
 * registration CLI.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { renderRichPlain } from '../outbound/rich.js';
import { choiceLabel, type ChoiceItem } from '../choices/validate.js';

/** Path of the webhook route (the query string carries the token). */
export const BLUEBUBBLES_WEBHOOK_PATH = '/api/v1/bluebubbles/webhook';

/** True for channels served by the BlueBubbles adapter (`imessage:<agent>`). */
export function isImessageChannel(channel: string): boolean {
  return channel === 'imessage' || channel.startsWith('imessage:');
}

/**
 * Normalises an iMessage handle for comparison: an email is lowercased; a phone
 * number becomes E.164 (`+15555550100`). A bare 10-digit number is taken as US
 * (+1) and an 11-digit one starting with 1 likewise. Returns the trimmed,
 * lowercased input unchanged when it looks like neither.
 */
export function normalizeHandle(raw: string): string {
  const t = raw.trim();
  if (t.includes('@')) return t.toLowerCase();
  const digits = t.replace(/\D/g, '');
  if (digits.length === 0) return t.toLowerCase();
  if (t.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

/** The handles configured for a contact (string or list), normalised, in config order, de-duplicated. */
export function configuredHandles(handle: string | string[] | undefined): string[] {
  if (handle === undefined) return [];
  const list = Array.isArray(handle) ? handle : [handle];
  return [...new Set(list.map(normalizeHandle))];
}

/** Masks a handle for logs: keeps the last 4 characters of a phone number, the domain of an email. */
export function maskHandle(handle: string): string {
  if (handle.includes('@')) return `***@${handle.split('@').pop()}`;
  return `***${handle.slice(-4)}`;
}

// ── Webhook auth ──────────────────────────────────────────────────────────────

/** Constant-time comparison of two secrets (both hashed first, so lengths do not leak). */
export function secretsEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** True when `ip` (IPv4, or an IPv4-mapped IPv6 address) lies in any of the IPv4 CIDRs. A malformed CIDR matches nothing. */
export function ipInCidrs(ip: string, cidrs: readonly string[]): boolean {
  const bare = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(bare) !== 4) return false;
  const addr = ipv4ToInt(bare);
  if (addr === null) return false;
  for (const cidr of cidrs) {
    const [base, bitsRaw] = cidr.split('/');
    const baseInt = base ? ipv4ToInt(base) : null;
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    if (baseInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    const size = 2 ** (32 - bits);
    if (Math.floor(addr / size) === Math.floor(baseInt / size)) return true;
  }
  return false;
}

/** A request URL safe to log: the webhook route's query string (the token) is dropped. */
export function redactUrlForLog(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return url;
  const path = url.slice(0, q);
  return path === BLUEBUBBLES_WEBHOOK_PATH || path.startsWith(`${BLUEBUBBLES_WEBHOOK_PATH}/`) ? `${path}?[redacted]` : url;
}

/** True when `url` is the webhook route (with or without a query string). */
export function isBlueBubblesWebhookUrl(url: string): boolean {
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  return path === BLUEBUBBLES_WEBHOOK_PATH;
}

// ── Chats ─────────────────────────────────────────────────────────────────────

/**
 * Candidate guids of a 1:1 chat with `handle`, most likely first. BlueBubbles on
 * macOS 26 names chats `any;-;<handle>`; older macOS used `iMessage;-;<handle>`.
 */
export function directChatGuids(handle: string): string[] {
  return [`any;-;${handle}`, `iMessage;-;${handle}`];
}

/** Group chats carry `;+;` in their guid (style 43); a direct chat has `;-;` (style 45). */
export function isGroupChatGuid(guid: string): boolean {
  return guid.includes(';+;');
}

// ── Tapbacks ──────────────────────────────────────────────────────────────────

const TAPBACKS: Array<[string[], string]> = [
  [['❤️', '❤', '♥️', '♥'], 'love'],
  [['👍'], 'like'],
  [['👎'], 'dislike'],
  [['😂'], 'laugh'],
  [['‼️', '‼', '❗'], 'emphasize'],
  [['❓', '?'], 'question'],
];

/** Tapback name for an emoji, or null when iMessage has no such tapback. */
export function tapbackFor(emoji: string): string | null {
  const e = emoji.trim();
  for (const [emojis, name] of TAPBACKS) if (emojis.includes(e)) return name;
  return null;
}

export const SUPPORTED_TAPBACK_EMOJI = '❤️ 👍 👎 😂 ‼️ ❓';

// ── Text ──────────────────────────────────────────────────────────────────────

/** iMessage shows plain text: flatten Markdown (emphasis, code, headings, tables, links) to readable plain text. */
export function flattenMarkdown(body: string): string {
  return renderRichPlain(body, 'markdown')
    .replace(/^\s*```[^\n]*$/gm, '') // fence lines
    .replace(/`([^`\n]+)`/g, '$1') // inline code
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Appends a numbered list of `choices` (iMessage has no buttons). */
export function appendChoicesList(body: string, choices: ChoiceItem[]): string {
  const list = choices
    .map((item, i) => {
      const extra = typeof item === 'string' ? '' : item.copy_text !== undefined ? ` (${item.copy_text})` : item.url !== undefined ? ` (${item.url})` : '';
      return `${i + 1}. ${choiceLabel(item)}${extra}`;
    })
    .join('\n');
  return `${body}\n\n${list}`;
}

/**
 * Maps a typed answer to the index of a prompt's labels: "2" or "2." picks the
 * second, otherwise a case-insensitive match of the whole text against a label.
 * Null when it is neither (an ordinary message).
 */
export function matchChoiceAnswer(text: string, labels: readonly string[]): number | null {
  const t = text.trim();
  const num = /^(\d{1,2})[.)]?$/.exec(t);
  if (num) {
    const i = Number(num[1]) - 1;
    return i >= 0 && i < labels.length ? i : null;
  }
  const low = t.toLowerCase();
  const idx = labels.findIndex((l) => l.trim().toLowerCase() === low);
  return idx >= 0 ? idx : null;
}
