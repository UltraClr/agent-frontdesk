import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { ROOT, HERE } from './paths.js';
import type { BridgeConfig, Model } from '../shared/contract.js';
import { bag, list, get, str, parseJson } from '../shared/guards.js';
import { agentapiCommand, appAsar, bundledCodexCli, claudeCliName, claudeDesktopHome, findExecutable, installedClaudeCli } from './services/desktop-places.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** True when the server is bound only to this machine (the default). `0.0.0.0` / `::` are not. */
function isLoopbackBind(host: string): boolean {
  return LOOPBACK_HOSTS.has(String(host || '').trim().toLowerCase());
}
/** True when the TCP peer is this machine, including IPv4-mapped IPv6 loopback. */
function isLoopbackAddress(address: string | undefined): boolean {
  return LOOPBACK_ADDRS.has(String(address || ''));
}
/** A startup line when HOST is not loopback: a warning if there is no token, otherwise how to send it. */
function lanBindWarning(config: { host: string; port: number; authToken?: string }): string | null {
  if (isLoopbackBind(config.host)) return null;
  if (config.authToken) {
    return `Agent Frontdesk is listening on ${config.host}:${config.port}. Requests from other machines must send BRIDGE_TOKEN (Authorization: Bearer … or X-Frontdesk-Token).`;
  }
  return `WARNING: Agent Frontdesk is listening on ${config.host}:${config.port} with no login. Send, stop, and file-preview APIs are unauthenticated on the local network. Set BRIDGE_TOKEN to require a token, or bind HOST to 127.0.0.1.`;
}
function flag(value: string | undefined): boolean {
  return /^(1|true|yes)$/i.test(String(value || '').trim());
}
function presentedToken(authorization?: string, header?: string): string {
  const match = /^Bearer\s+(.+)$/i.exec(String(authorization || ''));
  return (match?.[1] || header || '').trim();
}
function tokenMatches(expected: string, given: string): boolean {
  if (!expected || !given) return false;
  const a = Buffer.from(expected), b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function executable(env: string, candidates: Array<string | null | undefined>): string | null {
  if (process.env[env]) return process.env[env];
  return findExecutable(candidates);
}
function findClaude(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const found: string[] = [], name = claudeCliName();
  function walk(dir: string, depth: number) {
    if (depth > 5) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) walk(file, depth + 1);
      else if (item.name === name) found.push(file);
    }
  }
  walk(root, 0);
  return found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}
// The optional model catalog file: { <engine>: [{ id, name, … }] }; entries without an id are skipped.
function catalogsOf(value: unknown): Record<string, Model[]> {
  const out: Record<string, Model[]> = {};
  for (const [engine, models] of Object.entries(bag(value) || {})) {
    out[engine] = list(models).flatMap(item => { const id = str(get(item, 'id')); return id ? [{ ...bag(item), id, name: str(get(item, 'name')) || id }] : []; });
  }
  return out;
}
function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const home = os.homedir();
  const claudeDesktop = env.CLAUDE_DESKTOP_HOME || claudeDesktopHome({ env, home });
  const agentapi = env.AGENTAPI_BIN ? null : agentapiCommand(env.ANTIGRAVITY_HOME || path.join(home, '.gemini/antigravity'), { env, home });
  const agyHome = env.ANTIGRAVITY_HOME || path.join(home, '.gemini/antigravity');
  let catalogs: Record<string, Model[]> = {};
  if (env.BRIDGE_MODEL_CATALOG) catalogs = catalogsOf(parseJson(fs.readFileSync(env.BRIDGE_MODEL_CATALOG, 'utf8')));
  const settingsFile = env.BRIDGE_SETTINGS_FILE || path.join(ROOT, '.frontdesk.json');
  return {
    host: env.HOST || '127.0.0.1', port: Number(env.PORT || 4100),
    // HTTPS (for the microphone on other devices) is on by default when the console
    // listens beyond loopback; HTTPS_PORT=0 turns it off.
    httpsPort: env.HTTPS_PORT != null ? Number(env.HTTPS_PORT) : ['127.0.0.1', 'localhost', '::1'].includes(env.HOST || '127.0.0.1') ? 0 : Number(env.PORT || 4100) + 1,
    certDir: env.BRIDGE_CERT_DIR || path.join(ROOT, '.certs'),
    uploadsDir: env.BRIDGE_UPLOADS_DIR || path.join(ROOT, 'uploads'),
    // The whole record of a long chat referred to from another, for an agent that reads files. Real chats: not committed.
    exportsDir: env.BRIDGE_EXPORTS_DIR || path.join(ROOT, 'exports'),
    pluginDir: env.BRIDGE_PLUGIN_DIR || path.join(HERE, 'plugins'),
    defaultCwd: env.BRIDGE_DEFAULT_CWD || home,
    codexBin: executable('CODEX_BIN', [bundledCodexCli(), 'codex']),
    claudeBin: executable('CLAUDE_BIN', ['claude', installedClaudeCli(), ...findClaude(path.join(claudeDesktop, 'claude-code'))]),
    codexHome: env.CODEX_HOME || path.join(home, '.codex'),
    claudeHome: env.CLAUDE_HOME || path.join(home, '.claude'),
    chatgptAppAsar: env.CHATGPT_APP_ASAR || appAsar('codex'),
    claudeDesktopHome: claudeDesktop,
    claudeAppAsar: env.CLAUDE_APP_ASAR || appAsar('claude'),
    // Speech-to-text used by every engine's mic button; falls back to the engine's own.
    dictationEngine: env.BRIDGE_DICTATION_ENGINE || 'claude',
    // What the person chose in the console (which agents are on). Local to this checkout, not committed.
    settingsFile,
    // Workbench send queue (not the desktop's). Local, not committed.
    queueFile: env.BRIDGE_QUEUE_FILE || path.join(path.dirname(settingsFile), path.basename(settingsFile, '.json') + '-queue.json'),
    // Isolation/preview: only agents explicitly set to true in the settings file are started.
    // The ordinary workbench leaves this unset, so installed engines with no entry still auto-enable.
    closedAgents: flag(env.BRIDGE_CLOSED_AGENTS),
    // Required of non-loopback API clients when set. Empty is unset.
    authToken: str(env.BRIDGE_TOKEN) || undefined,
    workbuddyHome: env.WORKBUDDY_HOME,
    grokHome: env.GROK_HOME,
    grokApp: env.GROK_APP,
    dshHome: env.DSH_HOME || path.join(home, '.dsh'),
    dshBridgeFile: env.DSH_FRONTDESK_BRIDGE_FILE,
    dshAppIcon: env.DSH_APP_ICON,
    dshAppAsar: env.DSH_APP_ASAR,
    coordinatorProfile: env.BRIDGE_COORDINATOR_PROFILE,
    agyHome, agentapiBin: env.AGENTAPI_BIN || agentapi?.[0] || null, agentapiArgs: env.AGENTAPI_BIN ? [] : agentapi?.[1] || [],
    catalogs,
  };
}
/** Invokes a Windows `.cmd`/`.bat` shim through `cmd.exe /d /s /c` with explicit quoting so Node 24 never warns on `shell: true`. */
function winSpawnArgs<T extends object = Record<string, unknown>>(
  file: string,
  args: readonly string[] = [],
  options: T = {} as T,
): [string, string[], T & { windowsVerbatimArguments?: boolean; windowsHide?: boolean }] {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const q = (s: string) => `"${String(s).replace(/\r?\n/g, ' ').replace(/"/g, '""').replace(/%/g, '%%')}"`;
    const line = [q(file), ...args.map(q)].join(' ');
    return [
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `"${line}"`],
      { ...options, windowsVerbatimArguments: true, windowsHide: true },
    ];
  }
  return [file, [...args], options];
}
export { loadConfig, winSpawnArgs, isLoopbackBind, isLoopbackAddress, lanBindWarning, presentedToken, tokenMatches };
