import { describe, it, expect } from 'vitest';
import {
  normalizeHandle, configuredHandles, ipInCidrs, redactUrlForLog, tapbackFor, flattenMarkdown, matchChoiceAnswer,
  isImessageChannel, isGroupChatGuid, secretsEqual, maskHandle, appendChoicesList,
} from './bluebubbles-util.js';

describe('bluebubbles-util', () => {
  it('normalises phone numbers to E.164 and lowercases emails', () => {
    expect(normalizeHandle('(555) 555-0100')).toBe('+15555550100');
    expect(normalizeHandle('555-555-0100')).toBe('+15555550100');
    expect(normalizeHandle('1 555 555 0100')).toBe('+15555550100');
    expect(normalizeHandle('+1 (555) 555-0100')).toBe('+15555550100');
    expect(normalizeHandle('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizeHandle(' Chris@Example.COM ')).toBe('chris@example.com');
    expect(configuredHandles(['(555) 555-0100', '+15555550100', 'A@B.c'])).toEqual(['+15555550100', 'a@b.c']);
    expect(configuredHandles(undefined)).toEqual([]);
  });
  it('matches IPv4 CIDRs, including IPv4-mapped IPv6, and rejects the rest', () => {
    const c = ['192.168.65.0/24', '127.0.0.1/32'];
    expect(ipInCidrs('192.168.65.2', c)).toBe(true);
    expect(ipInCidrs('::ffff:192.168.65.255', c)).toBe(true);
    expect(ipInCidrs('127.0.0.1', c)).toBe(true);
    expect(ipInCidrs('192.168.66.2', c)).toBe(false);
    expect(ipInCidrs('127.0.0.2', c)).toBe(false);
    expect(ipInCidrs('::1', c)).toBe(false);
    expect(ipInCidrs('garbage', c)).toBe(false);
    expect(ipInCidrs('192.168.65.2', ['bad/33', 'x'])).toBe(false);
    expect(ipInCidrs('1.2.3.4', ['0.0.0.0/0'])).toBe(true);
  });
  it('redacts only the webhook route query', () => {
    expect(redactUrlForLog('/api/v1/bluebubbles/webhook?token=s3cret')).toBe('/api/v1/bluebubbles/webhook?[redacted]');
    expect(redactUrlForLog('/api/v1/messages?x=1')).toBe('/api/v1/messages?x=1');
    expect(redactUrlForLog('/api/v1/health')).toBe('/api/v1/health');
  });
  it('maps tapbacks and rejects others', () => {
    expect(tapbackFor('❤️')).toBe('love');
    expect(tapbackFor('❤')).toBe('love');
    expect(tapbackFor('‼️')).toBe('emphasize');
    expect(tapbackFor('🎉')).toBeNull();
  });
  it('flattens Markdown to plain text', () => {
    const t = flattenMarkdown('# Title\n\n**bold** and _it_ and `code` and [link](https://x.y)\n\n```\nblock\n```\n');
    expect(t).not.toMatch(/[*`#]|\]\(/);
    expect(t).toContain('bold');
    expect(t).toContain('block');
  });
  it('maps typed answers to choices', () => {
    const l = ['Yes', 'Not now', '3 days'];
    expect(matchChoiceAnswer('2', l)).toBe(1);
    expect(matchChoiceAnswer(' 1. ', l)).toBe(0);
    expect(matchChoiceAnswer('not NOW', l)).toBe(1);
    expect(matchChoiceAnswer('4', l)).toBeNull();
    expect(matchChoiceAnswer('maybe', l)).toBeNull();
    expect(matchChoiceAnswer('3 days', l)).toBe(2);
  });
  it('misc helpers', () => {
    expect(isImessageChannel('imessage:peggy')).toBe(true);
    expect(isImessageChannel('email:peggy')).toBe(false);
    expect(isGroupChatGuid('any;+;chat123')).toBe(true);
    expect(isGroupChatGuid('any;-;+1617')).toBe(false);
    expect(secretsEqual('a', 'a')).toBe(true);
    expect(secretsEqual('a', 'ab')).toBe(false);
    expect(maskHandle('+15555550100')).toBe('***0100');
    expect(maskHandle('a@b.com')).toBe('***@b.com');
    expect(appendChoicesList('Q', ['A', { label: 'B', url: 'https://x.y' }])).toBe('Q\n\n1. A\n2. B (https://x.y)');
  });
});
