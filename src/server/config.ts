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
    return `Agent Frontdesk is listening on ${config.host}:${config.port}. Requests from other machines must send BRIDGE_TOKEN (Authorization: Bearer … or X-Frontdesk-Token). A browser asks for it, or open the page with #token=… in its address.`;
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
// The page's sign-in holds the token as a session cookie, so that what cannot carry a header (an
// event stream, a picture, a download) is admitted with it. One cookie per scheme: a browser lets
// a plain-http page neither read nor replace the cookie an https page set as secure.
const TOKEN_COOKIES = { http: 'frontdesk_token', https: 'frontdesk_token_secure' } as const;
type TokenHeaders = { authorization?: string; 'x-frontdesk-token'?: string | string[]; cookie?: string };
/** Every token the request's cookies name (both schemes' cookies, in the order they are sent). */
function cookieTokens(cookie: string | undefined): string[] {
  const out: string[] = [];
  for (const part of String(cookie || '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== TOKEN_COOKIES.http && name !== TOKEN_COOKIES.https) continue;
    try { out.push(decodeURIComponent(rest.join('='))); } catch { /* not a token as it was written */ }
  }
  return out;
}
/** The token a request names: in a header (a script's, or the page's own request), else in its session cookie. */
function requestToken(headers: TokenHeaders): string {
  const header = Array.isArray(headers['x-frontdesk-token']) ? headers['x-frontdesk-token'].join(',') : headers['x-frontdesk-token'];
  return presentedToken(headers.authorization, header) || cookieTokens(headers.cookie)[0] || '';
}
/** The send queue of an instance that names no file: beside its settings file, named after it. */
function queueFileFor(settingsFile: string | undefined): string {
  return settingsFile ? path.join(path.dirname(settingsFile), `${path.basename(settingsFile, '.json')}-queue.json`) : '';
}
/**
 * Whether a request may use the API when a token is set (BRIDGE_TOKEN). One from this machine (the
 * default bind) needs nothing; one from another machine names the token.
 */
function admitsRequest(config: { authToken?: string }, remoteAddress: string | undefined, headers: TokenHeaders): boolean {
  if (!config.authToken || isLoopbackAddress(remoteAddress)) return true;
  return tokenMatches(config.authToken, requestToken(headers)) || cookieTokens(headers.cookie).some(token => tokenMatches(config.authToken!, token));
}
/** The cookie a sign-in sets on this request's scheme (and the one a sign-out clears). */
function tokenCookie(secure: boolean): { name: string; options: { httpOnly: true; sameSite: 'strict'; secure: boolean; path: '/' } } {
  return { name: secure ? TOKEN_COOKIES.https : TOKEN_COOKIES.http, options: { httpOnly: true, sameSite: 'strict', secure, path: '/' } };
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
    // Workbench send queue (not the desktop's). BRIDGE_QUEUE_FILE names a file; unset, it is the
    // one beside the settings file the instance is given (queueFileFor, in createApp), so an
    // instance with its own settings file keeps its own queue.
    queueFile: env.BRIDGE_QUEUE_FILE || undefined,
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
export { loadConfig, winSpawnArgs, isLoopbackBind, isLoopbackAddress, lanBindWarning, presentedToken, tokenMatches, requestToken, admitsRequest, tokenCookie, queueFileFor };
