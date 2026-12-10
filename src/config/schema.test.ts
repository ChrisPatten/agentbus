import { describe, it, expect } from 'vitest';
import {
  AppConfigSchema,
  getTelegramInstances,
  getCcHeadlessInstances,
  getCcPoolInstances,
  journalingThresholdForChannel,
} from './schema.js';
import type { AppConfig, CcHeadlessAdapterConfig } from './schema.js';

function makeConfig(telegram: AppConfig['adapters']['telegram']): AppConfig {
  return {
    bus: { http_port: 3000, db_path: ':memory:', log_level: 'info' },
    adapters: { telegram },
    contacts: {},
    topics: ['general'],
    memory: {
      summarizer_interval_ms: 60000,
      session_idle_threshold_ms: 1800000,
      claude_api_model: 'claude-opus-4-6',
      summary_max_tokens: 8192,
      session_close_min_messages: 0,
    },
    scheduler: { tick_interval_ms: 30000, enabled: true },
    schedules: [],
    pipeline: {
      dedup_window_ms: 30000,
      drop_unrouted: false,
      topic_rules: [],
      priority_weights: { base_score: 0, topic_bonus: 40, vip_sender_bonus: 20, urgency_keyword_bonus: 15 },
      urgency_keywords: [],
      vip_contacts: [],
      routes: [],
    },
  } as unknown as AppConfig;
}

describe('getTelegramInstances', () => {
  it('returns empty array when telegram is not configured', () => {
    const config = makeConfig(undefined);
    expect(getTelegramInstances(config)).toEqual([]);
  });

  it('legacy single-bot form returns one entry with name=null', () => {
    const config = makeConfig({ token: 'bot123:ABC', poll_timeout: 30 } as AppConfig['adapters']['telegram']);
    const instances = getTelegramInstances(config);
    expect(instances).toHaveLength(1);
    expect(instances[0]!.name).toBeNull();
    expect(instances[0]!.token).toBe('bot123:ABC');
    expect(instances[0]!.poll_timeout).toBe(30);
  });

  it('legacy single-bot form preserves plugin field', () => {
    const config = makeConfig({ token: 'bot123:ABC', poll_timeout: 30, plugin: 'my-plugin' } as AppConfig['adapters']['telegram']);
    const instances = getTelegramInstances(config);
    expect(instances[0]!.plugin).toBe('my-plugin');
  });

  it('named-record form returns one entry per key with correct names', () => {
    const config = makeConfig({
      peggy: { token: 'bot-peggy:XYZ', poll_timeout: 30 },
      jarvis: { token: 'bot-jarvis:ABC', poll_timeout: 60 },
    } as AppConfig['adapters']['telegram']);
    const instances = getTelegramInstances(config);
    expect(instances).toHaveLength(2);
    const peggy = instances.find((i) => i.name === 'peggy');
    const jarvis = instances.find((i) => i.name === 'jarvis');
    expect(peggy?.token).toBe('bot-peggy:XYZ');
    expect(jarvis?.poll_timeout).toBe(60);
  });

  it('throws on duplicate tokens across instances', () => {
    const config = makeConfig({
      peggy: { token: 'shared-token:ABC', poll_timeout: 30 },
      jarvis: { token: 'shared-token:ABC', poll_timeout: 30 },
    } as AppConfig['adapters']['telegram']);
    expect(() => getTelegramInstances(config)).toThrow(/Duplicate Telegram bot token/);
    expect(() => getTelegramInstances(config)).toThrow(/"jarvis"/);
  });

  it('throws on instance name containing a colon', () => {
    const config = makeConfig({
      'my:bot': { token: 'tok:A', poll_timeout: 30 },
    } as AppConfig['adapters']['telegram']);
    expect(() => getTelegramInstances(config)).toThrow(/Invalid Telegram instance name/);
    expect(() => getTelegramInstances(config)).toThrow(/"my:bot"/);
  });

  it('throws on instance name containing a slash', () => {
    const config = makeConfig({
      'my/bot': { token: 'tok:B', poll_timeout: 30 },
    } as AppConfig['adapters']['telegram']);
    expect(() => getTelegramInstances(config)).toThrow(/Invalid Telegram instance name/);
  });

  it('throws on instance name with uppercase letters', () => {
    const config = makeConfig({
      'MyBot': { token: 'tok:C', poll_timeout: 30 },
    } as AppConfig['adapters']['telegram']);
    expect(() => getTelegramInstances(config)).toThrow(/Invalid Telegram instance name/);
  });

  it('accepts instance names with lowercase letters, digits, hyphens, and underscores', () => {
    const config = makeConfig({
      'my-bot_2': { token: 'tok:D', poll_timeout: 30 },
    } as AppConfig['adapters']['telegram']);
    const instances = getTelegramInstances(config);
    expect(instances[0]!.name).toBe('my-bot_2');
  });
});

describe('getCcHeadlessInstances', () => {
  function configWith(headless: unknown): AppConfig {
    const base = makeConfig(undefined);
    return { ...base, adapters: { ...base.adapters, 'cc-headless': headless } } as unknown as AppConfig;
  }

  it('returns empty array when cc-headless is not configured', () => {
    expect(getCcHeadlessInstances(configWith(undefined))).toEqual([]);
  });

  it('legacy single-instance form returns one entry with name=null', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: { 'cc-headless': { agent_id: 'peggy', system_prompt: 'You are Peggy.' } },
      memory: {},
    });
    const instances = getCcHeadlessInstances(config);
    expect(instances).toHaveLength(1);
    expect(instances[0]!.name).toBeNull();
    expect(instances[0]!.agent_id).toBe('peggy');
    expect(instances[0]!.system_prompt).toBe('You are Peggy.');
    expect(instances[0]!.max_concurrent_turns).toBe(5);
    expect(instances[0]!.reserved_system_slots).toBe(1);
  });

  it('rejects reserved capacity at or above the total limit', () => {
    expect(() => AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: { 'cc-headless': {
        agent_id: 'peggy', system_prompt: 'You are Peggy.',
        max_concurrent_turns: 2, reserved_system_slots: 2,
      } },
      memory: {},
    })).toThrow(/reserved_system_slots/);
  });

  it('named-record form returns one entry per key with correct names', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-headless': {
          peggy: { agent_id: 'peggy', system_prompt: 'You are Peggy.' },
          pokeclaude: { agent_id: 'pokeclaude', system_prompt: 'You are pokeclaude.' },
        },
      },
      memory: {},
    });
    const instances = getCcHeadlessInstances(config);
    expect(instances).toHaveLength(2);
    const peggy = instances.find((i) => i.name === 'peggy');
    const pokeclaude = instances.find((i) => i.name === 'pokeclaude');
    expect(peggy?.agent_id).toBe('peggy');
    expect(pokeclaude?.agent_id).toBe('pokeclaude');
  });

  it('throws on duplicate agent_id across instances', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-headless': {
          peggy: { agent_id: 'shared', system_prompt: 'A' },
          pokeclaude: { agent_id: 'shared', system_prompt: 'B' },
        },
      },
      memory: {},
    });
    expect(() => getCcHeadlessInstances(config)).toThrow(/Duplicate cc-headless agent_id/);
    expect(() => getCcHeadlessInstances(config)).toThrow(/"pokeclaude"/);
  });

  it('throws on invalid instance name', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-headless': {
          'My Agent': { agent_id: 'a', system_prompt: 'A' },
        },
      },
      memory: {},
    });
    expect(() => getCcHeadlessInstances(config)).toThrow(/Invalid cc-headless instance name/);
  });
});

describe('getCcPoolInstances', () => {
  function configWith(pool: unknown): AppConfig {
    const base = makeConfig(undefined);
    return { ...base, adapters: { ...base.adapters, 'cc-pool': pool } } as unknown as AppConfig;
  }

  it('returns empty array when cc-pool is not configured', () => {
    expect(getCcPoolInstances(configWith(undefined))).toEqual([]);
  });

  it('single-instance form returns one entry with name=null', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          agent_id: 'peggy',
          tmux_session: 'peggy-pool',
          claude_bin: '/usr/local/bin/claude',
        },
      },
      memory: {},
    });
    const instances = getCcPoolInstances(config);
    expect(instances).toHaveLength(1);
    expect(instances[0]!.name).toBeNull();
    expect(instances[0]!.agent_id).toBe('peggy');
    expect(instances[0]!.tmux_session).toBe('peggy-pool');
    expect(instances[0]!.panes).toBe(2);
    expect(instances[0]!.growth).toBe('fixed');
  });

  it('defaults launch_ack_pattern to a substring of the real dev-channels confirmation prompt, not the old "experimental" value', () => {
    // Regression test: the old default ('experimental') never appeared
    // anywhere in the actual --dangerously-load-development-channels
    // confirmation prompt (verified against a real captured pane, CLI
    // v2.1.274 — see docs/CC_POOL_ADAPTER.md), so the ack-handshake pattern
    // check in src/pool/pane.ts never matched and falsely reported the
    // prompt dismissed on the very first `Enter`, leaving the pane stuck at
    // that confirmation screen forever. The real prompt's header reads
    // "WARNING: Loading development channels".
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          agent_id: 'peggy',
          tmux_session: 'peggy-pool',
          claude_bin: '/usr/local/bin/claude',
        },
      },
      memory: {},
    });
    const instances = getCcPoolInstances(config);
    expect(instances[0]!.launch_ack_pattern).toBe('loading development channels');

    const realPromptCapture = [
      '────────────────────────────────────────────────────────────────',
      '  WARNING: Loading development channels',
      '',
      '  --dangerously-load-development-channels is for local channel development',
      '  only. Do not use this option to run channels you have downloaded off the',
      '  internet.',
      '',
      '  Please use --channels to run a list of approved channels.',
      '',
      '  Channels: server:agentbus',
      '',
      '  ❯ 1. I am using this for local development',
      '    2. Exit',
      '',
      '  Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(realPromptCapture.toLowerCase().includes(instances[0]!.launch_ack_pattern.toLowerCase())).toBe(true);
    expect(realPromptCapture.toLowerCase().includes('experimental')).toBe(false);
  });

  it('named-record form returns one entry per key with correct names', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          peggy: { agent_id: 'peggy', tmux_session: 'peggy-pool', claude_bin: '/usr/local/bin/claude' },
          jarvis: { agent_id: 'jarvis', tmux_session: 'jarvis-pool', claude_bin: '/usr/local/bin/claude' },
        },
      },
      memory: {},
    });
    const instances = getCcPoolInstances(config);
    expect(instances).toHaveLength(2);
    const peggy = instances.find((i) => i.name === 'peggy');
    const jarvis = instances.find((i) => i.name === 'jarvis');
    expect(peggy?.agent_id).toBe('peggy');
    expect(jarvis?.agent_id).toBe('jarvis');
  });

  it('throws on duplicate agent_id across instances', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          peggy: { agent_id: 'shared', tmux_session: 'peggy-pool', claude_bin: '/usr/local/bin/claude' },
          jarvis: { agent_id: 'shared', tmux_session: 'jarvis-pool', claude_bin: '/usr/local/bin/claude' },
        },
      },
      memory: {},
    });
    expect(() => getCcPoolInstances(config)).toThrow(/Duplicate cc-pool agent_id/);
    expect(() => getCcPoolInstances(config)).toThrow(/"jarvis"/);
  });

  it('throws on duplicate tmux_session across instances', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          peggy: { agent_id: 'peggy', tmux_session: 'shared-session', claude_bin: '/usr/local/bin/claude' },
          jarvis: { agent_id: 'jarvis', tmux_session: 'shared-session', claude_bin: '/usr/local/bin/claude' },
        },
      },
      memory: {},
    });
    expect(() => getCcPoolInstances(config)).toThrow(/Duplicate cc-pool tmux_session/);
    expect(() => getCcPoolInstances(config)).toThrow(/"jarvis"/);
  });

  it('throws on invalid instance name', () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          'My Pool': { agent_id: 'a', tmux_session: 'a-pool', claude_bin: '/usr/local/bin/claude' },
        },
      },
      memory: {},
    });
    expect(() => getCcPoolInstances(config)).toThrow(/Invalid cc-pool instance name/);
  });

  it('throws when claude_bin is not an absolute path', () => {
    expect(() =>
      AppConfigSchema.parse({
        bus: { db_path: ':memory:' },
        adapters: {
          'cc-pool': {
            agent_id: 'peggy',
            tmux_session: 'peggy-pool',
            claude_bin: 'claude',
          },
        },
        memory: {},
      }),
    ).toThrow();
  });

  it("throws when growth is 'fixed' and max_panes is below panes", () => {
    const config = AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          agent_id: 'peggy',
          tmux_session: 'peggy-pool',
          claude_bin: '/usr/local/bin/claude',
          panes: 4,
          growth: 'fixed',
          max_panes: 2,
        },
      },
      memory: {},
    });
    expect(() => getCcPoolInstances(config)).toThrow(/max_panes/);
  });

  describe('lease.soft_cap_panes / over_cap_idle_ms', () => {
    const pool = (extra: Record<string, unknown>) => ({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          agent_id: 'peggy', tmux_session: 'peggy-pool', claude_bin: '/usr/local/bin/claude',
          panes: 3, growth: 'dynamic', max_panes: 10, ...extra,
        },
      },
      memory: {},
    });

    it('is off by default: both keys unset after parsing', () => {
      const [inst] = getCcPoolInstances(AppConfigSchema.parse(pool({})));
      expect(inst!.lease.soft_cap_panes).toBeUndefined();
      expect(inst!.lease.over_cap_idle_ms).toBeUndefined();
    });

    it('accepts a soft cap up to the pool capacity (max_panes for dynamic, panes for fixed)', () => {
      const [inst] = getCcPoolInstances(AppConfigSchema.parse(pool({ lease: { soft_cap_panes: 5, over_cap_idle_ms: 900_000 } })));
      expect(inst!.lease).toMatchObject({ soft_cap_panes: 5, over_cap_idle_ms: 900_000 });
      expect(() => getCcPoolInstances(AppConfigSchema.parse(pool({ lease: { soft_cap_panes: 10 } })))).not.toThrow();
      expect(() =>
        getCcPoolInstances(AppConfigSchema.parse(pool({ growth: 'fixed', max_panes: undefined, lease: { soft_cap_panes: 3 } }))),
      ).not.toThrow();
    });

    it('rejects a soft cap above capacity', () => {
      expect(() => getCcPoolInstances(AppConfigSchema.parse(pool({ lease: { soft_cap_panes: 11 } })))).toThrow(/soft_cap_panes \(11\).*capacity \(10/);
      expect(() =>
        getCcPoolInstances(AppConfigSchema.parse(pool({ growth: 'fixed', max_panes: undefined, lease: { soft_cap_panes: 4 } }))),
      ).toThrow(/soft_cap_panes/);
    });

    it('rejects a soft cap below 1 and a non-positive over_cap_idle_ms', () => {
      expect(() => AppConfigSchema.parse(pool({ lease: { soft_cap_panes: 0 } }))).toThrow();
      expect(() => AppConfigSchema.parse(pool({ lease: { soft_cap_panes: 2.5 } }))).toThrow();
      expect(() => AppConfigSchema.parse(pool({ lease: { over_cap_idle_ms: 0 } }))).toThrow();
      expect(() => AppConfigSchema.parse(pool({ lease: { over_cap_idle_ms: -5 } }))).toThrow();
    });
  });
});

describe('AppConfigSchema — agents (E17)', () => {
  const base = {
    bus: { db_path: ':memory:' },
    adapters: {},
    memory: {},
  };

  it('defaults agents to empty object when omitted', () => {
    const parsed = AppConfigSchema.parse(base);
    expect(parsed.agents).toEqual({});
  });

  it('parses a full agent media block', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      agents: {
        'agent:claude': {
          media: { download_path: '/tmp/agentbus/claude', ttl_seconds: 7200 },
        },
      },
    });
    expect(parsed.agents['agent:claude']?.media?.download_path).toBe('/tmp/agentbus/claude');
    expect(parsed.agents['agent:claude']?.media?.ttl_seconds).toBe(7200);
  });

  it('defaults ttl_seconds to 3600 when omitted', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      agents: {
        'agent:claude': {
          media: { download_path: '/tmp/agentbus/claude' },
        },
      },
    });
    expect(parsed.agents['agent:claude']?.media?.ttl_seconds).toBe(3600);
  });

  it('allows an agent entry with no media block', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      agents: {
        'agent:claude': {},
      },
    });
    expect(parsed.agents['agent:claude']?.media).toBeUndefined();
  });

  it('rejects negative or zero ttl_seconds', () => {
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        agents: {
          'agent:claude': { media: { download_path: '/tmp', ttl_seconds: -1 } },
        },
      }),
    ).toThrow();
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        agents: {
          'agent:claude': { media: { download_path: '/tmp', ttl_seconds: 0 } },
        },
      }),
    ).toThrow();
  });

  it('rejects empty download_path', () => {
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        agents: {
          'agent:claude': { media: { download_path: '' } },
        },
      }),
    ).toThrow();
  });

  it('rejects relative download_path', () => {
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        agents: {
          'agent:claude': { media: { download_path: './media' } },
        },
      }),
    ).toThrow();
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        agents: {
          'agent:claude': { media: { download_path: 'media/downloads' } },
        },
      }),
    ).toThrow();
  });
});

describe('AppConfigSchema — bus.host', () => {
  const base = {
    bus: { db_path: ':memory:' },
    adapters: {},
    memory: {},
  };

  it('defaults bus.host to 127.0.0.1 (loopback only)', () => {
    const parsed = AppConfigSchema.parse(base);
    expect(parsed.bus.host).toBe('127.0.0.1');
  });

  it('accepts an explicit host override', () => {
    const parsed = AppConfigSchema.parse({ ...base, bus: { ...base.bus, host: '0.0.0.0' } });
    expect(parsed.bus.host).toBe('0.0.0.0');
  });
});

describe('AppConfigSchema — pebble (E25)', () => {
  const base = {
    bus: { db_path: ':memory:' },
    adapters: {},
    memory: {},
  };

  it('defaults adapters.pebble.enabled to true and max_body_bytes to 65536 when the block is present', () => {
    const parsed = AppConfigSchema.parse({ ...base, adapters: { pebble: {} } });
    expect(parsed.adapters.pebble?.enabled).toBe(true);
    expect(parsed.adapters.pebble?.max_body_bytes).toBe(65536);
  });

  it('defaults adapters.pebble.logging to disabled with logs/webhooks as the base dir (E38)', () => {
    const parsed = AppConfigSchema.parse({ ...base, adapters: { pebble: {} } });
    expect(parsed.adapters.pebble?.logging).toEqual({ enabled: false, dir: 'logs/webhooks' });
  });

  it('allows overriding adapters.pebble.logging (E38)', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      adapters: { pebble: { logging: { enabled: true, dir: '/var/log/agentbus-webhooks' } } },
    });
    expect(parsed.adapters.pebble?.logging).toEqual({ enabled: true, dir: '/var/log/agentbus-webhooks' });
  });

  it('allows adapters.pebble to be omitted entirely', () => {
    const parsed = AppConfigSchema.parse(base);
    expect(parsed.adapters.pebble).toBeUndefined();
  });

  it('parses a contact with a pebble token', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      contacts: {
        chris: { id: 'chris', displayName: 'Chris', platforms: { pebble: { token: 'tok-chris' } } },
      },
    });
    expect(parsed.contacts['chris']?.platforms.pebble?.token).toBe('tok-chris');
  });

  it('rejects an empty pebble token', () => {
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        contacts: {
          chris: { id: 'chris', displayName: 'Chris', platforms: { pebble: { token: '' } } },
        },
      }),
    ).toThrow();
  });

  it('rejects two contacts sharing the same pebble token', () => {
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        contacts: {
          chris: { id: 'chris', displayName: 'Chris', platforms: { pebble: { token: 'shared' } } },
          alice: { id: 'alice', displayName: 'Alice', platforms: { pebble: { token: 'shared' } } },
        },
      }),
    ).toThrow(/Duplicate pebble token/);
  });

  it('allows distinct contacts with distinct pebble tokens', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      contacts: {
        chris: { id: 'chris', displayName: 'Chris', platforms: { pebble: { token: 'tok-chris' } } },
        alice: { id: 'alice', displayName: 'Alice', platforms: { pebble: { token: 'tok-alice' } } },
      },
    });
    expect(parsed.contacts['chris']?.platforms.pebble?.token).toBe('tok-chris');
    expect(parsed.contacts['alice']?.platforms.pebble?.token).toBe('tok-alice');
  });
});

describe('AppConfigSchema — pipeline.relays (E26)', () => {
  const base = {
    bus: { db_path: ':memory:' },
    adapters: {},
    memory: {},
  };

  it('defaults pipeline.relays to an empty array', () => {
    const parsed = AppConfigSchema.parse(base);
    expect(parsed.pipeline.relays).toEqual([]);
  });

  it('parses a relay rule and defaults target.template to {{body}}', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      pipeline: {
        relays: [{ match: { channel: 'pebble' }, target: { channel: 'telegram:peggy' } }],
      },
    });
    expect(parsed.pipeline.relays).toEqual([
      { match: { channel: 'pebble' }, target: { channel: 'telegram:peggy', template: '{{body}}' } },
    ]);
  });

  it('parses an explicit template', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      pipeline: {
        relays: [
          {
            match: { channel: 'pebble', sender: 'contact:chris' },
            target: { channel: 'telegram:peggy', template: 'Pebble ring voice note:\n{{body}}' },
          },
        ],
      },
    });
    expect(parsed.pipeline.relays[0]?.target.template).toBe('Pebble ring voice note:\n{{body}}');
  });

  it('rejects a relay rule with no target.channel', () => {
    expect(() =>
      AppConfigSchema.parse({
        ...base,
        pipeline: { relays: [{ match: {}, target: {} }] },
      }),
    ).toThrow();
  });
});

describe('AppConfigSchema — cc-headless memory + journaling (E20)', () => {
  const base = {
    bus: { db_path: ':memory:' },
    adapters: {},
    memory: {},
  };

  function parseHeadless(overrides: Record<string, unknown> = {}) {
    const parsed = AppConfigSchema.parse({
      ...base,
      adapters: {
        'cc-headless': { system_prompt: 'You are an assistant.', ...overrides },
      },
    });
    return parsed.adapters['cc-headless'] as CcHeadlessAdapterConfig;
  }

  it('memory + journaling defaults parse', () => {
    const h = parseHeadless();
    expect(h.memory).toEqual({
      dir: 'memory',
      index_file: 'MEMORY.md',
      daily_subdir: 'daily',
      journal_lookback_days: 3,
    });
    expect(h.journaling.enabled).toBe(true);
    expect(h.journaling.threshold_ms).toEqual({ default: 1_800_000 });
    expect(h.journaling.prompt).toMatch(/journaling turn/);
  });

  it('accepts a flat-number threshold_ms', () => {
    const h = parseHeadless({ journaling: { threshold_ms: 60_000 } });
    expect(h.journaling.threshold_ms).toBe(60_000);
  });

  it('accepts a per-channel threshold_ms record with default', () => {
    const h = parseHeadless({
      journaling: { threshold_ms: { telegram: 1_800_000, email: 86_400_000, default: 1_800_000 } },
    });
    expect(h.journaling.threshold_ms).toEqual({
      telegram: 1_800_000,
      email: 86_400_000,
      default: 1_800_000,
    });
  });

  it('rejects a per-channel threshold_ms without a default key', () => {
    expect(() => parseHeadless({ journaling: { threshold_ms: { telegram: 1_800_000 } } })).toThrow();
  });

  it('rejects a negative / zero threshold_ms', () => {
    expect(() => parseHeadless({ journaling: { threshold_ms: -1 } })).toThrow();
    expect(() => parseHeadless({ journaling: { threshold_ms: 0 } })).toThrow();
  });

  it('rejects a negative journal_lookback_days', () => {
    expect(() => parseHeadless({ memory: { journal_lookback_days: -1 } })).toThrow();
  });

  it('leaves ceiling_ms unset by default (E30 — idle-only, pre-E30 behavior)', () => {
    const h = parseHeadless();
    expect(h.journaling.ceiling_ms).toBeUndefined();
  });

  it('accepts an explicit ceiling_ms (E30)', () => {
    const h = parseHeadless({ journaling: { ceiling_ms: 1_800_000 } });
    expect(h.journaling.ceiling_ms).toBe(1_800_000);
  });

  it('rejects a negative / zero ceiling_ms (E30)', () => {
    expect(() => parseHeadless({ journaling: { ceiling_ms: -1 } })).toThrow();
    expect(() => parseHeadless({ journaling: { ceiling_ms: 0 } })).toThrow();
  });

  it('allows journal_lookback_days of 0', () => {
    const h = parseHeadless({ memory: { journal_lookback_days: 0 } });
    expect(h.memory.journal_lookback_days).toBe(0);
  });

  it('accepts and drops the retired memory keys', () => {
    const parsed = AppConfigSchema.parse({
      ...base,
      memory: { ...base.memory, structured_extraction: true, claude_api_model: 'x', summary_max_tokens: 10, context_window_hours: 48, memory_inject_exclude: ['telegram'] },
    });
    for (const k of ['structured_extraction', 'claude_api_model', 'summary_max_tokens', 'context_window_hours', 'memory_inject_exclude']) {
      expect(parsed.memory).not.toHaveProperty(k);
    }
  });
});

describe('journalingThresholdForChannel (E20)', () => {
  it('flat number applies to any channel', () => {
    expect(journalingThresholdForChannel(60_000, 'telegram')).toBe(60_000);
    expect(journalingThresholdForChannel(60_000, 'email')).toBe(60_000);
  });

  it('record resolves the channel-specific value', () => {
    const t = { telegram: 1_800_000, email: 86_400_000, default: 900_000 };
    expect(journalingThresholdForChannel(t, 'telegram')).toBe(1_800_000);
    expect(journalingThresholdForChannel(t, 'email')).toBe(86_400_000);
  });

  it('record falls back to default for an unlisted channel', () => {
    const t = { telegram: 1_800_000, default: 900_000 };
    expect(journalingThresholdForChannel(t, 'sms')).toBe(900_000);
  });
});

describe('cc-pool watchdog config', () => {
  const parse = (watchdog?: unknown) =>
    AppConfigSchema.safeParse({
      bus: { db_path: ':memory:' },
      adapters: {
        'cc-pool': {
          agent_id: 'peggy',
          tmux_session: 'peggy-pool',
          claude_bin: '/usr/local/bin/claude',
          ...(watchdog === undefined ? {} : { watchdog }),
        },
      },
      memory: {},
    });

  it('leaves watchdog undefined when omitted', () => {
    const r = parse();
    expect(r.success).toBe(true);
    if (r.success) expect(getCcPoolInstances(r.data)[0]!.watchdog).toBeUndefined();
  });

  it('accepts valid values', () => {
    const r = parse({
      enabled: false,
      observe_only: true,
      sample_interval_ms: 1000,
      stall_after_ms: 60000,
      alert_contact: 'contact:chris',
      alert_channel: 'telegram:peggy',
      alert_after_ms: 900000,
      pattern_alert_after_ms: 0,
      remind_after_ms: 3600000,
    });
    expect(r.success).toBe(true);
  });

  it.each([
    [{ sample_interval_ms: 0 }],
    [{ stall_after_ms: -5 }],
    [{ stall_after_ms: 1.5 }],
    [{ enabled: 'yes' }],
    [{ observe_only: 1 }],
    [{ alert_contact: 42 }],
    [{ alert_channel: '' }],
    [{ alert_after_ms: 0 }],
    [{ pattern_alert_after_ms: -1 }],
    [{ remind_after_ms: 0 }],
  ])('rejects invalid watchdog %j', (wd) => {
    expect(parse(wd).success).toBe(false);
  });
});

describe('AppConfigSchema — tool_status (E79)', () => {
  const base = {
    bus: { db_path: ':memory:' },
    adapters: {},
    memory: {},
  };

  it('defaults to phrases mode', () => {
    expect(AppConfigSchema.parse(base).tool_status).toEqual({ mode: 'phrases' });
  });

  it('accepts raw mode and a phrases file, and rejects other modes', () => {
    expect(AppConfigSchema.parse({ ...base, tool_status: { mode: 'raw', phrases_file: '/x.json' } }).tool_status).toEqual({
      mode: 'raw',
      phrases_file: '/x.json',
    });
    expect(AppConfigSchema.safeParse({ ...base, tool_status: { mode: 'loud' } }).success).toBe(false);
  });
});

describe('cc-pool conversation_models (E95)', () => {
  const parse = (extra: unknown) =>
    AppConfigSchema.safeParse({
      bus: { db_path: ':memory:' },
      adapters: { 'cc-pool': { agent_id: 'peggy', tmux_session: 'p', claude_bin: '/c', conversation_models: extra } },
      memory: {},
    });

  it('accepts a rule and defaults keep_warm to false', () => {
    const r = parse([{ match: { channel: 'telegram:peggy:group:-1', topic: 'thread:abc' }, model: 'haiku' }]);
    expect(r.success).toBe(true);
    if (r.success) {
      const rule = getCcPoolInstances(r.data)[0]!.conversation_models![0]!;
      expect(rule.keep_warm).toBe(false);
      expect(rule.model).toBe('haiku');
    }
  });

  it('is optional', () => {
    expect(getCcPoolInstances(AppConfigSchema.parse({
      bus: { db_path: ':memory:' },
      adapters: { 'cc-pool': { agent_id: 'peggy', tmux_session: 'p', claude_bin: '/c' } },
      memory: {},
    }))[0]!.conversation_models).toBeUndefined();
  });

  it('rejects a missing channel, empty model, and unknown keys', () => {
    expect(parse([{ match: { topic: 't' }, model: 'haiku' }]).success).toBe(false);
    expect(parse([{ match: { channel: 'c' }, model: '' }]).success).toBe(false);
    expect(parse([{ match: { channel: 'c', bogus: 1 }, model: 'haiku' }]).success).toBe(false);
    expect(parse([{ match: { channel: 'c' }, model: 'haiku', extra: true }]).success).toBe(false);
  });
});

describe('AppConfigSchema — adapters.bluebubbles (E106)', () => {
  const base = {
    bus: { http_port: 3000, db_path: ':memory:' },
    memory: {},
    contacts: {},
  } as Record<string, unknown>;
  const parse = (bluebubbles: unknown, contacts: unknown = {}) =>
    AppConfigSchema.safeParse({ ...base, contacts, adapters: { bluebubbles } });

  it('accepts a full valid block', () => {
    const r = parse({
      enabled: true, server_url: 'http://192.168.65.2:1234', password_env: 'BLUEBUBBLES_PASSWORD',
      webhook_token_env: 'BLUEBUBBLES_WEBHOOK_TOKEN', private_api: true,
      allowed_source_cidrs: ['192.168.65.0/24', '127.0.0.1/32'], agent: 'peggy',
    });
    expect(r.success).toBe(true);
  });
  it('defaults enabled, env names, private_api, cidrs and timeout', () => {
    const r = parse({ server_url: 'http://192.168.65.2:1234', agent: 'peggy' });
    expect(r.success && r.data.adapters.bluebubbles).toMatchObject({
      enabled: true, password_env: 'BLUEBUBBLES_PASSWORD', webhook_token_env: 'BLUEBUBBLES_WEBHOOK_TOKEN',
      private_api: true, allowed_source_cidrs: ['192.168.65.0/24', '127.0.0.1/32'], request_timeout_ms: 15000,
    });
  });
  it('rejects a missing server_url, a bad URL, a missing or malformed agent, and an empty env name', () => {
    expect(parse({ agent: 'peggy' }).success).toBe(false);
    expect(parse({ server_url: 'not a url', agent: 'peggy' }).success).toBe(false);
    expect(parse({ server_url: 'http://x:1' }).success).toBe(false);
    expect(parse({ server_url: 'http://x:1', agent: 'Peggy Two' }).success).toBe(false);
    expect(parse({ server_url: 'http://x:1', agent: 'peggy', password_env: '' }).success).toBe(false);
  });
  it('no longer accepts the old webhook_port / plugin fields as meaningful (they are stripped)', () => {
    const r = parse({ server_url: 'http://x:1', agent: 'peggy', webhook_port: 99, plugin: 'x' });
    expect(r.success && 'webhook_port' in (r.data.adapters.bluebubbles as object)).toBe(false);
  });
  it('accepts a contact handle as a string or a list, and rejects an empty list', () => {
    const c = (handle: unknown) => ({ chris: { id: 'chris', displayName: 'Chris', platforms: { bluebubbles: { handle } } } });
    expect(parse({ server_url: 'http://x:1', agent: 'peggy' }, c('+15555550100')).success).toBe(true);
    expect(parse({ server_url: 'http://x:1', agent: 'peggy' }, c(['+15555550100', 'a@b.c'])).success).toBe(true);
    expect(parse({ server_url: 'http://x:1', agent: 'peggy' }, c([])).success).toBe(false);
  });
});
