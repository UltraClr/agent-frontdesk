import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CreateInput, CreateResult, DesktopSettings, History, Project, SendInput, SessionCandidate, UnifiedMessage, Usage, UsageWindow } from '../shared/contract.js';
import type { NativePendingRequest } from '../shared/inbox.js';
import { failure, get, list, bag, str } from '../shared/guards.js';
import { appPlaces, firstExisting } from './services/app-assets.js';
import { openLink } from './services/desktop-places.js';
import { EngineEvents, UnifiedSession, UnifiedStep, UnifiedTurn, assignPhases } from './types.js';
import { GrokDesktop, NOT_TRUSTED } from './grok-desktop.js';

const ENGINE = 'grok';
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SETTINGS_BLOCK = 'Grok Bot 桌面版没有可改的模型、推理强度或权限菜单，这次没有发送';
const DEEP_LINK = (id: string) => `grokbot://app/v1/agent?id=${encodeURIComponent(id)}`;

export function grokUserData(home = os.homedir(), platform = process.platform): string {
  if (platform === 'darwin') return path.join(home, 'Library/Application Support/Grok Bot');
  if (platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'Grok Bot');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Grok Bot');
}

const existingPath = (paths: Array<string | undefined>, fallback = '') => firstExisting(paths).where || fallback;

export function grokDefaultApp(platform = process.platform): string {
  if (platform === 'darwin') return '/Applications/Grok Bot.app';
  if (platform === 'win32') {
    return existingPath([
      path.join(process.env.LOCALAPPDATA || '', 'Programs/Grok Bot/Grok Bot.exe'),
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Grok Bot/Grok Bot.exe'),
    ], path.join(process.env.LOCALAPPDATA || '', 'Programs/Grok Bot/Grok Bot.exe'));
  }
  return '';
}

export function grokAppIcon(app?: string): string {
  const root = app || grokDefaultApp();
  if (!root) return '';
  if (root.endsWith('.app')) {
    return existingPath([
      path.join(root, 'Contents/Resources/icon.icns'),
      path.join(root, 'Contents/Resources/AppIcon.icns'),
      path.join(root, 'Contents/Resources/electron.icns'),
    ], path.join(root, 'Contents/Resources/icon.icns'));
  }
  return existingPath([path.join(path.dirname(root), 'icon.png'), root]);
}

export function grokAppPlaces(app?: string): string[] {
  const root = app || grokDefaultApp();
  if (!root) return [];
  if (root.endsWith('.app')) return appPlaces(path.join(root, 'Contents/Resources/app.asar'));
  return [root];
}

// RFC 4648 base32, no padding, as Grok Bot names its persistence files.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function encodeBlobKey(key: string): string {
  const bytes = Buffer.from(key, 'utf8');
  let bits = 0, acc = 0, out = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += B32[(acc << (5 - bits)) & 31];
  return out.toLowerCase() + '.blob';
}
export function decodeBlobName(name: string): string | null {
  const stem = name.replace(/\.blob$/i, '').toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]+$/.test(stem)) return null;
  let bits = 0, acc = 0;
  const bytes: number[] = [];
  for (const ch of stem) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bytes.push((acc >> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  try { return Buffer.from(bytes).toString('utf8'); } catch { return null; }
}

const unavailable = (message: string, status = 409) => failure(message, { status, notSent: true });
const invalid = (id: string) => unavailable(`未知的 Grok Bot 会话：${id}`, 404);

type BlobFile = { key: string; file: string; mtimeMs: number; value: unknown; schemaVersion: number };
type RosterRow = {
  id: string; name?: string; lastActivityAt?: number; lastViewedAt?: number;
  unreadCount?: number; awaitingUserResponse?: unknown; isHiddenFromSidebar?: boolean;
  isRemovedFromSidebar?: boolean;
};

function readJsonFile(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function unwrapBlob(raw: unknown): unknown {
  const rec = asRecord(raw);
  return rec && 'value' in rec ? rec.value : raw;
}

function copyTurns(turns: UnifiedTurn[]): UnifiedTurn[] {
  return turns.map(turn => Object.assign(Object.create(Object.getPrototypeOf(turn)) as UnifiedTurn, turn, {
    messages: turn.messages.map(message => ({ ...message })),
    steps: turn.steps.map(step => ({ ...step })),
    timeline: turn.timeline.map(entry => ({ ...entry })),
    artifacts: turn.artifacts.map(artifact => ({ ...artifact })),
    userImages: turn.userImages.map(image => ({ ...image })),
    approvals: turn.approvals?.map(item => ({ ...item, decisions: [...item.decisions], questions: item.questions?.map(q => ({ ...q, options: q.options.map(o => ({ ...o })) })) })),
  }));
}

function processAlive(pid: number | undefined | null): boolean {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function optionText(decision: unknown): string | null {
  if (decision == null) return null;
  if (typeof decision === 'string') {
    const t = decision.trim();
    if (!t || /^skip$/i.test(t)) return null;
    return t;
  }
  const rec = asRecord(decision);
  if (!rec) return null;
  if (rec.skipped || rec.skip || rec.action === 'skip') return null;
  const picked = rec.option ?? rec.label ?? rec.value ?? rec.id ?? rec.answer ?? rec.text;
  if (typeof picked === 'string' && picked.trim()) return picked.trim();
  if (Array.isArray(rec.selected) && rec.selected[0] != null) return String(rec.selected[0]);
  return null;
}

export class GrokBridge {
  readonly home: string;
  readonly persistence: string;
  private desktop: GrokDesktop | null = null;
  private parsed = new Map<string, { file: string; size: number; mtimeMs: number; turns: UnifiedTurn[]; streaming: boolean }>();
  // Each blob as last parsed, by its file and version. list() and read() look the directory up
  // once per session (and the helpers poll it), so without this every lookup re-read and
  // re-parsed the whole directory: 100+ ms of blocked server per call, growing with the history.
  private blobCache = new Map<string, { size: number; mtimeMs: number; value: unknown }>();
  private watchers = new Map<string, fs.FSWatcher>();
  private dirWatcher: fs.FSWatcher | null = null;
  private dirListeners = new Set<() => void>();

  constructor(options: { home?: string; app?: string } = {}) {
    this.home = options.home || grokUserData();
    this.persistence = path.join(this.home, 'sand-client-persistence');
  }

  get available(): boolean { return fs.existsSync(this.persistence) || fs.existsSync(path.join(this.home, 'desktop-status.json')); }

  private helper(): GrokDesktop {
    return this.desktop ||= new GrokDesktop();
  }

  dispose(): void {
    for (const watcher of this.watchers.values()) try { watcher.close(); } catch { /* ignore */ }
    this.watchers.clear();
    this.dirWatcher?.close();
    this.dirWatcher = null;
    this.dirListeners.clear();
    this.blobCache.clear();
    this.desktop = null;
  }

  private blobs(): BlobFile[] {
    if (!fs.existsSync(this.persistence)) return [];
    const out: BlobFile[] = [];
    for (const name of fs.readdirSync(this.persistence)) {
      if (!name.endsWith('.blob')) continue;
      const key = decodeBlobName(name);
      if (!key) continue;
      const file = path.join(this.persistence, name);
      let st: fs.Stats;
      try { st = fs.statSync(file); } catch { continue; }
      // Parsed once per version of the file (size and mtime): an unchanged blob costs a stat.
      let cached = this.blobCache.get(file);
      if (!cached || cached.size !== st.size || cached.mtimeMs !== st.mtimeMs) {
        cached = { size: st.size, mtimeMs: st.mtimeMs, value: readJsonFile(file) };
        if (this.blobCache.size > 512) this.blobCache.clear();
        this.blobCache.set(file, cached);
      }
      out.push({ key, file, mtimeMs: st.mtimeMs, value: unwrapBlob(cached.value), schemaVersion: Number(get(cached.value, 'schemaVersion') || 0) });
    }
    return out;
  }

  private accountNeedles(account: string): string[] {
    const raw = `.account.${account}.`;
    const encoded = `.account.${encodeURIComponent(account)}.`;
    return encoded === raw ? [raw] : [encoded, raw];
  }

  private blob(suffix: string, account?: string | null): BlobFile | undefined {
    const hay = this.blobs();
    if (account) {
      const needles = this.accountNeedles(account);
      const found = hay.find(item => item.key.endsWith(suffix) && needles.some(needle => item.key.includes(needle)));
      if (found) return found;
    }
    return hay.find(item => item.key.endsWith(suffix) && (suffix.startsWith('client-meta') || !account));
  }

  private activeAccount(): string | null {
    const slot = this.blobs().find(item => item.key.endsWith('client-meta.account-slot'));
    const value = slot?.value;
    return typeof value === 'string' && value ? value : null;
  }

  private desktopStatus(): { pid?: number; signedIn?: boolean; appVersion?: string } {
    const raw = asRecord(readJsonFile(path.join(this.home, 'desktop-status.json'))) || {};
    return { pid: Number(raw.pid) || undefined, signedIn: raw.signedIn === true, appVersion: str(raw.appVersion) || undefined };
  }

  private appRunning(): boolean { return processAlive(this.desktopStatus().pid); }

  private lastAgent(account: string | null): string | null {
    const blob = this.blob('selection.last-agent', account);
    const id = str(get(blob?.value, 'agentId'));
    return id && AGENT_ID.test(id) ? id : null;
  }

  private pinnedIds(account: string | null): string[] {
    const blob = this.blob('ui-agent-refs', account);
    return list(get(blob?.value, 'pinnedAgentIds')).flatMap(item => {
      const id = str(item);
      return id && AGENT_ID.test(id) ? [id] : [];
    });
  }

  private rosterRows(account: string | null): RosterRow[] {
    const blob = this.blob('roster.last-roster', account);
    return list(get(blob?.value, 'rows')).flatMap(row => {
      const id = str(get(row, 'id'));
      if (!id || !AGENT_ID.test(id)) return [];
      if (get(row, 'isRemovedFromSidebar') === true) return [];
      return [{
        id,
        name: str(get(row, 'name')) || undefined,
        lastActivityAt: Number(get(row, 'lastActivityAt')) || undefined,
        lastViewedAt: Number(get(row, 'lastViewedAt')) || undefined,
        unreadCount: Number(get(row, 'unreadCount')) || 0,
        awaitingUserResponse: get(row, 'awaitingUserResponse'),
        isHiddenFromSidebar: get(row, 'isHiddenFromSidebar') === true,
        isRemovedFromSidebar: get(row, 'isRemovedFromSidebar') === true,
      }];
    });
  }

  private replica(account: string | null, id: string): BlobFile | undefined {
    if (!account) return undefined;
    const suffix = `transcript.replicas.${id}`;
    const needles = this.accountNeedles(account);
    return this.blobs().find(item => item.key.endsWith(suffix) && needles.some(needle => item.key.includes(needle)));
  }

  private entries(account: string | null, id: string): unknown[] {
    const blob = this.replica(account, id);
    return list(get(blob?.value, 'entries'));
  }

  private historyOf(id: string, account: string | null): { turns: UnifiedTurn[]; streaming: boolean; file?: string; size: number; mtimeMs: number } {
    const replica = this.replica(account, id);
    let st: fs.Stats | undefined;
    try { if (replica) st = fs.statSync(replica.file); } catch { /* ignore */ }
    const cached = this.parsed.get(id);
    if (cached && replica && cached.file === replica.file && cached.size === (st?.size || 0) && cached.mtimeMs === (st?.mtimeMs || 0)) {
      return { turns: copyTurns(cached.turns), streaming: cached.streaming, file: replica.file, size: cached.size, mtimeMs: cached.mtimeMs };
    }
    const parsed = parseTranscript(this.entries(account, id));
    if (replica && st) this.parsed.set(id, { file: replica.file, size: st.size, mtimeMs: st.mtimeMs, turns: parsed.turns, streaming: parsed.streaming });
    if (this.parsed.size > 8) {
      const first = this.parsed.keys().next().value;
      if (first) this.parsed.delete(first);
    }
    return { ...parsed, turns: copyTurns(parsed.turns), file: replica?.file, size: st?.size || 0, mtimeMs: st?.mtimeMs || 0 };
  }

  private sessionOf(row: RosterRow, account: string | null, lastAgent: string | null, pinned: string[]): UnifiedSession {
    const history = this.historyOf(row.id, account);
    const running = history.streaming;
    const last = history.turns.at(-1);
    const waiting = row.awaitingUserResponse ? 'input' as const : last?.approvals?.length ? 'input' as const : undefined;
    const recent = (last?.messages || []).filter(message => message.text).slice(-3).map(message => ({
      id: message.id, preview: message.text.slice(0, 200), phase: message.phase, at: message.at || last?.timestamp || row.lastActivityAt || 0,
    }));
    const pinnedRank = pinned.indexOf(row.id);
    return new UnifiedSession({
      id: row.id,
      engine: ENGINE,
      title: row.name || 'Untitled',
      updatedAt: row.lastActivityAt || last?.timestamp || 0,
      cwd: '',
      status: running ? 'busy' : 'idle',
      isDesktopActive: this.appRunning() && lastAgent === row.id,
      sendBlocked: '',
      metadata: {
        waitingFor: waiting,
        pinnedRank: pinnedRank >= 0 ? pinnedRank : undefined,
        group: null,
        recentMessages: recent.length ? recent : undefined,
        latestTurn: last ? { id: last.id, status: last.status, completedAt: last.completedAt, statusEvidence: last.statusEvidence } : null,
        attention: row.unreadCount ? `${row.unreadCount}` : undefined,
      },
    });
  }

  async status() {
    const checked = await this.helperStatus();
    const running = this.appRunning(), signedIn = this.desktopStatus().signedIn;
    // Connected means a message typed here can go out now: the app is running and signed in, and
    // the driver can work its window. Whatever is off is named, so the console can say why.
    const error = !running ? 'Grok Bot 桌面版没有在运行' : !signedIn ? 'Grok Bot 桌面版还没有登录' : checked.error;
    return { connected: !error, error, running, signedIn, ...checked };
  }

  private async helperStatus(): Promise<{ checked?: boolean; stale?: string[]; error?: string }> {
    try {
      if (!this.desktop && process.env.GROK_SKIP_HELPER === '1') return {};
      // The shared driver's own check: whether it can work the window at all (compiled, trusted
      // by Accessibility, app up). Its verdict has `available` and `reason`, not `error`.
      const state = await this.helper().check().catch(() => null);
      if (!state) return {};
      return { checked: true, ...(state.available ? {} : { error: state.reason }) };
    } catch {
      return {};
    }
  }

  async usage(): Promise<Usage> {
    const account = this.activeAccount();
    const blob = this.blob('weekly-usage.cache', account);
    const reading = get(blob?.value, 'reading') || blob?.value;
    const usage = get(reading, 'usage') || reading;
    if (!asRecord(usage)) return { available: false, reason: 'Grok Bot 桌面版还没有用量记录' };
    const percent = Number(get(usage, 'percentUsed'));
    const resetsAt = Number(get(usage, 'nextResetMs'));
    const plan = str(get(usage, 'grokPlanLabel')) || null;
    const windows: UsageWindow[] = [];
    if (Number.isFinite(percent)) {
      windows.push({
        id: 'weekly',
        label: 'Weekly',
        usedPercent: percent <= 1 ? percent * 100 : percent,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
      });
    }
    const onDemand = asRecord(get(usage, 'onDemand'));
    if (onDemand) {
      const used = Number(onDemand.usedCents);
      const limit = Number(onDemand.limitCents);
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
        windows.push({ id: 'on-demand', label: 'On demand', usedPercent: (used / limit) * 100 });
      }
    }
    return { available: windows.length > 0, windows, plan };
  }

  async list(): Promise<UnifiedSession[]> {
    const account = this.activeAccount();
    const last = this.lastAgent(account);
    const pinned = this.pinnedIds(account);
    return this.rosterRows(account).filter(row => !row.isHiddenFromSidebar).map(row => this.sessionOf(row, account, last, pinned));
  }

  async projects(): Promise<Project[]> {
    const account = this.activeAccount();
    const blob = this.blob('sidebar.last-sections', account);
    return list(get(blob?.value, 'sections')).flatMap((section, index) => {
      const id = str(get(section, 'id')) || str(get(section, 'sectionId'));
      const name = str(get(section, 'name')) || str(get(section, 'title'));
      if (!id || !name) return [];
      return [{ id, name, cwd: '', pinned: get(section, 'pinned') === true || index === 0 && get(section, 'pinned') == null ? false : get(section, 'pinned') === true }];
    });
  }

  async listWaiting(): Promise<NativePendingRequest[]> {
    const sessions = await this.list();
    return sessions.flatMap(session => {
      if (session.metadata.waitingFor !== 'input') return [];
      return [{ sessionId: session.id, kind: 'input' as const, sessionTitle: session.title, title: '等待回答', since: Number(session.updatedAt) || undefined }];
    });
  }

  async catalog(_cwd?: string): Promise<SessionCandidate[]> {
    return (await this.list()).map(session => ({
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      updatedAt: session.updatedAt,
    }));
  }

  async read(id: string): Promise<History> {
    if (!AGENT_ID.test(id)) throw invalid(id);
    const account = this.activeAccount();
    const row = this.rosterRows(account).find(item => item.id === id);
    if (!row && !this.replica(account, id)) throw invalid(id);
    const last = this.lastAgent(account);
    const pinned = this.pinnedIds(account);
    const session = row
      ? this.sessionOf(row, account, last, pinned)
      : new UnifiedSession({ id, engine: ENGINE, title: 'Untitled', cwd: '', status: this.historyOf(id, account).streaming ? 'busy' : 'idle' });
    const { turns } = this.historyOf(id, account);
    return { session, turns };
  }

  async show(id: string): Promise<void> {
    if (!AGENT_ID.test(id)) throw invalid(id);
    await openLink(DEEP_LINK(id), { foreground: true });
  }

  watchSession(id: string, changed: () => void): () => void {
    if (!AGENT_ID.test(id)) return () => undefined;
    let timer: NodeJS.Timeout | undefined;
    const fire = () => { clearTimeout(timer); timer = setTimeout(changed, 80); };
    try {
      const file = this.replica(this.activeAccount(), id)?.file;
      if (file && fs.existsSync(file)) {
        const watcher = fs.watch(file, fire);
        return () => { clearTimeout(timer); try { watcher.close(); } catch { /* ignore */ } };
      }
    } catch { /* ignore */ }
    this.watchDir(fire);
    return () => { clearTimeout(timer); this.dirListeners.delete(fire); };
  }

  private watchDir(listener: () => void): void {
    this.dirListeners.add(listener);
    if (this.dirWatcher || !fs.existsSync(this.persistence)) return;
    try {
      this.dirWatcher = fs.watch(this.persistence, () => {
        for (const fn of this.dirListeners) fn();
      });
    } catch { /* ignore */ }
  }

  observe(id: string): EngineEvents {
    const emitter = new EngineEvents();
    let stopped = false;
    const stop = this.watchSession(id, async () => {
      if (stopped) return;
      try {
        const { turns, streaming } = this.historyOf(id, this.activeAccount());
        const last = turns.at(-1);
        if (last) emitter.turnId = last.id;
        if (last && !streaming && last.status !== 'running') {
          stopped = true;
          stop();
          emitter.emit('completed', { reply: last.assistantReply, turn: { status: String(last.status) } });
        }
      } catch (error) {
        stopped = true;
        stop();
        emitter.emit('error', error as Error);
      }
    });
    emitter.on('interrupt', () => { stopped = true; stop(); });
    return emitter;
  }

  private requestedSettings(input: SendInput | CreateInput): DesktopSettings | undefined {
    const settings: DesktopSettings = {};
    if (input.model) settings.model = input.model;
    if (input.reasoningEffort) settings.effort = input.reasoningEffort;
    if (input.permissionMode) settings.permissionMode = input.permissionMode;
    return settings.model || settings.effort || settings.permissionMode ? settings : undefined;
  }

  private rejectSettings(input: SendInput | CreateInput): void {
    if (this.requestedSettings(input)) throw unavailable(SETTINGS_BLOCK);
  }

  private sessionRef(id: string): { title: string; localId: string } {
    const account = this.activeAccount();
    const row = this.rosterRows(account).find(item => item.id === id);
    return { title: row?.name || id, localId: id };
  }

  async sendBlockedReason(_id?: string | null): Promise<string | undefined> {
    // Why nothing can go out now, as the other desktop engines say it: the app closed, signed
    // out, or the driver not trusted. Nothing means the composer may send.
    return (await this.status()).error;
  }

  private async afterHelper(id: string, started: { turns: number; lastId?: string }, prompt: string, timeout = 20000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      this.parsed.delete(id);
      const { turns } = this.historyOf(id, this.activeAccount());
      const last = turns.at(-1);
      const appeared = turns.length > started.turns || (last && last.id !== started.lastId && last.userPrompt === prompt)
        || turns.some(turn => turn.userPrompt === prompt && turn.id !== started.lastId);
      if (appeared) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const elsewhere = (await this.list()).filter(session => {
      if (session.id === id) return false;
      return this.historyOf(session.id, this.activeAccount()).turns.some(turn => turn.userPrompt === prompt);
    }).length;
    throw unavailable(elsewhere
      ? 'Grok Bot 桌面版没有把这条消息记进目标会话（它可能进了别的已打开的聊天）'
      : 'Grok Bot 桌面版没有收到这条消息');
  }

  send(id: string, input: SendInput): EngineEvents {
    if (!AGENT_ID.test(id)) throw invalid(id);
    this.rejectSettings(input);
    const account = this.activeAccount();
    const started = this.historyOf(id, account);
    const emitter = new EngineEvents();
    const before = { turns: started.turns.length, lastId: started.turns.at(-1)?.id };
    queueMicrotask(async () => {
      try {
        const result = await this.helper().send(this.sessionRef(id), input.prompt);
        if (!result?.ok) {
          const error = str(get(result, 'error')) || '没能在 Grok Bot 桌面版里发送';
          const code = str(get(result, 'code'));
          throw failure(error, { status: 409, notSent: true, code });
        }
        await this.afterHelper(id, before, input.prompt);
        // A turn that runs in the desktop is handed to the run service: it reads the desktop's
        // record every two seconds and reports how the turn ended (the hand-off DSH makes too).
        // Without it the run stayed "running" here until the half-hour timeout, which locked the
        // chat against its next message and left a Stop button that had nothing to stop.
        const follow = () => emitter.emit('warning', { message: '正在确认 Grok Bot 的执行结果', awaitingEnd: true });
        const deadline = Date.now() + 15000;
        while (true) {
          const latest = this.historyOf(id, this.activeAccount());
          const last = latest.turns.at(-1);
          emitter.turnId = last?.id;
          if (latest.streaming || last?.status === 'running') { follow(); break; }
          if (last?.userPrompt === input.prompt && (last.assistantReply || last.approvals?.length)) {
            emitter.emit('completed', { reply: last.assistantReply, turn: { status: String(last.status || 'completed') } });
            break;
          }
          if (Date.now() >= deadline) { follow(); break; }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      } catch (error) {
        emitter.emit('error', error as Error);
      }
    });
    return emitter;
  }

  async steer(id: string, input: SendInput): Promise<{ shown?: boolean } | void> {
    if (!AGENT_ID.test(id)) throw invalid(id);
    this.rejectSettings(input);
    const result = await this.helper().steer(this.sessionRef(id), input.prompt);
    if (!result?.ok) {
      const error = str(get(result, 'error')) || '没能在运行中的这一轮插话';
      const code = str(get(result, 'code'));
      throw failure(error, { status: 409, notSent: true, fallback: code === 'no_steer' || code === 'no_send' ? 'queue' : undefined, code });
    }
    await this.afterHelper(id, { turns: this.historyOf(id, this.activeAccount()).turns.length, lastId: this.historyOf(id, this.activeAccount()).turns.at(-1)?.id }, input.prompt);
  }

  async interrupt(id: string): Promise<void> {
    if (!AGENT_ID.test(id)) throw invalid(id);
    const result = await this.helper().stop(this.sessionRef(id));
    if (!result?.ok) throw failure(str(get(result, 'error')) || '没能按下 Grok Bot 桌面版的停止按钮', { status: 409 });
  }

  async decideNative(sessionId: string, id: string, decision: unknown): Promise<void> {
    if (!AGENT_ID.test(sessionId)) throw invalid(sessionId);
    const history = this.historyOf(sessionId, this.activeAccount());
    const card = [...history.turns].reverse().find(turn => turn.approvals?.length)?.approvals?.[0];
    // The card answered is the one asked about: a click on a card that is no longer the pending
    // one must not land on whatever card is pending now.
    if (!card || card.id !== id) throw failure('审批不存在或已失效', { status: 409 });
    const question = card.title || card.questions?.[0]?.prompt || '';
    const option = optionText(decision);
    const result = await this.helper().answer(this.sessionRef(sessionId), question, option);
    if (!result?.ok) throw failure(str(get(result, 'error')) || '没能回答 Grok Bot 桌面版里的卡片', { status: 409 });
  }

  async create(input: CreateInput): Promise<CreateResult> {
    this.rejectSettings(input);
    const prompt = input.prompt || input.nativeCreationMarker || '';
    if (!prompt) throw unavailable('新建聊天需要第一条消息');
    const before = new Set((await this.list()).map(item => item.id));
    const result = await this.helper().create('', prompt, undefined, input.expect || []);
    if (!result?.ok) throw failure(str(get(result, 'error')) || '没能在 Grok Bot 桌面版里新建聊天', { status: 409, notSent: true });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      this.parsed.clear();
      const sessions = await this.list();
      const created = sessions.find(item => !before.has(item.id));
      if (created) return { id: created.id, started: true };
      const marked = sessions.find(item => this.historyOf(item.id, this.activeAccount()).turns.some(turn => turn.userPrompt === prompt));
      if (marked) return { id: marked.id, started: true };
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw unavailable('Grok Bot 桌面版里没有出现新的聊天');
  }
}

function parseTranscript(entries: unknown[]): { turns: UnifiedTurn[]; streaming: boolean } {
  const turns: UnifiedTurn[] = [];
  let current: UnifiedTurn | null = null;
  let streaming = false;
  const begin = (id: string, prompt: string, at: number | string, images: UnifiedTurn['userImages'] = []): UnifiedTurn => {
    if (current && current.status === 'running' && !current.assistantReply) {
      current.status = 'completed';
      current.completedAt = at;
    }
    const turn = new UnifiedTurn({ id, userPrompt: prompt, timestamp: at, status: 'running', statusEvidence: 'message.isStreaming', completedAt: null, userImages: images });
    turns.push(turn);
    current = turn;
    return turn;
  };
  for (const entry of entries) {
    const kind = str(get(entry, 'kind'));
    const id = str(get(entry, 'id')) || str(get(entry, 'requestId')) || '';
    const at = Number(get(entry, 'timestampMs')) || str(get(entry, 'timestampMs')) || 0;
    if (kind === 'message' && str(get(entry, 'role')) === 'user') {
      current = begin(id, str(get(entry, 'content')) || str(get(entry, 'richText')) || '', at);
      continue;
    }
    if (kind === 'user-attachment') {
      const file = str(get(entry, 'file_name')) || str(get(entry, 'filename')) || 'attachment';
      if (current) current.userImages.push({ url: '', alt: file });
      continue;
    }
    if (!current && kind === 'message' && str(get(entry, 'role')) === 'assistant') {
      current = begin(id, '', at);
    }
    if (!current) {
      if (kind === 'send-message') current = begin(id, '', at);
      else continue;
    }
    if (!current) continue;
    const turn: UnifiedTurn = current;
    if (kind === 'message' && str(get(entry, 'role')) === 'assistant') {
      const text = str(get(entry, 'content')) || str(get(entry, 'richText')) || '';
      const isStreaming = get(entry, 'isStreaming') === true;
      if (isStreaming) { turn.status = 'running'; turn.completedAt = null; streaming = true; }
      else { turn.status = 'completed'; turn.completedAt = at; }
      turn.statusEvidence = 'message.isStreaming';
      pushMessage(turn, id, text, isStreaming, at);
      continue;
    }
    if (kind === 'send-message') {
      const message = get(entry, 'message') ?? entry;
      const type = str(get(message, 'type'));
      if (type === 'widget') {
        const widget = asRecord(get(message, 'widget')) || asRecord(message) || {};
        const skipped = get(entry, 'widgetSkipped') === true;
        if (!skipped) {
          const prompt = str(widget.prompt) || '';
          const options = list(widget.options).map(option => ({
            label: str(get(option, 'label')) || str(get(option, 'value')) || '',
            description: str(get(option, 'description')) || '',
          })).filter(option => option.label);
          turn.approvals = [{
            id,
            title: prompt,
            detail: '',
            kind: 'input',
            decisions: options.map(option => option.label),
            questions: [{ id, prompt, options, freeform: widget.allowCustom === true }],
          }];
        }
        continue;
      }
      if (type === 'text' || !type) {
        const text = str(get(message, 'content')) || '';
        pushMessage(turn, id, text, false, at);
        turn.status = 'completed';
        turn.completedAt = at;
        continue;
      }
      if (type === 'attachment') {
        const name = str(get(message, 'file_name')) || str(get(message, 'alt')) || 'attachment';
        turn.artifacts.push({ id, title: name, kind: 'attachment', path: str(get(message, 'source_path')) || undefined });
        continue;
      }
      if (type && type !== 'text') {
        turn.steps.push(new UnifiedStep({
          id, type: type === 'local-tool-permission' ? 'notice' : 'info', name: type,
          title: type, detail: '', output: '', status: 'completed',
        }));
        turn.timeline.push({ kind: 'activity', id });
        continue;
      }
    }
    if (kind === 'event') {
      const ev = asRecord(get(entry, 'event')) || {};
      const title = [str(ev.type), str(ev.action)].filter(Boolean).join(' ') || 'event';
      turn.steps.push(new UnifiedStep({ id, type: 'info', name: str(ev.type) || 'event', title, detail: str(ev.automationName) || '', output: '', status: 'completed' }));
      turn.timeline.push({ kind: 'activity', id });
      continue;
    }
    if (kind === 'notice') {
      const text = str(get(entry, 'text')) || 'notice';
      turn.steps.push(new UnifiedStep({ id, type: 'notice', name: 'notice', title: text, detail: text, output: '', status: 'completed' }));
      turn.timeline.push({ kind: 'activity', id });
    }
  }
  for (const turn of turns) assignPhases(turn);
  const last = turns.at(-1);
  if (last && last.status === 'running') {
    if (last.assistantReply || last.approvals?.length) {
      if (!streaming) {
        last.status = 'completed';
        if (!last.completedAt) last.completedAt = last.timestamp;
      }
    } else {
      const age = Date.now() - Number(last.timestamp || 0);
      if (!Number.isFinite(age) || age > 5 * 60_000) last.status = 'completed';
      else streaming = true;
    }
  }
  return { turns, streaming };
}

function pushMessage(turn: UnifiedTurn, id: string, text: string, streaming: boolean, at: number | string): void {
  if (!text && !streaming) return;
  const message: UnifiedMessage = { id, text, status: streaming ? 'streaming' : 'completed', at };
  turn.messages.push(message);
  turn.timeline.push({ kind: 'message', id });
  if (text) turn.assistantReply = text;
}

export { SETTINGS_BLOCK, DEEP_LINK, parseTranscript };
