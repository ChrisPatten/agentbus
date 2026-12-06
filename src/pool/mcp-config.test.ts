import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  writePaneMcpConfig,
  cleanupPaneMcpConfig,
  resolveAdapterCommand,
  type PaneMcpConfigOptions,
} from './mcp-config.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────
// Real temp directories on disk (no fs mocking) — a fresh root per test, with
// `workingDir`/`outDir` as subdirectories, tracked here and removed in
// afterEach.

const fixtureRoots: string[] = [];

function setupFixture(): { workingDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'agentbus-pool-mcp-'));
  fixtureRoots.push(root);
  const workingDir = join(root, 'project');
  const outDir = join(root, 'out');
  mkdirSync(workingDir, { recursive: true });
  // outDir deliberately NOT pre-created — writePaneMcpConfig must create it.
  return { workingDir, outDir };
}

function baseOpts(overrides: Partial<PaneMcpConfigOptions> & { workingDir: string; outDir: string }): PaneMcpConfigOptions {
  return {
    paneAgentId: 'peggy-pool-2',
    agentbusConfigPath: '/abs/path/to/config.yaml',
    ...overrides,
  };
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── writePaneMcpConfig ───────────────────────────────────────────────────────

describe('writePaneMcpConfig', () => {
  it('generates an agentbus-only config when no project .mcp.json exists', () => {
    const { workingDir, outDir } = setupFixture();

    const outPath = writePaneMcpConfig(baseOpts({ workingDir, outDir }));
    const written = JSON.parse(readFileSync(outPath, 'utf-8'));

    expect(Object.keys(written.mcpServers)).toEqual(['agentbus']);
    // One node process per pane (no npx/tsx CLI wrappers): this test runs
    // from source, so it's the running node binary with the tsx loader.
    expect(written.mcpServers.agentbus).toEqual({
      type: 'stdio',
      command: process.execPath,
      args: ['--import', expect.stringMatching(/^file:\/\/.*\/tsx\/dist\/loader\.mjs$/), expect.stringMatching(/src\/adapters\/cc\.ts$/)],
      env: {
        AGENTBUS_CONFIG: '/abs/path/to/config.yaml',
        AGENTBUS_AGENT_ID: 'peggy-pool-2',
      },
    });
  });

  it('passes the pool poll interval to cc.ts as AGENTBUS_POLL_INTERVAL_MS', () => {
    const { workingDir, outDir } = setupFixture();

    const outPath = writePaneMcpConfig(baseOpts({ workingDir, outDir, pollIntervalMs: 250 }));
    const written = JSON.parse(readFileSync(outPath, 'utf-8'));

    expect(written.mcpServers.agentbus.env.AGENTBUS_POLL_INTERVAL_MS).toBe('250');
  });

  it('preserves an unrelated "bmp" server from the project .mcp.json and still sets agentbus correctly', () => {
    const { workingDir, outDir } = setupFixture();
    const projectConfig = {
      mcpServers: {
        bmp: { type: 'stdio', command: 'some-bmp-binary', args: ['--flag', 'value'] },
      },
    };
    writeFileSync(join(workingDir, '.mcp.json'), JSON.stringify(projectConfig), 'utf-8');

    const outPath = writePaneMcpConfig(
      baseOpts({ workingDir, outDir, paneAgentId: 'peggy-pool-3', agentbusConfigPath: '/abs/config-3.yaml' }),
    );
    const written = JSON.parse(readFileSync(outPath, 'utf-8'));

    expect(Object.keys(written.mcpServers).sort()).toEqual(['agentbus', 'bmp']);
    // bmp untouched, verbatim.
    expect(written.mcpServers.bmp).toEqual(projectConfig.mcpServers.bmp);
    // agentbus reflects this pane's own identity, not anything from the project file.
    expect(written.mcpServers.agentbus.env.AGENTBUS_AGENT_ID).toBe('peggy-pool-3');
    expect(written.mcpServers.agentbus.env.AGENTBUS_CONFIG).toBe('/abs/config-3.yaml');
  });

  it('overwrites a project .mcp.json that already hardcodes its own agentbus entry (the hazard this story exists to prevent)', () => {
    const { workingDir, outDir } = setupFixture();
    const projectConfig = {
      mcpServers: {
        agentbus: {
          type: 'stdio',
          command: 'npx',
          args: ['tsx', '/some/other/checked-in/path/cc.js'],
          env: {
            AGENTBUS_CONFIG: '/some/other/config.yaml',
            AGENTBUS_AGENT_ID: 'peggy', // hardcoded single agent id — the hazard
          },
        },
      },
    };
    writeFileSync(join(workingDir, '.mcp.json'), JSON.stringify(projectConfig), 'utf-8');

    const outPath = writePaneMcpConfig(
      baseOpts({ workingDir, outDir, paneAgentId: 'peggy-pool-4', agentbusConfigPath: '/abs/config-4.yaml' }),
    );
    const written = JSON.parse(readFileSync(outPath, 'utf-8'));

    expect(Object.keys(written.mcpServers)).toEqual(['agentbus']);
    expect(written.mcpServers.agentbus.env.AGENTBUS_AGENT_ID).toBe('peggy-pool-4');
    expect(written.mcpServers.agentbus.env.AGENTBUS_AGENT_ID).not.toBe('peggy');
    expect(written.mcpServers.agentbus.env.AGENTBUS_CONFIG).toBe('/abs/config-4.yaml');
    expect(written.mcpServers.agentbus.command).toBe(process.execPath);
    expect(written.mcpServers.agentbus.args.at(-1)).toMatch(/src\/adapters\/cc\.ts$/);
  });

  it('does not throw and falls back to agentbus-only when the project .mcp.json contains invalid JSON', () => {
    const { workingDir, outDir } = setupFixture();
    writeFileSync(join(workingDir, '.mcp.json'), '{ this is not valid json,,,', 'utf-8');

    let outPath = '';
    expect(() => {
      outPath = writePaneMcpConfig(baseOpts({ workingDir, outDir, paneAgentId: 'peggy-pool-5' }));
    }).not.toThrow();

    const written = JSON.parse(readFileSync(outPath, 'utf-8'));
    expect(Object.keys(written.mcpServers)).toEqual(['agentbus']);
    expect(written.mcpServers.agentbus.env.AGENTBUS_AGENT_ID).toBe('peggy-pool-5');
  });

  it('produces two different file paths for two calls with the same workingDir/outDir', () => {
    const { workingDir, outDir } = setupFixture();
    const opts = baseOpts({ workingDir, outDir });

    const first = writePaneMcpConfig(opts);
    const second = writePaneMcpConfig(opts);

    expect(first).not.toBe(second);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
  });

  it('creates outDir recursively when it does not already exist', () => {
    const { workingDir, outDir } = setupFixture();
    expect(existsSync(outDir)).toBe(false);

    const outPath = writePaneMcpConfig(baseOpts({ workingDir, outDir: join(outDir, 'nested', 'deeper') }));

    expect(existsSync(outPath)).toBe(true);
  });
});

// ── cleanupPaneMcpConfig ─────────────────────────────────────────────────────

describe('cleanupPaneMcpConfig', () => {
  it('does not throw for a nonexistent path', () => {
    expect(() =>
      cleanupPaneMcpConfig('/tmp/agentbus-pool-mcp-definitely-does-not-exist-12345.json'),
    ).not.toThrow();
  });

  it('deletes a file that was actually written by writePaneMcpConfig', () => {
    const { workingDir, outDir } = setupFixture();
    const outPath = writePaneMcpConfig(baseOpts({ workingDir, outDir }));
    expect(existsSync(outPath)).toBe(true);

    cleanupPaneMcpConfig(outPath);

    expect(existsSync(outPath)).toBe(false);
  });
});

// ── resolveAdapterCommand ────────────────────────────────────────────────────

describe('resolveAdapterCommand', () => {
  const srcModuleUrl = pathToFileURL(join(process.cwd(), 'src/pool/mcp-config.ts')).href;
  const distModuleUrl = pathToFileURL(join(process.cwd(), 'dist/pool/mcp-config.js')).href;

  it('from source: runs cc.ts in the current node binary with an absolute tsx loader URL', () => {
    const cmd = resolveAdapterCommand(srcModuleUrl);
    expect(cmd.command).toBe(process.execPath);
    expect(cmd.args).toHaveLength(3);
    expect(cmd.args[0]).toBe('--import');
    // An absolute file:// URL to this repo's own tsx, so it loads from any pane cwd.
    expect(cmd.args[1]).toMatch(/^file:\/\/\/.*\/node_modules\/tsx\/dist\/loader\.mjs$/);
    expect(existsSync(new URL(cmd.args[1]!))).toBe(true);
    // A real file on disk, resolved from the module, not the cwd.
    expect(cmd.args[2]).toBe(join(process.cwd(), 'src/adapters/cc.ts'));
    expect(existsSync(cmd.args[2]!)).toBe(true);
  });

  it('from a build: runs the co-built dist cc.js in plain node, no loader', () => {
    const cmd = resolveAdapterCommand(distModuleUrl);
    expect(cmd).toEqual({ command: process.execPath, args: [join(process.cwd(), 'dist/adapters/cc.js')] });
  });

  it('falls back to `node` on PATH when the running node binary no longer exists', () => {
    const cmd = resolveAdapterCommand(srcModuleUrl, '/nonexistent/Cellar/node/0.0.0/bin/node');
    expect(cmd.command).toBe('node');
    expect(cmd.args.at(-1)).toMatch(/src\/adapters\/cc\.ts$/);
  });

  it('never uses npx', () => {
    expect(resolveAdapterCommand(srcModuleUrl).command).not.toBe('npx');
    expect(resolveAdapterCommand(distModuleUrl).command).not.toBe('npx');
  });
});
