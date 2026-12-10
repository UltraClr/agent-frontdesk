// Antigravity owns its history (conversation_summaries.db + brain/<id>/transcript.jsonl).
// The console reads both read-only and writes only through Antigravity's own channels: agentapi
// starts a conversation, the language server's SendUserCascadeMessage (what the desktop's composer
// calls) sends the person's messages into it, and the same server stops a turn, lists the models
// and tells how a turn ended. Its request fields are read from the protobuf descriptors inside the
// language_server binary (not a public interface): confirm them again after an Antigravity upgrade.
// Taking the person to a conversation (and a file in it) is the one thing those channels cannot do:
// that is done in the app's window through Accessibility, with the shared driver
// (src/server/native/antigravity-desktop.swift, profiles/antigravity.json).
// Its records and answers are its own formats: they enter as unknown and are read through the
// guards, so a record nobody understands is skipped.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import EventEmitter from 'node:events';
import { UnifiedSession, UnifiedTurn, UnifiedStep, EngineEvents, assignPhases } from './types.js';
import { questionCard } from './core/presentation.js';
import { withAttachments } from './core/attachments.js';
import { loadConfig, winSpawnArgs } from './config.js';
import { linesOf, tailJsonl } from './services/jsonl-tail.js';
import { readSqlite } from './services/sqlite-reader.js';
import { DesktopAutomation, type HelperResult } from './core/desktop-automation.js';
import { promptStarts } from '../shared/turn-match.js';
import { bag, errorField, get, isBag, list, messageOf, parseJson, str, text as asText, type Bag } from '../shared/guards.js';
import type {
  Approval, BridgeConfig, CreateInput, CreateResult, DictationHandlers, DictationReady, DictationStream, EngineEmitter, EngineStatus,
  FileTarget, History, MediaFile, Model, RecentMessage, SendInput, TimeValue, Usage, UsageWindow, UnifiedStep as Step,
} from '../shared/contract.js';

// Values documented by `agentapi new-conversation --model=<flash_lite|flash|pro|model_id>`.
// Stand-ins shown while the language server cannot be asked what it offers. They are marked so a
// choice made against the real catalog is never replaced by one of them (Groups#checkModel).
const MODEL_ALIASES: Model[] = [
  { id: 'pro', name: 'Gemini Pro', provisional: true },
  { id: 'flash', name: 'Gemini Flash', provisional: true },
  { id: 'flash_lite', name: 'Gemini Flash Lite', provisional: true },
];
const NO_AGENTAPI = '未发现 agentapi，请确认已安装 Antigravity 或设置 AGENTAPI_BIN';
const NO_LS = '未找到正在运行的 Antigravity。请打开 Antigravity 桌面端后重试。';
const isPlannerModel = (value: string): boolean => /^MODEL_[A-Z0-9_]+$/.test(value);

/** A transcript record, or one rewritten from the language server's steps: Antigravity's own fields. */
export type AgRecord = { readonly [field: string]: unknown };
/** The configuration the bridge needs: where Antigravity keeps its data, at least. */
export type AntigravityConfig = Partial<BridgeConfig> & Pick<BridgeConfig, 'agyHome'>;
interface LsEnv { ANTIGRAVITY_LS_ADDRESS: string; ANTIGRAVITY_CSRF_TOKEN: string }
interface ParsedHistory { key?: string; turns: UnifiedTurn[]; model: string; modelId: unknown }
interface AgAsk { conversationId: string; index: number; kind: string; body: unknown; command: string; trajectoryId: string }
type Outcome = { status: string; error?: { message: string } };

// Antigravity records tool arguments as JSON-encoded strings ("\"ls -la\"").
function decodeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {};
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && /^["[{]/.test(value)) { try { decoded[key] = parseJson(value); continue; } catch {} }
    decoded[key] = value;
  }
  return decoded;
}
function toolOutput(content: unknown): string {
  return String(content || '').replace(/^Created At: .*\n(Completed At: .*\n)?/, '').trim();
}
// A file the agent wrote, listed with the turn as Antigravity lists it (its own scratch files aside).
// The live run (watchTurn) and the record (parseRecords) use this one rule.
function editedFile(step: Pick<Step, 'type' | 'paths'>): string {
  const target = step.paths?.[0];
  return step.type === 'file_change' && target && !/[\\/]\.system_generated[\\/]/.test(target) ? target : '';
}
function uriPath(raw: unknown): string {
  const value = String(raw || '');
  if (/^file:\/\//i.test(value)) { try { return fileURLToPath(value); } catch {} }
  return value;
}
function normPath(raw: unknown): string {
  const value = uriPath(raw);
  if (!value) return '';
  const resolved = path.resolve(value).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function repoKeyOf(cwd: string): string {
  const norm = cwd.replace(/\\/g, '/').replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`);
  const s = /^[a-z]:\/+$/i.test(norm) ? `${norm.slice(0, 2)}/` : /^\/+$/.test(norm) ? '/' : norm.replace(/\/+$/, '');
  return s ? `repo:${s}` : '';
}
function stepOf(tool: unknown, id: string): UnifiedStep {
  const input = decodeArgs(get(tool, 'args'));
  const name = asText(get(tool, 'name'));
  const file = input['Path'] || input['TargetFile'] || input['AbsolutePath'];
  const type = name === 'run_command' ? 'command' : /^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/.test(name) ? 'file_change' : 'tool_call';
  return new UnifiedStep({
    id, type, name, input,
    title: typeof input['toolSummary'] === 'string' ? input['toolSummary'] : '',
    detail: type === 'command' ? asText(input['CommandLine'] || '') : '',
    paths: file ? [String(file)] : null,
    status: 'running',
  });
}
// A time from the database as ISO text; one it cannot read is now. (null is the epoch, as `new Date(null)` is.)
const dateOf = (value: unknown): Date => new Date(value instanceof Date || typeof value === 'string' || typeof value === 'number' ? value : value === null ? 0 : NaN);
const toIso = (value: unknown): string => { const date = dateOf(value); return Number.isFinite(+date) ? date.toISOString() : new Date().toISOString(); };
// A time as the record gives it (ISO text or a number), else nothing.
const timeOf = (value: unknown): TimeValue | undefined => typeof value === 'string' || typeof value === 'number' ? value : undefined;
function workspaceOf(uris: unknown): string {
  try {
    const first = list(parseJson(String(uris || '[]')))[0];
    if (typeof first !== 'string') return '';
    if (!first.startsWith('file://')) return first || '';
    // A file URL without a drive letter is refused by fileURLToPath on Windows (POSIX-style
    // records kept from elsewhere); its decoded path is still better than nothing.
    try { return fileURLToPath(first); } catch { return decodeURIComponent(new URL(first).pathname); }
  } catch { return ''; }
}

// The language server's own record of a conversation (GetCascadeTrajectorySteps), rewritten as the
// transcript's records so one parser reads both. Older conversations have no transcript file at all.
const TRACE = !!process.env.AGY_TRACE;
const stepKind = (step: unknown): string => String(get(step, 'type') || '').replace('CORTEX_STEP_TYPE_', '');
const stepStatus = (step: unknown): string => String(get(step, 'status') || '').replace('CORTEX_STEP_STATUS_', '');
const SETTLED = new Set(['DONE', 'ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'CLEARED']);
// How often a running turn's steps are read from the language server.
const REPLY_POLL_MS = 500;
const NATIVE_LIMIT_LOOKBACK = 96;
// Only an error the desktop shows the person counts; the rest are notes to the model, which retries.
const shownError = (step: unknown): unknown => stepKind(step) === 'ERROR_MESSAGE' && get(step, 'errorMessage', 'shouldShowUser') ? get(step, 'errorMessage', 'error') || {} : null;
const quotaError = (error: unknown): boolean => Number(get(error, 'errorCode')) === 429 && get(error, 'isBenign') !== true;
function errorText(error: unknown): string {
  const shown = str(get(error, 'userErrorMessage'))?.trim();
  if (shown && quotaError(error)) return shown;
  return [shown, get(error, 'shortError')].filter(Boolean).join(' ').trim() || 'Agent execution terminated due to error.';
}
function outcomeOfSteps(steps: unknown[], requireSettled: boolean): Outcome | null {
  // A settled tool or a system notice on its own is not an end-of-turn result.
  const last = steps.filter(step => stepKind(step) !== 'EPHEMERAL_MESSAGE').at(-1);
  if (!last || (requireSettled && !SETTLED.has(stepStatus(last)))) return null;
  const error = shownError(last);
  if (error) return { status: 'failed', error: { message: errorText(error) } };
  if (['CANCELED', 'INTERRUPTED'].includes(stepStatus(last))) return { status: 'interrupted' };
  return ['PLANNER_RESPONSE', 'NOTIFY_USER'].includes(stepKind(last)) ? { status: 'completed' } : null;
}
function recordFailure(turn: UnifiedTurn, record: AgRecord): void {
  const detail = String(record.content || record.error || '').replace(/^Error:\s*/, '').slice(0, 4000);
  if (record.error_code === 429) turn.error = detail;
  else {
    const id = `error-${record.step_index}`;
    turn.steps.push(new UnifiedStep({ id, type: 'notice', title: 'Agent execution terminated due to error', detail, status: 'failed' }));
    turn.timeline.push({ kind: 'activity', id });
  }
  Object.assign(turn, { status: 'failed', statusEvidence: 'error_message', completedAt: timeOf(record.created_at) || turn.completedAt });
}
function scanLimits(steps: unknown[], offset: number, input: number) {
  const limits = new Map<number, AgRecord>();
  for (const [index, step] of steps.entries()) {
    const kind = stepKind(step);
    if (kind === 'USER_INPUT') input = offset + index;
    if (input < 0 || !SETTLED.has(stepStatus(step))) continue;
    const error = shownError(step);
    if (quotaError(error)) {
      limits.set(input, { type: 'ERROR_MESSAGE', error_code: 429, content: errorText(error), created_at: get(step, 'metadata', 'createdAt') });
    } else if (kind === 'PLANNER_RESPONSE' || kind === 'NOTIFY_USER') limits.delete(input);
  }
  return { limits, input };
}
function stepOutput(step: unknown): string {
  const body = get(step, 'runCommand', 'combinedOutput', 'full') ?? get(step, 'commandStatus', 'combined') ?? get(step, 'sendCommandInput', 'output', 'full') ?? get(step, 'grepSearch', 'rawOutput') ?? '';
  return String(body || '');
}
function recordsOfStep(step: unknown, index: number): AgRecord[] {
  const kind = stepKind(step), status = stepStatus(step), meta = get(step, 'metadata') || {};
  const base = { step_index: index, created_at: get(meta, 'createdAt'), status };
  if (kind === 'USER_INPUT') return [{ ...base, type: 'USER_INPUT', content: get(step, 'userInput', 'userResponse') ?? list(get(step, 'userInput', 'items')).map(item => asText(get(item, 'text') || '')).join('') }];
  if (kind === 'PLANNER_RESPONSE') {
    const reply = get(step, 'plannerResponse') || {};
    const calls = list(get(reply, 'toolCalls')).map(call => { let args: unknown = {}; try { args = parseJson(String(get(call, 'argumentsJson') || '{}')); } catch {} return { id: get(call, 'id'), name: get(call, 'name'), args }; });
    return [{ ...base, type: 'PLANNER_RESPONSE', content: get(reply, 'modifiedResponse') || get(reply, 'response') || '', thinking: get(reply, 'thinking') ? '1' : undefined, tool_calls: calls, model: get(meta, 'requestedModel', 'model') }];
  }
  if (kind === 'ERROR_MESSAGE') { const error = shownError(step); return error ? [{ ...base, type: 'ERROR_MESSAGE', content: errorText(error), ...(quotaError(error) ? { error_code: 429 } : {}) }] : []; }
  const toolCallId = get(meta, 'toolCall', 'id');
  if (!toolCallId) return [];
  const records: AgRecord[] = [{ ...base, type: 'GENERIC', tool_call_id: toolCallId, content: stepOutput(step) }];
  // Earlier versions spoke to the person through a tool: its text is the agent's message.
  const note = get(step, 'notifyUser', 'notificationContent');
  if (note) records.push({ ...base, step_index: `${index}n`, type: 'PLANNER_RESPONSE', content: note });
  return records;
}

// Interim updates carry the whole dictation so far, but a final update after a pause
// carries only its own segment; keep what came before it. Also drop the spaces the
// recognizer leaves between CJK characters.
const CJK = '\\u3000-\\u303f\\u3400-\\u9fff\\uff00-\\uffef';
const tidy = (said: unknown): string => String(said || '').replace(new RegExp(`(?<=[${CJK}])\\s+|\\s+(?=[${CJK}])`, 'g'), '').trim();
function mergeTranscript(previous: string, next: string, final: boolean): string {
  const before = tidy(previous), current = tidy(next);
  if (!final || !before || current.startsWith(before) || before.length <= current.length) return current;
  const anchor = current.slice(0, Math.min(2, current.length));
  const at = anchor ? before.lastIndexOf(anchor) : -1;
  return at > 0 ? before.slice(0, at) + current : before.endsWith(current) ? before : before + current;
}

// Response layouts differ between versions, so collect every model entry carrying quotaInfo.
function quotaOf(status: unknown, current = ''): Usage {
  const windows: Array<UsageWindow & { label: string; remainingPercent: number }> = [], seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((item: unknown) => visit(item)); return; }
    const quota = get(node, 'quotaInfo') || get(node, 'quota_info');
    const fraction = get(quota, 'remainingFraction') ?? get(quota, 'remaining_fraction');
    const label = String(get(node, 'label') || get(node, 'displayName') || get(node, 'modelOrAlias', 'model') || get(node, 'model') || '模型');
    const resetText = get(quota, 'resetTime') || get(quota, 'reset_time');
    if (quota && (typeof fraction === 'number' || resetText) && !seen.has(label)) {
      seen.add(label);
      const remaining = Math.max(0, Math.min(100, (typeof fraction === 'number' ? fraction : 0) * 100));
      const reset = Date.parse(String(resetText || ''));
      windows.push({ id: label, label, remainingPercent: remaining, usedPercent: 100 - remaining, windowMinutes: null, resetsAt: Number.isFinite(reset) ? Math.round(reset / 1000) : null });
    }
    if (isBag(node)) for (const value of Object.values(node)) visit(value);
  };
  visit(status);
  // Protobuf omits a zero remainingFraction: a reset time alone means the quota is used up.
  windows.sort((a, b) => (Number(b.label === current) - Number(a.label === current)) || b.remainingPercent - a.remainingPercent);
  return { available: !!windows.length, windows, reason: windows.length ? undefined : 'Antigravity 没有返回模型额度' };
}

const errorOf = (err: unknown): Error => err instanceof Error ? err : new Error(String(err));
// The fields an error from ls() carries (status, code, detail), read without assuming its shape.
const lsDetail = (err: unknown): string => asText(errorField(err, 'detail') || messageOf(err));
const lsStatus = (err: unknown): number => Number(errorField(err, 'status')) || 502;

class AntigravityBridge extends EventEmitter {
  home: string; config: AntigravityConfig; agyDir: string; dbPath: string; brainDir: string; binPath: string | null | undefined;
  env: NodeJS.ProcessEnv; activeWatchers: Map<string, { cleanup: () => void; emitter: EngineEmitter }>; historyCache: Map<string, ParsedHistory>;
  fetch: typeof fetch; stopping: Set<string>; watchMs: number; settleMs: number; giveUpMs: number;
  catalog: { at: number; models: Model[] } | null; catalogMissAt = 0; lastModels: Map<string, string>; asks: Map<string, AgAsk>;
  recentCache?: Map<string, { key: string; messages: RecentMessage[] }>;
  private nativeLimits = new Map<string, { key: string; limits: Map<number, AgRecord> }>();
  lsCache: { at: number; value: LsEnv } | null;
  pidCache: Map<number, { ok: boolean; at: number }>;
  ownIds: Set<string>;
  checkouts: Map<string, string>;
  desktop: DesktopAutomation;
  constructor(config: AntigravityConfig = loadConfig(), env: NodeJS.ProcessEnv = process.env) {
    super();
    this.home = os.homedir();
    this.config = config;
    this.agyDir = config.agyHome;
    this.dbPath = path.join(this.agyDir, 'conversation_summaries.db');
    this.brainDir = path.join(this.agyDir, 'brain');
    this.binPath = config.agentapiBin;
    this.env = env;
    this.activeWatchers = new Map();
    this.historyCache = new Map();
    this.fetch = (...args) => fetch(...args); // replaced in tests
    this.stopping = new Set(); // conversations the console asked to stop
    this.watchMs = 1200; this.settleMs = 2500; this.giveUpMs = 45000; // shortened in tests
    this.catalog = null; // the desktop's model list, kept for a minute
    this.lastModels = new Map(); // conversation → the model it last used, once read
    this.asks = new Map(); // what the agent is waiting on the person for, by card id
    this.lsCache = null;
    this.pidCache = new Map();
    this.ownIds = new Set();
    this.checkouts = new Map();
    this.desktop = new DesktopAutomation({ engine: 'antigravity', label: 'Antigravity 桌面版' }); // its window, through Accessibility
  }

  // One call to the language server the desktop app runs (the app's own channel).
  async ls(method: string, body: unknown = {}, { timeout = 15000 }: { timeout?: number } = {}): Promise<unknown> {
    const ls = this.lsEnv();
    if (!ls) throw Object.assign(new Error(NO_LS), { status: 503 });
    const response = await this.fetch(`http://${ls.ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': ls.ANTIGRAVITY_CSRF_TOKEN }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      const detail = await response.json().then((data: unknown) => get(data, 'message') || '', () => '');
      throw Object.assign(new Error(`language server ${response.status}${detail ? `: ${detail}` : ''}`), { status: 502, code: response.status, detail });
    }
    return response.json();
  }

  private isValidLsPid(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); } catch { return false; }
    if (process.platform !== 'win32' || pid === process.pid) return true;
    const now = Date.now(), cached = this.pidCache.get(pid);
    if (cached && now - cached.at < 30_000) return cached.ok;
    let ok = false;
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
        encoding: 'utf8', timeout: 1500, windowsHide: true,
      });
      ok = /language_server|antigravity|codeium|node/i.test(out);
    } catch { ok = false; }
    if (this.pidCache.size > 64) this.pidCache.clear();
    this.pidCache.set(pid, { ok, at: now });
    return ok;
  }

  // Address and CSRF token of the running language server. Antigravity injects them
  // into processes it starts; otherwise the app's own daemon record holds them
  // (daemon/hub_<port>.json, rewritten on every launch, so it is read each time).
  lsEnv(): LsEnv | null {
    const address = this.env['ANTIGRAVITY_LS_ADDRESS'], token = this.env['ANTIGRAVITY_CSRF_TOKEN'];
    if (address && token) {
      return { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token };
    }
    const now = Date.now();
    if (this.lsCache && now - this.lsCache.at < 2000) return this.lsCache.value;
    const dir = path.join(this.agyDir, 'daemon');
    let records: string[] = [];
    try { records = fs.readdirSync(dir).filter(file => /^hub_\d+\.json$/.test(file)).map(file => path.join(dir, file)); } catch { return null; }
    const live = records.map(file => {
      try {
        const data = parseJson(fs.readFileSync(file, 'utf8')), pid = get(data, 'pid');
        if (typeof pid !== 'number' || !this.isValidLsPid(pid)) return null;
        const port = get(data, 'httpPort'), csrf = get(data, 'csrfToken');
        return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535 && csrf
          ? { port, csrf, mtime: fs.statSync(file).mtimeMs }
          : null;
      } catch { return null; }
    }).filter(item => item !== null).sort((a, b) => b.mtime - a.mtime)[0];
    if (!live) return null;
    const value: LsEnv = { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${live.port}`, ANTIGRAVITY_CSRF_TOKEN: String(live.csrf) };
    this.lsCache = { at: now, value };
    return value;
  }

  // Why sending is impossible right now, or '' when agentapi can reach the app.
  sendBlockedReason(): string {
    if (!this.binPath) return NO_AGENTAPI;
    return this.lsEnv() ? '' : NO_LS;
  }

  // Antigravity writes each conversation twice: transcript.jsonl shortens long messages and tool
  // output ("<truncated N bytes>"), transcript_full.jsonl keeps them whole, as its desktop shows them.
  // Same records, same order; the full one is read whenever it exists.
  transcriptPath(id: string): string {
    const logs = path.join(this.brainDir, id, '.system_generated/logs');
    const full = path.join(logs, 'transcript_full.jsonl'), short = path.join(logs, 'transcript.jsonl');
    return fs.existsSync(full) || !fs.existsSync(short) ? full : short;
  }

  // A picture in the conversation's upload folder, by file name ('' when it is not one).
  uploadOf(conversationId: string, name: string): string {
    if (!/^[\w-]{1,200}$/.test(conversationId) || !/^[\w.-]{1,200}\.(png|jpe?g|gif|webp)$/i.test(name) || name.includes('..')) return '';
    return path.join(this.brainDir, conversationId, '.user_uploaded', name);
  }
  media(conversationId: string, key: string): MediaFile | null {
    const file = this.uploadOf(conversationId, key);
    if (!file || !fs.existsSync(file)) return null;
    const types: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
    // uploadOf admits only these extensions.
    const type = types[path.extname(file).slice(1).toLowerCase()] || '';
    return { type, data: fs.readFileSync(file) };
  }

  cleanUserPrompt(raw: unknown): string {
    if (!raw) return '';
    const request = String(raw).match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
    const clean = request ? request[1] || '' : String(raw).replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/gi, '');
    return clean.trim();
  }

  async getStatus(): Promise<EngineStatus> {
    const reason = this.sendBlockedReason();
    return { connected: fs.existsSync(this.dbPath) && !reason, canSend: !reason, error: reason, engine: 'antigravity', appDataDir: this.agyDir };
  }

  checkoutOf(cwd: string): string {
    if (!cwd) return '';
    const cached = this.checkouts.get(cwd);
    if (cached !== undefined) return cached;
    let resolved = '';
    try {
      let dir = cwd;
      while (dir && !fs.existsSync(path.join(dir, '.git'))) {
        const up = path.dirname(dir);
        if (up === dir) { dir = ''; break; }
        dir = up;
      }
      if (dir) {
        const git = path.join(dir, '.git');
        if (fs.statSync(git).isFile()) {
          const gitdirRaw = fs.readFileSync(git, 'utf8').match(/gitdir:\s*(.+)/)?.[1]?.trim() || '';
          if (gitdirRaw) {
            const gitdir = path.resolve(dir, gitdirRaw), commonFile = path.join(gitdir, 'commondir');
            const commonGit = fs.existsSync(commonFile)
              ? path.resolve(gitdir, fs.readFileSync(commonFile, 'utf8').trim())
              : (/[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/i.test(gitdir) ? path.resolve(gitdir, '../..') : '');
            if (commonGit && path.basename(commonGit).toLowerCase() === '.git') resolved = path.dirname(commonGit);
          }
        }
      }
    } catch {}
    if (!resolved) {
      const agentWt = cwd.match(/^(.*?)[\\/]\.(?:agents|claude)[\\/]worktrees[\\/]/);
      if (agentWt?.[1]) resolved = agentWt[1];
      else {
        const wtBase = path.join(this.agyDir, 'worktrees'), rel = path.relative(wtBase, cwd);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          const proj = rel.split(/[\\/]/)[0] || '';
          if (proj && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proj)) resolved = proj;
        }
      }
    }
    const out = resolved || cwd;
    this.checkouts.set(cwd, out);
    return out;
  }

  private archivedIds(): Set<string> {
    const archived = new Set<string>();
    try {
      for (const r of readSqlite(this.dbPath, 'SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived != 0;')) {
        const id = asText(r['conversation_id']);
        if (id) archived.add(id);
      }
    } catch {}
    return archived;
  }

  coordinationCatalog(cwd?: string) {
    if (!fs.existsSync(this.dbPath)) return [];
    const rows = readSqlite(this.dbPath, 'SELECT conversation_id, title, last_modified_time, workspace_uris FROM conversation_summaries WHERE nesting_depth = 0 ORDER BY last_modified_time DESC;');
    const archived = this.archivedIds();
    return rows.flatMap(row => {
      const folder = workspaceOf(row['workspace_uris']), id = asText(row['conversation_id']);
      if (!id || archived.has(id) || (cwd && (!folder || path.resolve(folder) !== cwd))) return [];
      return [{ id, title: asText(row['title']) || 'Antigravity 会话', cwd: folder, updatedAt: toIso(row['last_modified_time']) }];
    });
  }

  summaries(): Bag[] {
    if (!fs.existsSync(this.dbPath)) return [];
    const rows = readSqlite(this.dbPath, 'SELECT * FROM conversation_summaries WHERE nesting_depth = 0 ORDER BY last_modified_time DESC;');
    const archived = this.archivedIds();
    return rows.filter(item => {
      const id = asText(item['conversation_id']);
      if (this.ownIds.has(id) || this.activeWatchers.has(id)) return true;
      if (archived.has(id)) return false;
      if (asText(item['last_modified_time']).startsWith('0001-')) return false;
      if (item['source'] === 'CORTEX_TRAJECTORY_SOURCE_CLI' || item['project_id'] === 'default-cli-project') return false;
      if (item['parent_conversation_id'] || item['agent_name']) return false;
      if ('project_id' in item) {
        if (!asText(item['title']) && !asText(item['preview'])) return false;
        // A conversation nobody has typed into is not listed. Its time of last input is empty or the
        // zero date; the index of that input is no sign of it (the desktop lists conversations that
        // have one of -1: on 2026-12-09 thirteen of them, the two newest among them).
        if (item['project_id'] === '' && Number(item['last_user_input_step_index']) < 0 && /^(0001-|$)/.test(asText(item['last_user_input_time']))) return false;
      }
      return true;
    }).slice(0, 200);
  }

  sessionOf(item: Bag, sendBlocked = this.sendBlockedReason()): UnifiedSession {
    const cwd = workspaceOf(item['workspace_uris']), root = this.checkoutOf(cwd);
    const group = root && root !== cwd
      ? { id: repoKeyOf(root), name: path.basename(root) || root, cwd: path.isAbsolute(root) ? root : cwd }
      : undefined;
    return new UnifiedSession({
      id: asText(item['conversation_id']),
      engine: 'antigravity',
      title: asText(item['title'] || item['preview'] || 'Antigravity 会话'),
      updatedAt: toIso(item['last_modified_time']),
      cwd,
      status: Number(item['not_fully_idle']) && !Number(item['killed']) ? 'busy' : 'idle',
      isDesktopActive: !!Number(item['not_fully_idle']),
      sendBlocked,
      // When the running turn began: the avatar's bubble shows only what was said since.
      metadata: {
        status: item['status'],
        turnStartedAt: Date.parse(String(item['last_user_input_time'])) > 0 ? toIso(item['last_user_input_time']) : undefined,
        ...(group ? { group } : {}),
      },
    });
  }

  // The last things each conversation's agent said, read from the transcript tail.
  recentMessages(id: string): RecentMessage[] {
    const file = this.transcriptPath(id);
    let stat; try { stat = fs.statSync(file); } catch { return []; }
    this.recentCache ||= new Map();
    const key = `${stat.size}:${stat.mtimeMs}`, cached = this.recentCache.get(file);
    if (cached?.key === key) return cached.messages;
    const start = Math.max(0, stat.size - 64 * 1024), fd = fs.openSync(file, 'r');
    let tail = '';
    try { const buffer = Buffer.alloc(stat.size - start); fs.readSync(fd, buffer, 0, buffer.length, start); tail = buffer.toString('utf8'); } finally { fs.closeSync(fd); }
    const lines = tail.split('\n'); if (start) lines.shift();
    const messages: RecentMessage[] = [];
    for (const line of lines) {
      let record: unknown; try { record = parseJson(line); } catch { continue; }
      const content = str(get(record, 'content'));
      if (get(record, 'type') === 'PLANNER_RESPONSE' && content?.trim()) messages.push({ id: `message-${get(record, 'step_index')}`, preview: content.replace(/\s+/g, ' ').trim().slice(0, 200), phase: 'commentary', at: Date.parse(String(get(record, 'created_at'))) || 0 });
    }
    const recent = messages.slice(-8);
    this.recentCache.set(file, { key, messages: recent });
    return recent;
  }

  private waiting = new Map<string, 'input' | 'approval'>();
  private answering = new Set<string>();
  private answered = new Map<string, Set<number>>();
  private async openRequests(id: string, row: Bag) {
    const offset = Math.max(0, Number(row['last_user_input_step_index']) || 0);
    const response = await this.ls('GetCascadeTrajectorySteps', { cascadeId: id, stepOffset: offset }, { timeout: 3000 });
    const requests = list(get(response, 'steps')).flatMap((step, i) => stepStatus(step) === 'WAITING' && get(step, 'requestedInteraction')
      ? [{ step, index: offset + i }] : []);
    const answered = this.answered.get(id);
    if (!answered) return requests;
    for (const index of answered) if (!requests.some(request => request.index === index)) answered.delete(index);
    if (!answered.size) this.answered.delete(id);
    return requests.filter(request => !answered.has(request.index));
  }
  async listConversations(): Promise<UnifiedSession[]> {
    const blocked = this.sendBlockedReason();
    return Promise.all(this.summaries().map(async item => {
      const session = this.sessionOf(item, blocked), id = asText(item['conversation_id']);
      const model = this.lastModels.get(id);
      if (session.status === 'busy') {
        try {
          const [open] = await this.openRequests(id, item);
          if (open) this.waiting.set(id, get(open.step, 'requestedInteraction', 'askQuestion') ? 'input' : 'approval');
          else this.waiting.delete(id);
        } catch { /* Keep the last native answer while the language server reconnects. */ }
      } else { this.waiting.delete(id); this.answered.delete(id); }
      session.metadata = { ...session.metadata, waitingFor: this.waiting.get(id), recentMessages: this.recentMessages(id), ...(model !== undefined ? { model } : {}) };
      return session;
    }));
  }

  async listWaiting(): Promise<import('../shared/inbox.js').NativePendingRequest[]> {
    const busy = this.summaries().filter(row => this.sessionOf(row).status === 'busy');
    return (await Promise.all(busy.map(async row => {
      const session = this.sessionOf(row);
      const requests = await this.openRequests(session.id, row);
      return requests.flatMap(({ index, step }) => {
        const card = this.askOf(session.id, index, step, false);
        return card ? [{ sessionId: session.id, sessionTitle: session.title, project: session.cwd,
          requestId: card.id, title: card.title, kind: card.kind || 'approval' as const, desktopOnly: card.kind === 'input' }] : [];
      });
    }))).flat();
  }

  async parseTranscript(file: string): Promise<ParsedHistory> {
    const lines = linesOf(fs.createReadStream(file));
    const records = (async function* () { for await (const line of lines) { if (!line.trim()) continue; try { yield parseJson(line); } catch {} } })();
    return this.parseRecords(records, path.basename(path.resolve(file, '../../..')));
  }

  // Transcript records (from the file, or rewritten from the language server's steps) → turns.
  async parseRecords(records: AsyncIterable<unknown>, conversationId = ''): Promise<ParsedHistory> {
    const turns: UnifiedTurn[] = [];
    let turn: UnifiedTurn | null = null, model = '', modelId: unknown = '', pending: UnifiedStep[] = [], since: unknown = null, failure: AgRecord | null = null;
    const said = new Map<string, unknown>();
    const close = () => {
      if (!turn) return;
      // An error with nothing after it ended the turn, as the desktop shows it.
      if (failure) recordFailure(turn, failure);
      for (const step of turn.steps) if (step.status === 'running') step.status = failure ? 'interrupted' : 'completed';
      assignPhases(turn);
      // The desktop's "Worked for": from the last prompt (the person's or a system message)
      // to the final answer.
      const answer = turn.messages.filter(item => item.phase === 'final_answer').at(-1);
      const start = Date.parse(String(since || turn.timestamp)), end = Date.parse(String((answer && said.get(answer.id)) || ''));
      if (start && end >= start) turn.workedMs = end - start;
      turns.push(turn); turn = null; pending = []; since = null; failure = null; said.clear();
    };
    for await (const record of records) {
      const type = get(record, 'type'), content = get(record, 'content'), stepIndex = get(record, 'step_index');
      if (type === 'USER_INPUT') {
        const change = typeof content === 'string' && content.match(/Model Selection`?\s+from\s+.+?\s+to\s+(.*?)\.\s+No need/i);
        if (change) model = (change[1] || '').trim();
        close();
        // Pictures the person attached: the desktop keeps them in the conversation's own folder,
        // and they are served from there (media()). One kept elsewhere is only counted.
        const images = list(get(record, 'media')).filter(item => /^image\//.test(asText(get(item, 'mime_type') || '')));
        const shown = images.filter(item => {
          const uri = get(item, 'uri');
          const expected = conversationId && uri ? this.uploadOf(conversationId, path.basename(uriPath(uri))) : '';
          return !!expected && normPath(expected) === normPath(uri);
        });
        const rest = images.length - shown.length;
        turn = new UnifiedTurn({
          id: `turn-${stepIndex}`,
          userPrompt: [rest ? `[图片 ×${rest}]` : '', this.cleanUserPrompt(content)].filter(Boolean).join(' '),
          userImages: shown.map(item => ({ url: `/api/sessions/antigravity/${conversationId}/media/${path.basename(uriPath(get(item, 'uri')))}`, alt: '' })),
          timestamp: timeOf(get(record, 'created_at')), status: 'completed',
        });
      } else if (turn && type === 'SYSTEM_MESSAGE') {
        // A message delivered into the running conversation (the desktop folds it under
        // "Message from System"); work after it is timed from it.
        const message = String(content || '').match(/content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/)?.[1] || '';
        const id = `system-${stepIndex}`;
        turn.steps.push(new UnifiedStep({ id, type: 'notice', title: 'Message from System', detail: message.trim().slice(0, 4000), status: 'completed' }));
        turn.timeline.push({ kind: 'activity', id });
        since = get(record, 'created_at'); failure = null;
      } else if (turn && type === 'ERROR_MESSAGE') {
        failure = bag(record) || null;
      } else if (turn && type === 'PLANNER_RESPONSE') {
        const current: UnifiedTurn = turn;
        failure = null;
        const requested = get(record, 'model');
        if (requested) modelId = requested;
        const tools = list(get(record, 'tool_calls'));
        tools.forEach((tool, index) => {
          const step = stepOf(tool, asText(get(tool, 'id')) || `tool-${stepIndex}-${index}`);
          current.steps.push(step); pending.push(step);
          current.timeline.push({ kind: 'activity', id: step.id });
          const target = editedFile(step);
          if (target && !current.artifacts.some(item => item.path === target)) current.artifacts.push({ path: target });
        });
        const reply = str(content);
        if (reply?.trim()) {
          const id = `message-${stepIndex}`;
          current.messages.push({ id, phase: 'commentary', text: reply });
          said.set(id, get(record, 'created_at'));
          // The text in a response precedes the tools it calls.
          const at = current.timeline.length - tools.length;
          current.timeline.splice(at, 0, { kind: 'message', id });
        }
        current.completedAt = timeOf(get(record, 'created_at')) ?? null;
      } else if (turn && type === 'GENERIC' && pending.length) {
        const status = get(record, 'status'), callId = get(record, 'tool_call_id');
        if (status === 'RUNNING') continue;
        // The language server names the call a result answers; the transcript lists them in order.
        const at = callId ? pending.findIndex(step => step.id === callId) : 0;
        if (at < 0) continue;
        const [step] = pending.splice(at, 1);
        if (!step) continue;
        step.output = toolOutput(content).slice(0, 16000);
        step.status = status === 'ERROR' ? 'failed' : status === 'CANCELED' || status === 'INTERRUPTED' ? 'interrupted' : 'completed';
      }
    }
    close();
    return { turns, model, modelId };
  }

  // A conversation the desktop keeps without a transcript file (older ones): read from the
  // language server, which is where the desktop itself reads it. Needs the app running.
  async remoteHistory(id: string, row: Bag | undefined): Promise<ParsedHistory> {
    const key = `${row?.['step_count']}:${row?.['last_modified_time']}`, cached = this.historyCache.get(`ls:${id}`);
    if (cached?.key === key) return cached;
    const steps = list(get(await this.ls('GetCascadeTrajectorySteps', { cascadeId: id }, { timeout: 30000 }), 'steps'));
    const records = (async function* () { for (const [index, step] of steps.entries()) yield* recordsOfStep(step, index); })();
    const parsed = { key, ...(await this.parseRecords(records, id)) };
    this.historyCache.set(`ls:${id}`, parsed);
    return parsed;
  }

  // Quota failures can be present in the desktop trajectory and absent from its JSONL export.
  // Read only the end of this selected conversation, cached by its native revision.
  private async mergeNativeLimits(id: string, row: Bag, turns: UnifiedTurn[]) {
    const count = Number(row['step_count']);
    if (!turns.length || !Number.isInteger(count) || count <= 0) return;
    const key = `${count}:${row['last_modified_time']}`, cached = this.nativeLimits.get(id);
    let limits = cached?.limits;
    if (cached?.key !== key) {
      const offset = Math.max(0, count - NATIVE_LIMIT_LOOKBACK);
      const inputs = turns.map(turn => Number(/^turn-(\d+)$/.exec(turn.id)?.[1]));
      const input = inputs.findLast(value => value <= offset) ?? -1;
      try {
        const steps = list(get(await this.ls('GetCascadeTrajectorySteps', { cascadeId: id, stepOffset: offset }, { timeout: 3500 }), 'steps'));
        limits = scanLimits(steps, offset, input).limits;
        this.nativeLimits.set(id, { key, limits });
        if (this.nativeLimits.size > 24) this.nativeLimits.delete(this.nativeLimits.keys().next().value!);
      } catch { /* The transcript remains available while the desktop reconnects. */ }
    }
    for (const turn of turns) {
      const record = limits?.get(Number(/^turn-(\d+)$/.exec(turn.id)?.[1]));
      if (record) recordFailure(turn, record);
    }
  }

  async getConversationHistory(conversationId: string): Promise<{ session: UnifiedSession; turns: UnifiedTurn[] }> {
    const file = this.transcriptPath(conversationId);
    const row = fs.existsSync(this.dbPath) ? readSqlite(this.dbPath,
      'SELECT conversation_id, title, preview, last_modified_time, workspace_uris, not_fully_idle, killed, status, step_count, last_user_input_time, last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ? LIMIT 1', [conversationId])[0] : undefined;
    let parsed: ParsedHistory;
    const hasTranscript = fs.existsSync(file);
    if (!hasTranscript) {
      if (!row) throw Object.assign(new Error(`Transcript not found for conversation ${conversationId}`), { status: 404 });
      try { parsed = await this.remoteHistory(conversationId, row); } catch { parsed = { turns: [], model: '', modelId: '' }; }
    } else {
      const stat = fs.statSync(file), key = `${stat.size}:${stat.mtimeMs}`;
      const cached = this.historyCache.get(file);
      if (cached?.key === key) parsed = cached;
      else {
        parsed = { key, ...(await this.parseTranscript(file)) };
        this.historyCache.set(file, parsed);
      }
    }
    while (this.historyCache.size > 24) { const oldest = this.historyCache.keys().next().value; if (oldest === undefined) break; this.historyCache.delete(oldest); }
    const turns = structuredClone(parsed.turns);
    if (row && hasTranscript) await this.mergeNativeLimits(conversationId, row, turns);
    const session = row ? this.sessionOf(row) : new UnifiedSession({ id: conversationId, engine: 'antigravity', title: turns[0]?.userPrompt?.slice(0, 40) || 'Antigravity 会话', sendBlocked: this.sendBlockedReason() });
    // The model this conversation last used, under the name the desktop's picker shows: the
    // console's model menu starts on it (the list carries it too once it has been read).
    const model = parsed.model || this.catalog?.models.find(item => item.id === parsed.modelId || item.agentId === parsed.modelId)?.name || '';
    if (model) this.lastModels.set(conversationId, model);
    // Keep two different things apart: `model` is the label shown in the console's menu, while
    // `desktop.model` is what is sent back to the language server. Resolve the latter here, once,
    // to a planner id from today's catalog — a history written by an older desktop has an alias
    // whose spelling changes between versions, and a later send must not depend on it. When it
    // cannot be resolved, leave it out so the desktop uses the chat's own model instead of
    // blocking every message on a name it no longer recognizes.
    const desktopModel = parsed.modelId ? await this.resolvePlannerId(String(parsed.modelId)) : '';
    session.metadata = { ...session.metadata, model, ...(desktopModel ? { desktop: { model: desktopModel } } : {}) };
    const last = turns.at(-1);
    if (row && session.status === 'busy' && last && !last.statusEvidence) {
      try {
        last.approvals = (await this.openRequests(conversationId, row)).flatMap(({ index, step }) => this.askOf(conversationId, index, step, false) || []);
      } catch { /* The transcript can still be viewed offline. */ }
    }
    return { session, turns };
  }

  async coordinationHistory(id: string, receipt?: { marker: string; turnId?: string | null }): Promise<History & { session: UnifiedSession }> {
    const history = await this.getConversationHistory(id);
    const latest = history.turns.at(-1);
    const turn = receipt ? history.turns.find(item => (!receipt.turnId || item.id === receipt.turnId) &&
      promptStarts(item.userPrompt, receipt.marker)) : latest;
    if (!turn || turn.statusEvidence) return history;
    const row = this.row(id);
    const input = /^turn-(\d+)$/.exec(turn.id)?.[1];
    const historical = turn !== latest;
    if (!row || input == null) return history;
    const offset = Number(input);
    const hasLaterInput = historical || Number(row['last_user_input_step_index']) > offset;
    if (!hasLaterInput && Number(row['not_fully_idle']) !== 0) return history;
    try {
      // The summary can point at -1 for a created chat, or at a later private message.
      // Read the requested turn from its own native input and stop at the next input.
      const steps = list(get(await this.ls('GetCascadeTrajectorySteps', { cascadeId: id, stepOffset: offset }, { timeout: 3500 }), 'steps'));
      if (stepKind(steps[0]) !== 'USER_INPUT') return history;
      if (receipt && !promptStarts(asText(recordsOfStep(steps[0], offset)[0]?.content), receipt.marker)) return history;
      const nextInput = steps.findIndex((step, index) => index > 0 && stepKind(step) === 'USER_INPUT');
      if (hasLaterInput && nextInput < 0) return history;
      const outcome = outcomeOfSteps(steps.slice(1, nextInput < 0 ? undefined : nextInput), true);
      const execution = str(get(steps[0], 'metadata', 'executionId'));
      const next = steps[nextInput];
      if (receipt && execution && get(next, 'metadata', 'executionId') === execution &&
        get(next, 'metadata', 'isInterruptingStep') === true && stepStatus(next) === 'DONE' &&
        (!outcome || outcome.status === 'completed')) {
        return { ...history, receiptContinuation: { turnId: turn.id, nextTurnId: `turn-${offset + nextInput}` } };
      }
      if (outcome) Object.assign(turn, { status: outcome.status, statusEvidence: 'desktop_trajectory', ...(outcome.error && { error: outcome.error.message }) });
    } catch { /* The original record remains readable while the desktop reconnects. */ }
    return history;
  }

  // Per-model quota from the language server Antigravity itself runs. Reachable only
  // with the address and CSRF token Antigravity injects into processes it starts.
  async getUsage(): Promise<Usage> {
    const reason = this.sendBlockedReason();
    if (reason) return { available: false, reason, short: reason === NO_LS ? '未运行' : '未安装' };
    const status = await this.ls('GetUserStatus', {}, { timeout: 10000 });
    // Lead with the model of the most recent conversation, as the desktop picker does.
    let current = '';
    try { const latest = this.summaries()[0]; if (latest) current = (await this.getConversationHistory(asText(latest['conversation_id']))).session.metadata.model || ''; } catch {}
    return quotaOf(status, current);
  }

  // Its speech service lives in the language server, which runs only while the desktop app does.
  dictationReady(): DictationReady { return this.lsEnv() ? { ready: true } : { ready: false, reason: NO_LS }; }
  // Antigravity's own speech-to-text: a Connect server stream that reports the running
  // transcript, fed by unary SendAudioChunk calls.
  async dictate({ onText, onError, onEnd }: DictationHandlers): Promise<DictationStream> {
    const ls = this.lsEnv();
    if (!ls) throw Object.assign(new Error(this.sendBlockedReason() || NO_LS), { status: 409 });
    const base = `http://${ls.ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/`;
    const headers = { 'x-codeium-csrf-token': ls.ANTIGRAVITY_CSRF_TOKEN };
    const unary = (method: string, body: unknown) => fetch(base + method, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) })
      .then(response => { if (!response.ok) throw new Error(`${method} ${response.status}`); });
    const request = JSON.stringify({ mimeType: 'audio/l16;rate=16000', continuous: false });
    const envelope = Buffer.alloc(5 + Buffer.byteLength(request)); envelope.writeUInt32BE(Buffer.byteLength(request), 1); envelope.write(request, 5);
    const controller = new AbortController();
    const response = await fetch(base + 'StreamAudioTranscription', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1' }, body: envelope, signal: controller.signal });
    if (!response.ok) throw new Error(`Antigravity 语音识别不可用 (${response.status})`);
    let sessionId: unknown = null, sequence = 0, ended = false, finishing = false, chain = Promise.resolve(), latest = '';
    const queue: Uint8Array[] = [];
    const end = () => { if (ended) return; ended = true; onEnd(); controller.abort(); };
    const push = (chunk: Uint8Array) => { const sequenceNumber = sequence++; chain = chain.then(() => unary('SendAudioChunk', { sessionId, data: Buffer.from(chunk).toString('base64'), sequenceNumber })).catch(err => onError(messageOf(err))); };
    void (async () => {
      try {
        const body = response.body;
        // A streaming answer always has a body; without one there is nothing to read.
        if (!body) throw new Error(`Antigravity 语音识别不可用 (${response.status})`);
        const reader = body.getReader();
        let buffer: Buffer = Buffer.alloc(0);
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer = Buffer.concat([buffer, Buffer.from(value)]);
          while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
            const flags = buffer[0] ?? 0, length = buffer.readUInt32BE(1);
            let message: unknown = {}; try { message = parseJson(buffer.subarray(5, 5 + length).toString('utf8')); } catch {}
            buffer = buffer.subarray(5 + length);
            if (flags & 2) { if (get(message, 'error')) onError(asText(get(message, 'error', 'message') || 'Antigravity 语音识别失败')); continue; }
            const ready = get(message, 'ready', 'sessionId');
            if (ready && !sessionId) {
              sessionId = ready;
              for (const chunk of queue.splice(0)) push(chunk);
              if (finishing) chain = chain.then(() => unary('EndAudioSession', { sessionId }));
            }
            const transcription = get(message, 'transcription');
            if (transcription) { latest = mergeTranscript(latest, asText(get(transcription, 'text') || ''), !!get(transcription, 'isFinal')); onText(latest); }
            if (get(message, 'complete')) end();
          }
        }
      } catch (err) { if (!ended && errorField(err, 'name') !== 'AbortError') onError(messageOf(err)); }
      end();
    })();
    return {
      send: chunk => { if (ended || finishing) return; if (sessionId) push(chunk); else queue.push(chunk); },
      finish: () => {
        if (finishing || ended) return; finishing = true;
        if (sessionId) chain = chain.then(() => unary('EndAudioSession', { sessionId })).catch(err => onError(messageOf(err)));
        setTimeout(end, 8000).unref?.();
      },
      cancel: () => { ended = true; if (sessionId) unary('EndAudioSession', { sessionId }).catch(() => {}); controller.abort(); },
    };
  }

  // The models the desktop's own picker offers (its labels, its ids), in its order. The short
  // aliases agentapi documents stand in while the app is not running.
  async getModels(): Promise<Model[]> {
    const configured = this.config.catalogs?.['antigravity'];
    if (configured) return configured;
    if (this.catalog && Date.now() - this.catalog.at < 60000) return this.catalog.models;
    // A catalog read that just failed is not retried on every lookup: callers (a group's poll, a
    // history read) ask often, and a hung language server would otherwise cost a timeout each time.
    if (!this.catalog && this.catalogMissAt && Date.now() - this.catalogMissAt < 30000) return MODEL_ALIASES;
    try {
      const data = await this.ls('GetCascadeModelConfigData');
      const models = list(get(data, 'clientModelConfigs')).filter(item => !get(item, 'disabled') && get(item, 'label') && get(item, 'modelOrAlias', 'model'))
        .map(item => ({ id: asText(get(item, 'modelOrAlias', 'model')), name: asText(get(item, 'label')), agentId: asText(get(item, 'modelId') || '') }));
      if (models.length) { this.catalog = { at: Date.now(), models }; this.catalogMissAt = 0; }
    } catch { this.catalogMissAt = Date.now(); }
    return this.catalog?.models || MODEL_ALIASES;
  }

  async coordinationDefaultModel(): Promise<string> {
    const data = await this.ls('GetCascadeModelConfigData');
    return asText(get(data, 'defaultOverrideModelConfig', 'modelOrAlias', 'model'));
  }

  // Resolve whatever identifies a model (a planner id, the desktop's label, or a provider alias
  // written by any desktop version) to the planner id the language server accepts today. Returns
  // '' when it cannot be resolved — callers decide whether that is a reason to stop or to fall back.
  // Names are compared loosely on purpose: desktops have written the same model as
  // "gemini-4-neon-high", "agy-cli/gemini-4-neon:high" and "Gemini 4 Neon (High)". Only a single
  // model may answer: an ambiguous name is never guessed at.
  async resolvePlannerId(model: string): Promise<string> {
    if (!model) return '';
    if (isPlannerModel(model)) return model;
    // Anything that is not a letter or digit separates words, so a model's id, alias and label
    // all reduce to the same key: the provider alias and the "Gemini 4 Neon (High)" label both
    // become "gemini 4 neon high". High and Low stay apart.
    const normalize = (value: string) => value.toLowerCase().trim().replace(/^agy-cli\//, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const wanted = normalize(model);
    const planner = (await this.getModels()).filter(item => isPlannerModel(item.id));
    const exact = new Set(planner.filter(item => item.agentId === model || item.name === model).map(item => item.id));
    const matches = exact.size ? exact : new Set(planner.filter(item =>
      normalize(String(item.agentId || '')) === wanted || normalize(item.name) === wanted
    ).map(item => item.id));
    return matches.size === 1 ? matches.values().next().value! : '';
  }
  private async plannerModel(model: string): Promise<string> {
    const resolved = await this.resolvePlannerId(model);
    if (resolved) return resolved;
    throw Object.assign(new Error('Antigravity 桌面端现在没有提供这个模型，消息没有发出'), { status: 400, notSent: true });
  }

  // The desktop's channel takes text: attachments go in as the shared notes (core/attachments.ts).
  buildAgyPrompt(prompt: string | undefined, attachments: SendInput['attachments'] | undefined): string | undefined {
    return attachments?.length ? withAttachments(prompt, attachments) : prompt;
  }

  agentapi(args: string[]): Promise<{ data: unknown; stdout: string }> {
    return new Promise((resolve, reject) => {
      const bin = this.binPath;
      // Callers check sendBlockedReason() first; without agentapi there is nothing to run.
      if (!bin) { reject(new Error(NO_AGENTAPI)); return; }
      // Windows: agentapi is the language server's exe (agentapiArgs), started directly; an AGENTAPI_BIN
      // that is a .bat/.cmd goes through cmd.exe, quoted by winSpawnArgs. No console window either way.
      const [cmd, cmdArgs, cmdOpts] = winSpawnArgs(bin, [...(this.config.agentapiArgs || []), ...args], { env: { ...this.env, ...this.lsEnv() }, timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      execFile(cmd, cmdArgs, cmdOpts, (err, stdout, stderr) => {
        let data: unknown = null;
        try { data = parseJson(String(stdout).trim()); } catch {}
        const failed = get(data, 'error');
        if (err || failed) return reject(new Error(String(failed || String(stderr).trim() || err?.message)));
        resolve({ data, stdout: String(stdout) });
      });
    });
  }

  // A message goes in as the person's own, the way the desktop's composer sends it: the language
  // server's SendUserCascadeMessage with the IDE as its origin, so the conversation records it as
  // USER_INPUT and the desktop shows it as the person's message. (agentapi send-message is for
  // agents messaging each other: it arrives as a SYSTEM_MESSAGE "not actually sent by the user",
  // which the desktop folds under "Message from System" and the model does not take as a request.)
  // `steer`: join the running turn at its next model call; when the agent is idle the message is
  // taken at once all the same. `model`: one the person picked in the console, by the desktop's
  // id; it rides in the message's own config, as a pick in the desktop's menu does.
  async sendUserMessage(conversationId: string, message: string | undefined, { steer = false, model = '' }: { steer?: boolean; model?: string } = {}): Promise<void> {
    if (!this.binPath || !this.lsEnv()) throw Object.assign(new Error(this.sendBlockedReason() || NO_LS), { status: 503 });
    const wanted = model ? await this.plannerModel(model) : undefined;
    const body = { cascadeId: conversationId, items: [{ text: message }], messageOrigin: 'AGENT_MESSAGE_ORIGIN_IDE',
      ...(steer ? { deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION' } : {}),
      ...(wanted ? { cascadeConfig: { plannerConfig: { requestedModel: { model: wanted } } } } : {}) };
    try { await this.ls('SendUserCascadeMessage', body, { timeout: 30000 }); }
    catch (err) {
      const code = errorField(err, 'code'), detail = errorField(err, 'detail');
      if (!code) throw err;
      throw Object.assign(new Error(`Antigravity 没有接收这条消息（${code}${detail ? `：${detail}` : ''}）`), { status: 502 });
    }
  }

  row(conversationId: string): Bag | null {
    try { return readSqlite(this.dbPath, 'SELECT not_fully_idle, step_count, last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ? LIMIT 1', [conversationId])[0] || null; }
    catch { return null; }
  }

  sendMessage({ conversationId, prompt, attachments, model }: Partial<SendInput> & { conversationId: string }): EngineEvents {
    const emitter = new EngineEvents();
    queueMicrotask(() => {
      try {
        const reason = this.sendBlockedReason();
        if (reason) throw new Error(reason);
        const file = this.transcriptPath(conversationId), before = this.row(conversationId);
        // A conversation without a transcript file (an older one) is followed on the language server.
        const live = fs.existsSync(file);
        this.watchTurn(conversationId, emitter, { file: live ? file : '', offset: live ? fs.statSync(file).size : 0, next: Number(before?.['step_count']) || 0, baseline: before ? Number(before['last_user_input_step_index']) : -1 });
        this.sendUserMessage(conversationId, this.buildAgyPrompt(prompt, attachments), { model })
          .catch(err => { emitter.emit('interrupt'); emitter.emit('error', errorOf(err)); });
      } catch (err) { emitter.emit('error', errorOf(err)); }
    });
    return emitter;
  }

  // A message sent while the agent works joins the running turn, as the person's message.
  async steer(conversationId: string, { prompt, attachments, model }: Partial<SendInput> = {}): Promise<Record<string, never>> {
    const reason = this.sendBlockedReason();
    if (reason) throw Object.assign(new Error(reason), { status: 503 });
    await this.sendUserMessage(conversationId, this.buildAgyPrompt(prompt, attachments), { steer: true, model });
    return {};
  }

  // The documents the agent writes for a conversation (its artifacts) live in brain/<id>, outside its
  // workspace; a chat in a worktree also names files in the checkout it belongs to.
  fileRoots(conversationId: string): string[] {
    if (!/^[\w-]{1,80}$/.test(String(conversationId))) return [];
    const roots = [path.join(this.brainDir, conversationId)];
    try {
      const row = fs.existsSync(this.dbPath)
        ? readSqlite(this.dbPath, 'SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1', [conversationId])[0]
        : null;
      const cwd = row ? workspaceOf(row['workspace_uris']) : '';
      const checkout = cwd ? this.checkoutOf(cwd) : '';
      if (checkout && checkout !== cwd && path.isAbsolute(checkout)) roots.push(checkout);
    } catch {}
    return roots;
  }
  // Takes the person to this conversation in the desktop app: its window shows it and comes to the
  // front (the driver's show-session). The window finds it by the id in its own address for it
  // (/c/<id>), so two conversations with one title are told apart; the title is only for the log.
  async show(conversationId: string): Promise<HelperResult> {
    const title = this.titleOf(conversationId);
    const result = await this.inWindow(() => this.desktop.showSession({ title, localId: conversationId }));
    if (!result.ok) throw Object.assign(new Error(result.error || '没能在 Antigravity 桌面版里打开这个会话'), { status: 409 });
    return result;
  }
  // A file from the chat, opened in the desktop the way its own link there opens it (in a tab beside
  // the chat): the conversation is shown and the chat's link to the file pressed (the driver's
  // open-file). `pressed: false`: the chat is shown but no link to the file is drawn in it.
  // (Antigravity's app has been an agent window since 2.0, not an editor: a file handed to it is not opened.)
  // macOS: antigravity-desktop.swift; Windows: antigravity-desktop.cs.
  async openFile(conversationId: string, file: FileTarget): Promise<HelperResult> {
    const title = this.titleOf(conversationId);
    const result = await this.inWindow(() => this.desktop.openFile({ title, localId: conversationId, ...file }));
    if (!result.ok) throw Object.assign(new Error(result.error || '没能在 Antigravity 桌面版里打开这个文件'), { status: 409 });
    return result;
  }
  // A conversation's title, or a 404 when the desktop has no such conversation.
  titleOf(conversationId: string): string {
    let row: Bag | undefined;
    try { row = fs.existsSync(this.dbPath) ? readSqlite(this.dbPath, 'SELECT title, preview FROM conversation_summaries WHERE conversation_id = ? LIMIT 1', [conversationId])[0] : undefined; } catch {}
    if (!row) throw Object.assign(new Error('Antigravity 桌面版里没有这个会话'), { status: 404 });
    return asText(row['title'] || row['preview'] || 'Antigravity 会话');
  }
  async inWindow(command: () => Promise<HelperResult>): Promise<HelperResult> {
    const state = await this.desktop.check();
    if (!state.available) throw Object.assign(new Error(state.reason), { status: 409 });
    return command();
  }
  // Stop: the call behind the desktop's own stop button. How the turn ended is then read from
  // the conversation's record by the watcher, not assumed.
  async interrupt(conversationId: string): Promise<{ pending: boolean }> {
    try { await this.ls('CancelCascadeInvocation', { cascadeId: conversationId }); }
    catch (err) { throw Object.assign(new Error(`Antigravity 没有停下这一轮（${lsDetail(err)}）`), { status: lsStatus(err) }); }
    this.stopping.add(conversationId);
    return { pending: true };
  }

  // What a step waits on the person for, as a card in the chat: a permission to allow or refuse,
  // or the agent's own question with its options. The desktop shows the same step the same way.
  askOf(conversationId: string, index: number, step: unknown, register = true): Approval | null {
    const spec = bag(get(step, 'requestedInteraction')) || {}, kind = Object.keys(spec)[0];
    if (!kind) return null;
    const body = spec[kind] || {}, id = `${conversationId}_${index}`;
    const command = asText(get(step, 'runCommand', 'proposedCommandLine') || get(step, 'runCommand', 'commandLine') || '');
    let card: Omit<Approval, 'id'> & { id?: string };
    if (kind === 'askQuestion') {
      card = questionCard(id, list(get(body, 'questions')).map(item => ({ question: asText(get(item, 'question')), multi: !!get(item, 'isMultiSelect'), options: list(get(item, 'options')).map(option => ({ id: String(get(option, 'id')), label: asText(get(option, 'text')) })) })), 'Antigravity', { desktop: true });
    } else {
      card = { title: kind === 'runCommand' ? '允许 Antigravity 运行这条命令？' : asText(get(body, 'actionDescription') || '允许 Antigravity 执行这个操作？'),
        detail: command || [get(body, 'resource', 'action'), get(body, 'resource', 'target'), get(body, 'absolutePathUri'), get(body, 'url'), get(body, 'reason')].filter(Boolean).join(' · ') || asText(get(step, 'metadata', 'toolCall', 'name') || ''), decisions: ['accept', 'decline'] };
    }
    if (register) this.asks.set(id, { conversationId, index, kind, body, command, trajectoryId: asText(get(step, 'metadata', 'sourceTrajectoryStepInfo', 'trajectoryId') || '') });
    return { id, ...card, ...(kind === 'askQuestion' && { kind: 'input' as const }) };
  }

  async decideNative(session: string, id: string, decision: unknown) {
    const held = this.asks.get(id);
    const row = this.row(session) || (held?.conversationId === session ? { last_user_input_step_index: held.index } : null);
    if (!row || this.answering.has(id)) throw Object.assign(new Error('这个确认已经处理过了'), { status: 409 });
    this.answering.add(id);
    try {
      const steps = await this.openRequests(session, row);
      const open = steps.find(({ index }) => id === `${session}_${index}`);
      const card = open && this.askOf(session, open.index, open.step);
      if (!card || typeof decision !== 'string' || decision === 'desktop' || !card.decisions.some(option => decision === (typeof option === 'string' ? option : option.id))) {
        throw Object.assign(new Error('这个选项已失效'), { status: 409 });
      }
      await this.decide(id, decision);
      const answered = this.answered.get(session) || new Set<number>();
      answered.add(open!.index); this.answered.set(session, answered);
    } finally { this.answering.delete(id); }
  }

  // The person's answer goes back the way the desktop's own buttons send it.
  async decide(id: string, decision: string): Promise<void> {
    const ask = this.asks.get(id);
    if (!ask) throw Object.assign(new Error('这个确认已经处理过了'), { status: 409 });
    const yes = decision === 'accept', once = 'PERMISSION_SCOPE_ONCE';
    const answers: Readonly<Record<string, unknown>> = {
      permission: { allow: yes, scope: once },
      filePermission: { allow: yes, scope: once, absolutePathUri: get(ask.body, 'absolutePathUri') },
      runCommand: { confirm: yes, proposedCommandLine: ask.command, submittedCommandLine: ask.command },
      askQuestion: decision === 'decline' ? { cancelled: true } : { responses: [{ ...bag(get(ask.body, 'questions', 0)), selectedOptionIds: [String(decision).replace(/^option:/, '')] }] },
    };
    const answer = (Object.hasOwn(answers, ask.kind) ? answers[ask.kind] : undefined) || { confirm: yes };
    try {
      const trajectoryId = ask.trajectoryId || get(await this.ls('GetConversationMetadata', { conversationId: ask.conversationId }), 'trajectoryId');
      await this.ls('HandleCascadeUserInteraction', { cascadeId: ask.conversationId, interaction: { trajectoryId, stepIndex: ask.index, [ask.kind]: answer } });
    } catch (err) { throw Object.assign(new Error(`Antigravity 没有收到这个回答（${lsDetail(err)}）`), { status: lsStatus(err) }); }
    this.asks.delete(id);
  }

  observe(conversationId: string): EngineEvents {
    const emitter = new EngineEvents();
    queueMicrotask(() => this.watchTurn(conversationId, emitter, { file: this.transcriptPath(conversationId) }));
    return emitter;
  }

  // A new chat. In a folder: the language server starts the conversation with that workspace, as
  // the desktop's own new chat does (same source and type as a desktop-made one), and the first
  // message goes in like any other; agentapi cannot name a folder. Without one: agentapi.
  async newConversation({ prompt, title, model, attachments, cwd }: CreateInput): Promise<CreateResult> {
    const reason = this.sendBlockedReason();
    if (reason) throw Object.assign(new Error(reason), { status: 503, notSent: true });
    if (cwd) {
      if (!path.isAbsolute(cwd) || !fs.existsSync(cwd)) throw Object.assign(new Error('这个文件夹不存在，聊天没有新建'), { status: 400, notSent: true });
      // The executor refuses to start without a model ("plan model not specified"), so a
      // cascade the console starts carries one explicitly: the pick the person made, else the
      // first model the desktop offers (verified against the live language server, 2.32.1).
      const selected = model || (await this.getModels())[0]?.id;
      const wanted = selected ? await this.plannerModel(selected) : undefined;
      const config = wanted ? { plannerConfig: { requestedModel: { model: wanted } } } : undefined;
      let started: unknown;
      try { started = await this.ls('StartCascade', { source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT', trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE', workspaceUris: [pathToFileURL(cwd).href], ...(config ? { config } : {}) }); }
      catch (err) { throw Object.assign(new Error(`Antigravity 没有在这个文件夹里新建聊天（${lsDetail(err)}）`), { status: lsStatus(err), notSent: true }); }
      const cascadeId = get(started, 'cascadeId');
      if (!cascadeId) throw Object.assign(new Error('Antigravity 未返回会话 ID'), { notSent: true });
      const id = String(cascadeId);
      this.ownIds.add(id);
      await this.sendUserMessage(id, this.buildAgyPrompt(prompt, attachments), { model: wanted });
      return { id, engine: 'antigravity', started: true, cwd };
    }
    const args = ['new-conversation'];
    if (title) args.push(`--title=${title}`);
    // agentapi names a model by its alias or model id, not by the picker's id.
    if (model) args.push(`--model=${(await this.getModels()).find(item => item.id === model)?.['agentId'] || model}`);
    args.push(String(this.buildAgyPrompt(prompt, attachments)));
    const { data, stdout } = await this.agentapi(args);
    // The id is the one agentapi names as the conversation's. Its answer also repeats the prompt,
    // which can hold other ids (an attached file's stored name is one), so no id is guessed from the text.
    const id = asText(get(data, 'response', 'newConversation', 'conversationId') || get(data, 'response', 'conversationId') || get(data, 'conversationId')
      || stdout.match(/"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i)?.[1] || '');
    if (!id) throw new Error('Antigravity 未返回会话 ID');
    this.ownIds.add(id);
    return { id, engine: 'antigravity', started: true };
  }

  // How the turn after the person's last message ended, from the language server's record:
  // an error the desktop shows, a stop, or done. null: nothing has followed the message yet.
  async turnOutcome(conversationId: string, row: Bag, { failure = '', received = false, requireSettled = false }: {
    failure?: string; received?: boolean; requireSettled?: boolean;
  } = {}): Promise<Outcome | null> {
    try {
      const steps = list(get(await this.ls('GetCascadeTrajectorySteps', { cascadeId: conversationId, stepOffset: Math.max(0, Number(row['last_user_input_step_index']) || 0) }), 'steps'));
      return outcomeOfSteps(steps.slice(1), requireSettled);
    } catch {
      return failure ? { status: 'failed', error: { message: failure } } : received ? { status: 'completed' } : null;
    }
  }

  // Follows one turn: what the agent says and does (from the transcript file, or from the
  // language server when the conversation has no file), and its end. The end needs evidence
  // from Antigravity's own records, and must not depend on the agent having said anything:
  // a turn can end at once with an error (a model the conversation used is gone) and no reply.
  watchTurn(conversationId: string, emitter: EngineEmitter & { once(event: 'interrupt', listener: () => void): unknown }, { file = '', offset = 0, next = 0, baseline = -1 }: { file?: string; offset?: number; next?: number; baseline?: number } = {}): void {
    let stopped = false, received = false, checking = false, polling = false, idleChecks = 0, missing = 0, failure = '';
    let observedInput = -1;
    // `said`: the replies whose record has come; a reply being written is shown until then.
    const pending: string[] = [], said = new Set<string>(), started = Date.now();
    const cleanup = () => { stopped = true; tailer?.close(); clearInterval(checker); clearInterval(poller); this.stopping.delete(conversationId); for (const id of waiting.values()) this.asks.delete(id); if (this.activeWatchers.get(conversationId)?.emitter === emitter) this.activeWatchers.delete(conversationId); };
    const onRecord = (record: unknown) => {
      idleChecks = 0;
      const type = get(record, 'type'), stepIndex = get(record, 'step_index');
      if (type === 'PLANNER_RESPONSE') {
        received = true; failure = '';
        if (get(record, 'thinking')) emitter.emit('delta', { type: 'reasoning', itemId: 'thinking' });
        const reply = str(get(record, 'content'));
        said.add(`message-${stepIndex}`);
        if (reply?.trim()) emitter.emit('item_completed', { item: { type: 'agentMessage', id: `message-${stepIndex}`, text: reply, phase: 'commentary' } });
        for (const [index, tool] of list(get(record, 'tool_calls')).entries()) {
          const id = asText(get(tool, 'id')) || `tool-${stepIndex}-${index}`;
          pending.push(id);
          emitter.emit('delta', { type: 'tool_call', id, name: asText(get(tool, 'name')), input: decodeArgs(get(tool, 'args')) });
          const edited = editedFile(stepOf(tool, id));
          if (edited) emitter.emit('artifact', { path: edited });
        }
      } else if (type === 'GENERIC' && get(record, 'status') !== 'RUNNING' && pending.length) {
        const callId = get(record, 'tool_call_id');
        const at = callId ? pending.findIndex(id => id === callId) : 0;
        if (at >= 0) emitter.emit('delta', { type: 'tool_result', id: pending.splice(at, 1)[0], output: toolOutput(get(record, 'content')), isError: get(record, 'status') === 'ERROR' });
      } else if (type === 'ERROR_MESSAGE') {
        failure = String(get(record, 'content') || get(record, 'error') || '').replace(/^Error:\s*/, '');
      }
    };
    const tailer = file ? tailJsonl(file, offset, onRecord, { onError: err => { cleanup(); emitter.emit('error', errorOf(err)); } }) : null;
    // The language server's steps since the message: the ones that settled (they are the
    // records when there is no file), the ones waiting on the person, which become cards, and a
    // reply still being written, whose text so far is shown until its record has it (`said`).
    const waiting = new Map<number, string>(), writing = new Map<string, string>();
    const poll = async () => {
      if (stopped || polling) return;
      polling = true;
      try {
        const steps = list(get(await this.ls('GetCascadeTrajectorySteps', { cascadeId: conversationId, stepOffset: next }), 'steps'));
        if (stopped) return;
        const { limits, input } = scanLimits(steps, next, observedInput);
        observedInput = input;
        const limit = input > baseline ? limits.get(input) : undefined;
        const open = new Set<number>(); let index = next, settled = true;
        for (const step of steps) {
          const status = stepStatus(step);
          if (settled && SETTLED.has(status)) { if (!file) for (const record of recordsOfStep(step, index)) onRecord(record); next = index + 1; }
          else settled = false;
          if (!SETTLED.has(status) && stepKind(step) === 'PLANNER_RESPONSE' && !said.has(`message-${index}`)) {
            const [record] = recordsOfStep(step, index), id = `message-${index}`, soFar = str(record?.content) || '';
            // Its thinking first, as its record will have it, so the reply is drawn after it.
            if (get(record, 'thinking') && !writing.has(`${id}:thinking`)) { writing.set(`${id}:thinking`, ''); emitter.emit('delta', { type: 'reasoning', itemId: 'thinking' }); }
            if (soFar.trim() && writing.get(id) !== soFar) { writing.set(id, soFar); emitter.emit('item_started', { item: { type: 'agentMessage', id, text: soFar, phase: 'commentary' } }); }
          }
          if (status === 'WAITING' && get(step, 'requestedInteraction')) {
            open.add(index);
            if (!waiting.has(index)) { const ask = this.askOf(conversationId, index, step); if (ask) { waiting.set(index, ask.id); emitter.emit('approval', ask); } }
          }
          index++;
        }
        for (const [at, id] of waiting) if (!open.has(at)) { waiting.delete(at); this.asks.delete(id); emitter.emit('approval_resolved', { id }); }
        if (limit) {
          cleanup();
          emitter.emit('completed', { turn: { status: 'failed', error: { message: asText(limit.content) } } });
        }
      } catch {} finally { polling = false; }
    };
    // Often enough for a reply being written to read as it grows.
    const poller = setInterval(poll, Math.min(this.watchMs, REPLY_POLL_MS));
    poller.unref?.();
    const checker = setInterval(async () => {
      if (stopped || checking || Date.now() - started < this.settleMs) return;
      checking = true;
      try {
        const row = this.row(conversationId);
        const idle = !!row && Number(row['not_fully_idle']) === 0;
        if (TRACE) console.error(`[agy watch] ${conversationId.slice(0, 8)} check: row=${!!row} idle=${idle} received=${received} elapsed=${Date.now() - started}ms`);
        if (!row) {
          // Antigravity has no record of this conversation (never created, or deleted there):
          // nothing can follow the message, so the turn is not left running forever.
          idleChecks = 0;
          if (!received && ++missing >= 3 && Date.now() - started > this.giveUpMs) { cleanup(); emitter.emit('error', new Error('Antigravity 的记录里没有这个聊天，这一轮没有开始')); }
          return;
        }
        missing = 0;
        if (!idle) { idleChecks = 0; return; }
        if (++idleChecks < 2) return;
        const accepted = received || Number(row['last_user_input_step_index']) > baseline;
        const outcome = accepted ? await this.turnOutcome(conversationId, row, { failure, received }) : null;
        if (stopped) return;
        if (TRACE) console.error(`[agy watch] ${conversationId.slice(0, 8)} outcome: accepted=${accepted} outcome=${JSON.stringify(outcome)} failure=${JSON.stringify(failure)}`);
        if (!outcome) {
          // Idle with nothing recorded after the message: give Antigravity time, then say so.
          if (Date.now() - started > this.giveUpMs) { cleanup(); emitter.emit('error', new Error('Antigravity 没有开始这一轮：它的记录里没有这条消息的回应')); }
          return;
        }
        tailer?.read(); await poll();
        const asked = this.stopping.has(conversationId);
        cleanup();
        emitter.emit('completed', { turn: asked && outcome.status === 'completed' ? { status: 'interrupted' } : outcome });
      } catch (err) { cleanup(); emitter.emit('error', errorOf(err)); }
      finally { checking = false; }
    }, this.watchMs);
    checker.unref?.();
    emitter.once('interrupt', cleanup);
    this.activeWatchers.set(conversationId, { cleanup, emitter });
    tailer?.read(); void poll();
  }
  dispose(): void { for (const watcher of this.activeWatchers.values()) watcher.cleanup(); this.activeWatchers.clear(); }
}
export { AntigravityBridge, quotaOf, mergeTranscript, recordsOfStep };
