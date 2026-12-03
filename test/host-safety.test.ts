// Shared-layer safety: closed isolation lists, helper compile cleanup, path helpers, and LAN bind warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { EngineEvents } from '../src/server/types.js';
import { loadConfig, admitsRequest, isLoopbackBind, isLoopbackAddress, lanBindWarning, presentedToken, queueFileFor, requestToken, tokenCookie, tokenMatches } from '../src/server/config.js';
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

test('a token set: another machine is admitted by its header or by the cookie of its sign-in; this machine is asked for nothing', () => {
  const config = { authToken: 'secret-token' }, elsewhere = '192.168.1.5';
  assert.equal(admitsRequest(config, '127.0.0.1', {}), true, 'a browser on this machine needs no token');
  assert.equal(admitsRequest(config, '::ffff:127.0.0.1', {}), true);
  assert.equal(admitsRequest({}, elsewhere, {}), true, 'no token set: nothing is asked');
  assert.equal(admitsRequest(config, elsewhere, {}), false);
  assert.equal(admitsRequest(config, elsewhere, { authorization: 'Bearer secret-token' }), true);
  assert.equal(admitsRequest(config, elsewhere, { authorization: 'Bearer other-token' }), false);
  assert.equal(admitsRequest(config, elsewhere, { 'x-frontdesk-token': 'secret-token' }), true);
  assert.equal(admitsRequest(config, elsewhere, { cookie: 'theme=dark; frontdesk_token=secret-token; other=1' }), true, 'the session cookie of the sign-in');
  assert.equal(admitsRequest(config, elsewhere, { cookie: 'frontdesk_token_secure=secret-token' }), true, 'the https sign-in has a cookie of its own');
  assert.equal(admitsRequest(config, elsewhere, { cookie: 'frontdesk_token=stale; frontdesk_token_secure=secret-token' }), true, 'any one of the cookies naming the token');
  assert.equal(admitsRequest(config, elsewhere, { cookie: 'frontdesk_token=other-token' }), false);
  assert.equal(admitsRequest(config, undefined, { cookie: 'frontdesk_token=other-token' }), false, 'a peer that is not known to be this machine is asked');
  assert.equal(admitsRequest(config, undefined, { cookie: 'frontdesk_token=secret-token' }), true);
  assert.equal(requestToken({ authorization: 'Bearer given', cookie: 'frontdesk_token=kept' }), 'given', 'a header is read before a cookie');
  assert.equal(requestToken({ cookie: 'a=1; frontdesk_token=given%3Bhere; b=2' }), 'given;here', 'a cookie is decoded');
  assert.equal(requestToken({ cookie: 'frontdesk_token=%E0%A4%A' }), '', 'a cookie that is not decoded is no token');
  assert.equal(requestToken({ 'x-frontdesk-token': ['one', 'two'] }), 'one,two');
  const plain = tokenCookie(false), secure = tokenCookie(true);
  assert.equal(plain.name, 'frontdesk_token');
  assert.equal(secure.name, 'frontdesk_token_secure', 'a plain-http page can neither read nor replace a secure cookie, so the schemes do not share one');
  assert.deepEqual(plain.options, { httpOnly: true, sameSite: 'strict', secure: false, path: '/' });
  assert.equal(secure.options.secure, true);
  assert.equal(secure.options.httpOnly, true);
  assert.equal(secure.options.sameSite, 'strict');
});

test('the sign-in holds a presented token as a session cookie the page cannot read, and the sign-out clears it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-session-')), settingsFile = path.join(directory, 'settings.json');
  const started = async (authToken?: string) => {
    const context = await createApp({ host: new PluginHost(), config: { ...loadConfig(), uploadsDir: directory, settingsFile, authToken } });
    const server = context.app.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(async () => { server.close(); await context.dispose(); });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const base = await started('test-token');
  const refused = await fetch(`${base}/api/session`, { method: 'POST', headers: { Authorization: 'Bearer other-token' } });
  assert.equal(refused.status, 401);
  assert.equal(refused.headers.get('set-cookie'), null, 'a wrong token is held for no one');
  assert.equal((await fetch(`${base}/api/session`, { method: 'POST' })).status, 401, 'the sign-in itself names the token');
  const signed = await fetch(`${base}/api/session`, { method: 'POST', headers: { Authorization: 'Bearer test-token' } });
  assert.equal(signed.status, 204);
  const cookie = signed.headers.get('set-cookie') || '';
  assert.match(cookie, /^frontdesk_token=test-token;/);
  assert.match(cookie, /;\s*Path=\/;/);
  assert.match(cookie, /;\s*HttpOnly;/);
  assert.match(cookie, /;\s*SameSite=Strict/);
  assert.doesNotMatch(cookie, /;\s*Secure/, 'plain http: the https sign-in uses the other cookie');
  const held = cookie.split(';')[0] || '';
  assert.equal(admitsRequest({ authToken: 'test-token' }, '192.168.1.5', { cookie: held }), true, 'what the sign-in held admits another machine');
  const left = await fetch(`${base}/api/session`, { method: 'DELETE', headers: { Cookie: held } });
  assert.equal(left.status, 204);
  assert.match(left.headers.get('set-cookie') || '', /^frontdesk_token=;.*Expires=/);
  const open = await started(undefined);
  const nothing = await fetch(`${open}/api/session`, { method: 'POST' });
  assert.equal(nothing.status, 204);
  assert.equal(nothing.headers.get('set-cookie'), null, 'with no token configured there is nothing to hold');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
});

test('an attachment goes by the token too: what a page on another machine shows is not left open on the network', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '../src/server/server.ts'), 'utf8');
  const route = source.slice(source.indexOf("app.get('/uploads/:filename'"), source.indexOf('res.download(name, name'));
  assert.ok(route.length > 0, 'the /uploads route is found');
  assert.match(route, /if \(!admitted\(req, res\)\) return;/, 'it is admitted like the API');
});

test('the send queue sits beside the settings file an instance is given, unless a file is named', async t => {
  const previous = process.env.BRIDGE_QUEUE_FILE;
  t.after(() => { if (previous === undefined) delete process.env.BRIDGE_QUEUE_FILE; else process.env.BRIDGE_QUEUE_FILE = previous; });
  delete process.env.BRIDGE_QUEUE_FILE;
  assert.equal(queueFileFor('/state/settings.json'), '/state/settings-queue.json');
  assert.equal(queueFileFor(undefined), '');
  assert.equal(loadConfig().queueFile, undefined, 'unset until the instance has its settings file');
  process.env.BRIDGE_QUEUE_FILE = '/elsewhere/queue.json';
  assert.equal(loadConfig().queueFile, '/elsewhere/queue.json', 'a named file is kept');
  delete process.env.BRIDGE_QUEUE_FILE;

  // An instance given its own settings file (a preview, a test) keeps its queue there too.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-queue-place-')), settingsFile = path.join(directory, 'settings.json');
  const context = await createApp({ host: new PluginHost(), config: { ...loadConfig(), settingsFile, queueFile: undefined } });
  t.after(async () => { await context.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  context.runs.enqueue('first', 's', { prompt: 'held', attachments: [] });
  assert.equal(fs.existsSync(path.join(directory, 'settings-queue.json')), true, 'written beside the settings file');
});
