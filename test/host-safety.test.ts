// Shared-layer safety: closed isolation lists, helper compile cleanup, path helpers, and LAN bind warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineEvents } from '../src/server/types.js';
import { loadConfig, isLoopbackBind, isLoopbackAddress, lanBindWarning, presentedToken, tokenMatches } from '../src/server/config.js';
import { PluginHost } from '../src/server/core/plugin-host.js';
import { SettingsStore } from '../src/server/core/settings-store.js';
import { firstExisting, firstExistingPath } from '../src/server/services/app-assets.js';
import { createApp } from '../src/server/server.js';
import type { Engine, History, PluginAbout, PluginSetup, UnifiedSession } from '../src/shared/contract.js';

function engineOf(id: string): Engine {
  return { id, label: id.toUpperCase(), capabilities: {},
    status: async () => ({ connected: true }), models: async () => [], list: async (): Promise<UnifiedSession[]> => [],
    read: async (): Promise<History> => ({ session: null, turns: [] }), create: async () => ({ id: 'new' }),
    send() { return new EngineEvents(); },
  };
}
function pluginOf(id: string, { installed, log = [] }: { installed?: boolean; log?: string[] } = {}): [PluginAbout, PluginSetup] {
  const about: PluginAbout = { id, label: id.toUpperCase(), priority: id === 'first' ? 1 : 2, ...(installed === undefined ? {} : { detect: () => (installed ? { installed, where: `/Applications/${id}.app` } : { installed }) }) };
  return [about, ({ registerEngine }) => { log.push(`setup ${id}`); registerEngine(engineOf(id)); return () => { log.push(`dispose ${id}`); }; }];
}

test('a closed start enables only agents explicitly set to true', async () => {
  const host = new PluginHost(), log: string[] = [], info: unknown[] = [];
  host.add(...pluginOf('first', { installed: true, log }));
  host.add(...pluginOf('second', { installed: true, log }));
  host.add(...pluginOf('third', { installed: false, log }));
  const original = console.info; console.info = (...args: unknown[]) => { info.push(args); };
  try { await host.start(id => ({ first: true } as Record<string, boolean>)[id], { closed: true }); }
  finally { console.info = original; }
  assert.deepEqual([...host.engines.keys()], ['first']);
  assert.deepEqual(log, ['setup first']);
  assert.deepEqual(info, [], 'a closed start does not auto-enable or log auto-enable');
  await host.dispose();
});

test('an ordinary start auto-enables unset installed engines and logs each one', async () => {
  const host = new PluginHost(), info: string[] = [];
  host.add(...pluginOf('first', { installed: true }));
  host.add(...pluginOf('second', { installed: true }));
  host.add(...pluginOf('third', { installed: false }));
  const original = console.info; console.info = (message: unknown) => { info.push(String(message)); };
  try { await host.start(id => ({ first: true } as Record<string, boolean>)[id]); }
  finally { console.info = original; }
  assert.deepEqual([...host.engines.keys()].sort(), ['first', 'second']);
  assert.ok(info.some(line => /Plugin second was auto-enabled because the settings file has no choice for it/.test(line)));
  assert.equal(info.some(line => /Plugin first /.test(line)), false, 'an explicit choice is not logged as auto-enabled');
  assert.equal(info.some(line => /Plugin third /.test(line)), false, 'an engine that is not installed is not auto-enabled');
  await host.dispose();
});

test('createApp honors closedAgents in the settings file and keeps the field', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-closed-')), settingsFile = path.join(directory, 'settings.json');
  fs.writeFileSync(settingsFile, `${JSON.stringify({ closedAgents: true, agents: { second: true } }, null, 2)}\n`);
  const host = new PluginHost();
  host.add(...pluginOf('first', { installed: true }));
  host.add(...pluginOf('second', { installed: true }));
  const context = await createApp({ host, config: { ...loadConfig(), uploadsDir: directory, settingsFile } });
  t.after(async () => { await context.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  assert.deepEqual([...host.engines.keys()], ['second']);
  new SettingsStore(settingsFile).setAgent('second', true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).closedAgents, true);
});

test('createApp honors config.closedAgents even when the file has no closedAgents field', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-closed-env-')), settingsFile = path.join(directory, 'settings.json');
  fs.writeFileSync(settingsFile, `${JSON.stringify({ agents: { second: true } }, null, 2)}\n`);
  const host = new PluginHost();
  host.add(...pluginOf('first', { installed: true }));
  host.add(...pluginOf('second', { installed: true }));
  const context = await createApp({ host, config: { ...loadConfig(), uploadsDir: directory, settingsFile, closedAgents: true } });
  t.after(async () => { await context.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  assert.deepEqual([...host.engines.keys()], ['second']);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).closedAgents, undefined, 'env/config closed mode is not written into the file');
});

test('SettingsStore reads closedAgents from the file', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-closed-store-')), file = path.join(directory, 'settings.json');
  try {
    assert.equal(new SettingsStore(file).closedAgents(), false, 'no file: not a closed list');
    fs.writeFileSync(file, JSON.stringify({ closedAgents: true, agents: { claude: true } }));
    assert.equal(new SettingsStore(file).closedAgents(), true);
    assert.equal(new SettingsStore(file).agent('claude'), true);
    fs.writeFileSync(file, JSON.stringify({ closedAgents: 'yes', agents: { claude: true } }));
    assert.equal(new SettingsStore(file).closedAgents(), false, 'only a boolean true counts');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('firstExisting returns a presence object; firstExistingPath returns the path', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-existing-')), file = path.join(directory, 'App.app');
  try {
    fs.writeFileSync(file, '');
    assert.deepEqual(firstExisting([undefined, file, directory]), { installed: true, where: file });
    assert.equal(firstExistingPath([undefined, file]), file);
    assert.equal(firstExistingPath(['/no/such/path'], 'fallback'), 'fallback');
    assert.deepEqual(firstExisting(['/no/such/path']), { installed: false });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a non-loopback HOST warns when there is no token, and explains the token when there is one', () => {
  assert.equal(lanBindWarning({ host: '127.0.0.1', port: 4100 }), null);
  assert.equal(lanBindWarning({ host: 'localhost', port: 4100 }), null);
  assert.equal(lanBindWarning({ host: '::1', port: 4100 }), null);
  assert.equal(isLoopbackBind('0.0.0.0'), false);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.5'), false);
  const warning = lanBindWarning({ host: '0.0.0.0', port: 4100 });
  assert.match(warning || '', /WARNING: Agent Frontdesk is listening on 0.0.0.0:4100/);
  assert.match(warning || '', /unauthenticated on the local network/);
  assert.match(warning || '', /BRIDGE_TOKEN/);
  const noted = lanBindWarning({ host: '0.0.0.0', port: 4100, authToken: 'test-token' });
  assert.match(noted || '', /listening on 0.0.0.0:4100/);
  assert.match(noted || '', /BRIDGE_TOKEN/);
  assert.doesNotMatch(noted || '', /WARNING:/);
  assert.equal(presentedToken('Bearer test-token', undefined), 'test-token');
  assert.equal(presentedToken(undefined, 'test-token'), 'test-token');
  assert.equal(tokenMatches('test-token', 'test-token'), true);
  assert.equal(tokenMatches('test-token', 'other-token'), false);
  assert.equal(tokenMatches('test-token', ''), false);
});

test('loadConfig reads BRIDGE_CLOSED_AGENTS and BRIDGE_TOKEN', () => {
  const previous = { closed: process.env.BRIDGE_CLOSED_AGENTS, token: process.env.BRIDGE_TOKEN };
  try {
    process.env.BRIDGE_CLOSED_AGENTS = 'yes';
    process.env.BRIDGE_TOKEN = 'test-token';
    const config = loadConfig();
    assert.equal(config.closedAgents, true);
    assert.equal(config.authToken, 'test-token');
    process.env.BRIDGE_CLOSED_AGENTS = '0';
    delete process.env.BRIDGE_TOKEN;
    const off = loadConfig();
    assert.equal(off.closedAgents, false);
    assert.equal(off.authToken, undefined);
  } finally {
    if (previous.closed === undefined) delete process.env.BRIDGE_CLOSED_AGENTS; else process.env.BRIDGE_CLOSED_AGENTS = previous.closed;
    if (previous.token === undefined) delete process.env.BRIDGE_TOKEN; else process.env.BRIDGE_TOKEN = previous.token;
  }
});

test('a failed helper compile cleans scratch files and surfaces stderr in check()', async t => {
  const { DesktopAutomation, helperScratch } = await import('../src/server/core/desktop-automation.js');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-helper-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  let wroteSwift = false;
  const desktop = new DesktopAutomation({
    engine: 'claude', platform: 'darwin', cacheDir: temp, warmEveryMs: 0,
    compile: async (_command, args) => {
      const tmp = args[args.indexOf('-o') + 1] || '';
      const base = tmp.replace(/\.tmp$/, '');
      wroteSwift = helperScratch(base, 'darwin').some(file => file.endsWith('.swift') && fs.existsSync(file));
      fs.writeFileSync(tmp, 'partial');
      throw Object.assign(new Error('swiftc failed'), { stderr: 'error: no such module AxDriver' });
    },
    runner: async () => ({ ok: true }),
  });
  assert.equal(await desktop.helper(), null);
  assert.equal(wroteSwift, true, 'the concatenated source was written before compile');
  assert.deepEqual(fs.readdirSync(temp), [], 'scratch files were removed after the failure');
  const checked = await desktop.check();
  assert.equal(checked.available, false);
  assert.match(checked.reason || '', /Xcode 命令行工具/);
  assert.match(checked.reason || '', /no such module AxDriver/);
});
