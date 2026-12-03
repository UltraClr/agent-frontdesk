import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import compression from 'compression';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { ensureCertificate } from './services/tls.js';
import { ROOT, PUBLIC } from './paths.js';
import { admitsRequest, lanBindWarning, loadConfig, presentedToken, queueFileFor, tokenCookie, tokenMatches } from './config.js';
import { PluginHost } from './core/plugin-host.js';
import { SettingsStore } from './core/settings-store.js';
import { AgentLooks, AVATAR_MAX_BYTES } from './core/agent-looks.js';
import { EventHub } from './core/event-hub.js';
import { RunService, QUEUE_CAP } from './core/run-service.js';
import { ActivityFeed } from './services/activity-feed.js';
import { Inbox } from './services/inbox.js';
import { UsageService } from './services/usage-service.js';
import { SessionObserver } from './services/session-observer.js';
import { Groups } from './services/groups.js';
import { Coordinator } from './services/coordinator.js';
import { Weixin, weixinFile } from './services/weixin.js';
import type { WeixinApi } from './services/weixin-api.js';
import { DictationService } from './services/dictation.js';
import { presentHistory } from './core/presentation.js';
import { AttachmentStore, ATTACHMENTS_ONLY_PROMPT, isUploadError } from './core/attachments.js';
import { previewFile, resolveFile } from './services/file-preview.js';
import { TranscriptStore } from './services/transcript-export.js';
import { revealFile, fileManager } from './services/reveal.js';
import { markTyping } from './core/desktop-automation.js';
import { arr, errorField, get, list, messageOf, str } from '../shared/guards.js';
import { sameTurn } from '../shared/turn-match.js';
import type { BridgeConfig, CreateInput, EnginesResponse, CreateResult, DesktopSettings, Engine, NewControl, SendInput, SessionMetadata, UnifiedSession, WrapUpCard } from '../shared/contract.js';

// The engine a route's :engine names, found once by app.param (express keeps it on the request).
declare module 'express-serve-static-core' { interface Request { engine?: Engine } }
const engineOf = (req: Request): Engine => { if (!req.engine) throw Object.assign(new Error('Unknown engine'), { status: 404 }); return req.engine; };
// What a caught value says, without assuming it is an Error: its status (else `fallback`) and message.
const statusOf = (err: unknown, fallback = 500): number => Number(errorField(err, 'status')) || fallback;
/** A chat just created here, listed until its engine lists it. */
type Draft = CreateResult & { engine: string; cwd: string; title: string; updatedAt: string; metadata?: SessionMetadata };
export interface AppOptions { config?: BridgeConfig; host?: PluginHost; hub?: EventHub; weixin?: { file: string; api: WeixinApi; interval?: number } }

async function createApp({ config = loadConfig(), host: given, hub = new EventHub(), weixin: channel }: AppOptions = {}) {
  const host = given || new PluginHost({ config });
  // Which agents are on: the person's choice (settings), else whether the agent's desktop app is
  // on this machine. A host handed in with its engines already registered keeps exactly those.
  const settings = new SettingsStore(config.settingsFile);
  // The names, order and faces the person gave the agents; their pictures sit beside the settings file.
  const looks = new AgentLooks(settings, config.settingsFile ? path.join(path.dirname(config.settingsFile), '.frontdesk-avatars') : '');
  if (!host.engines.size && !host.plugins.size) await host.discover(config.pluginDir);
  const closed = config.closedAgents === true || settings.closedAgents();
  await host.start(id => settings.agent(id), { closed });
  // The send queue sits beside the settings file this instance was given (or where BRIDGE_QUEUE_FILE names).
  const runs = new RunService(host, hub, { queueFile: config.queueFile ?? queueFileFor(config.settingsFile) });
  const coordinator = new Coordinator(host, runs, { profile: config.coordinatorProfile });
  const weixin = new Weixin(host, coordinator, runs, channel?.file || weixinFile(config.settingsFile, config.coordinatorProfile), channel?.api, channel?.interval);
  const drafts = new Map<string, Draft>();
  const activity = new ActivityFeed(host, hub, runs);
  const usage = new UsageService(host);
  const streams = new Set<Response>();
  // The pages following the overview (told when the agents change), and each engine's open chat streams.
  const overviews = new Set<Response>(), chatStreams = new Map<string, Set<Response>>();
  const observer = new SessionObserver(host, hub, runs, { read: (engine, id) => coordinator.readSession(engine, id) });
  const dictation = new DictationService(host, { preferred: config.dictationEngine });
  const app = express();
  app.disable('x-powered-by');
  // The console is a remote window: over a network its answers are mostly waiting for bytes (the
  // lists and a chat's history are hundreds of kilobytes of JSON, the page's script a megabyte),
  // so what compresses is compressed. Never an event stream: each event goes out as it is written.
  app.use(compression({ threshold: 1024, filter: (req, res) => !/^text\/event-stream/.test(String(res.getHeader('Content-Type') || '')) && compression.filter(req, res) }));
  app.use(express.json({ limit: '1mb' }));
  // A local console: accept mutations from the same origin only. When a token is configured
  // (BRIDGE_TOKEN), a request from another machine must name it, in a header or in the session
  // cookie of its sign-in below; a browser on this machine still needs none.
  const needsToken = '需要访问令牌（BRIDGE_TOKEN）';
  const admitted = (req: Request, res: Response): boolean => {
    if (admitsRequest(config, req.socket.remoteAddress, req.headers)) return true;
    res.status(401).json({ error: needsToken });
    return false;
  };
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin && req.headers.origin !== `${req.protocol}://${req.get('host')}`) {
      return res.status(403).json({ error: 'Cross-origin requests are not allowed' });
    }
    if (!admitted(req, res)) return;
    next();
  });
  // The page's sign-in. A token named in a header (the one the page keeps for this Frontdesk) is
  // held as a session cookie, so that an event stream, a picture or a download, which cannot carry
  // a header, is admitted with it. Nothing is kept here: the cookie is the token, out of the page's reach.
  app.post('/api/session', (req, res) => {
    if (!config.authToken) return res.sendStatus(204);
    if (!tokenMatches(config.authToken, presentedToken(req.headers.authorization, str(req.headers['x-frontdesk-token'])))) return res.status(401).json({ error: needsToken });
    const { name, options } = tokenCookie(req.secure);
    res.cookie(name, config.authToken, options);
    res.sendStatus(204);
  });
  app.delete('/api/session', (req, res) => {
    const { name, options } = tokenCookie(req.secure);
    res.clearCookie(name, options);
    res.sendStatus(204);
  });
  // Attached files: kept, described and checked in one place (core/attachments.ts).
  const attachments = new AttachmentStore(config.uploadsDir);
  const transcripts = new TranscriptStore(config.exportsDir);
  app.post('/api/upload', attachments.receive, (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) return res.status(400).json({ error: '请选择文件' });
    res.json({ files: attachments.describe(files) });
  });
  // Download, rather than execute user-uploaded HTML/SVG in the console origin. It goes by the
  // token too: what a page on another machine shows is not left open on the network.
  app.get('/uploads/:filename', (req, res, next) => {
    if (!admitted(req, res)) return;
    const name = path.basename(req.params.filename);
    // `root` keeps the dot-folder check to the file itself; the project may live under ~/.gemini.
    res.download(name, name, { root: attachments.dir }, err => { if (err) next(err); });
  });
  // One call to every engine (or the one selected), keyed by engine id. A new chat shows in its
  // engine's list (as a draft) until the engine lists it.
  const call = async (engine: Engine, method: 'status' | 'models' | 'list'): Promise<unknown> => {
    if (method !== 'list') return engine[method]();
    // Without the recent replies each engine attaches for the activity feed (ActivityFeed asks the
    // engine itself): the page never reads them, and they were most of a list's bytes.
    const result: Array<UnifiedSession | Draft> = (await engine.list()).filter(session => !coordinator.isProject(engine, session.cwd));
    const ids = new Set(result.map(item => item.id));
    for (const draft of drafts.values()) if (draft.engine === engine.id && !ids.has(draft.id) && !coordinator.isProject(engine, draft.cwd)) result.unshift(draft);
    const roles = coordinator.groupSessionRoles(engine.id);
    return result.map(session => {
      const role = roles?.get(session.id);
      if (!role && !session.metadata?.recentMessages) return session;
      const { recentMessages: _, ...metadata } = session.metadata || {};
      if (role) metadata.frontdeskRole = role;
      return { ...session, metadata };
    });
  };
  const collect = async (method: 'status' | 'models' | 'list', selected?: unknown) => Object.fromEntries(await Promise.all(
    (selected ? [host.get(String(selected))] : [...host.engines.values()]).map(async engine => {
      try { return [engine.id, await call(engine, method)]; }
      catch (err) { return [engine.id, method === 'status' ? { connected: false, error: messageOf(err) } : { error: messageOf(err), data: [] }]; }
    })
  ));
  app.get('/api/usage', async (req, res) => res.json(await usage.all()));
  app.get('/api/usage/:engineId', async (req, res) => res.json(await usage.read(host.get(req.params.engineId))));
  app.get('/api/activity', (req, res) => res.json(activity.snapshot()));
  app.get('/api/read-markers', (_req, res) => res.set('Cache-Control', 'no-store').json(settings.readMarkers()));
  // The person typing in the page (desktop-automation.ts, markTyping). Only a page on this machine
  // counts: the foreground a Windows helper's action takes is this machine's.
  app.post('/api/typing', (req, res) => {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
    const typing = get(req.body, 'typing');
    if (local && process.platform === 'win32' && (typing === 'composing' || typing === 'keys')) markTyping(typing);
    res.json({ ok: true });
  });
  app.get('/api/activity/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); streams.add(res);
    const unsubscribe = activity.subscribe(snapshot => { if (!res.destroyed && !res.writableEnded) {
      if (res.writableLength > 1024 * 1024) { res.end(); return; }
      const sessions = snapshot.sessions.filter(item => !coordinator.isSession(item.engine, item.sessionId));
      const notices = snapshot.notices.filter(item => !coordinator.isSession(item.engine, item.sessionId));
      res.write(`event: activity\ndata: ${JSON.stringify({ ...snapshot, sessions, notices })}\n\n`);
    } });
    const timer = setInterval(() => res.write(': heartbeat\n\n'), 15000); timer.unref?.();
    overviews.add(res);
    res.on('close', () => { clearInterval(timer); unsubscribe(); streams.delete(res); overviews.delete(res); });
  });
  // The agents switched on (`engines`) and every agent the console knows, on or off (`agents`).
  const manifest = async (): Promise<EnginesResponse> => {
    return { engines: looks.sort(host.manifests().map(item => looks.apply(item))), agents: looks.sort((await host.catalog()).map(item => looks.apply(item))), defaultCwd: config.defaultCwd, projectDir: ROOT, httpsPort: config.httpsPort || null, fileManager: fileManager(), dictation: await dictation.sources(), queueDurable: runs.queueDurable, queueCap: QUEUE_CAP };
  };
  app.get('/api/engines', async (req, res) => res.json(await manifest()));
  // An engine has left the console: nothing of it is followed, read, sent or shown any more. What
  // it was running goes on in its desktop app, which never depended on the console.
  const release = (engine: string) => {
    runs.release(engine); observer.release(engine); dictation.release(engine); usage.forget(engine);
    for (const key of [...drafts.keys()]) if (hub.owns(engine, key)) drafts.delete(key);
    for (const res of chatStreams.get(engine) || []) res.end();
    chatStreams.delete(engine);
    hub.forget(engine); activity.forget(engine);
  };
  // Switches an agent on or off: { enabled }. On runs its plugin's setup (its bridge starts and its
  // engine joins the lists); off takes its engine out and lets the plugin release what it holds.
  // Off while the console follows a turn of it or holds messages for it answers 409 with the
  // counts (`busy`); `force: true` goes ahead (the turn goes on in the desktop, the waiting
  // messages are dropped). Every open page is told, and the choice is kept for the next start.
  // Every page redraws its rail when the agents change: switched, renamed, reordered, a new face.
  const agentsChanged = () => { for (const page of overviews) if (!page.destroyed && !page.writableEnded) page.write('event: engines\ndata: {}\n\n'); };
  // The rail's order: { order: [ids] }, the agents named first, the rest after in the plugins' order.
  app.put('/api/agents/order', async (req, res) => {
    looks.reorder(get(req.body, 'order'), new Set(host.plugins.keys()));
    agentsChanged(); res.json(await manifest());
  });
  // What the console calls an agent: { label }, an empty or null label puts the plugin's own back.
  app.patch('/api/agents/:id', async (req, res) => {
    if (!host.plugins.has(req.params.id)) return res.status(404).json({ error: `Unknown plugin: ${req.params.id}` });
    looks.rename(req.params.id, get(req.body, 'label') ?? null);
    agentsChanged(); res.json(await manifest());
  });
  // A picture of the person's own for an agent's face while it is idle or working (the body is
  // the image itself); DELETE puts the plugin's own face back.
  app.put('/api/agents/:id/avatar/:slot', express.raw({ type: () => true, limit: AVATAR_MAX_BYTES }), async (req, res) => {
    if (!host.plugins.has(req.params.id)) return res.status(404).json({ error: `Unknown plugin: ${req.params.id}` });
    looks.save(req.params.id, req.params.slot, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    agentsChanged(); res.json(await manifest());
  });
  app.delete('/api/agents/:id/avatar/:slot', async (req, res) => {
    if (!host.plugins.has(req.params.id)) return res.status(404).json({ error: `Unknown plugin: ${req.params.id}` });
    looks.remove(req.params.id, req.params.slot);
    agentsChanged(); res.json(await manifest());
  });
  app.put('/api/agents/:id', async (req, res) => {
    const id = req.params.id, on: unknown = get(req.body, 'enabled');
    if (typeof on !== 'boolean') return res.status(400).json({ error: 'Invalid enabled' });
    if (!host.plugins.has(id)) return res.status(404).json({ error: `Unknown plugin: ${id}` });
    if (on) {
      try { await host.enable(id); }
      catch (err) { return res.status(statusOf(err)).json({ error: messageOf(err), ...await manifest() }); }
    } else {
      const busy = host.enginesOf(id).map(engine => runs.holding(engine)).reduce((sum, item) => ({ running: sum.running + item.running, queued: sum.queued + item.queued }), { running: 0, queued: 0 });
      if ((busy.running || busy.queued) && get(req.body, 'force') !== true) return res.status(409).json({ error: '工作台还在跟着它的任务', busy });
      await host.disable(id, engines => engines.forEach(release));
    }
    settings.setAgent(id, on);
    agentsChanged();
    res.json(await manifest());
  });
  app.get('/api/status', async (req, res) => res.json(await collect('status')));
  app.get('/api/models', async (req, res) => res.json(await collect('models')));
  app.get('/api/sessions', async (req, res) => res.json(await collect('list', req.query.engine)));
  // The desktop's own project list (optional per engine): empty projects and their order for
  // the sidebar, and where a new chat can start.
  app.get('/api/projects', async (req, res) => res.json(Object.fromEntries(await Promise.all(
    [...host.engines.values()].filter(engine => typeof engine.projects === 'function').map(async engine => {
      try { return [engine.id, (await engine.projects?.() || []).filter(item => item?.id && !coordinator.isProject(engine, item.cwd)).slice(0, 500).map(item => ({ id: String(item.id), name: String(item.name || ''), cwd: String(item.cwd || ''), ...(item.space ? { space: String(item.space) } : {}) }))]; }
      catch { return [engine.id, []]; }
    })
  ))));
  // A request about one engine is the console in use with it: its desktop is kept ready (keepWarm).
  // Not the ones a chat on screen makes by itself (its pictures, its event stream): only what the
  // person does (opening a chat, the new-chat page, sending) says a command may follow.
  app.param('engine', (req, res, next, id) => {
    try {
      req.engine = host.get(id);
      if (!/\/(media|events)(\/|$)/.test(req.path)) { try { req.engine.keepWarm?.(); } catch {} }
      next();
    } catch (err) { next(err); }
  });
  app.param('id', (req, res, next, id: string) => {
    if (!/^[\w-]{1,200}$/.test(id)) return res.status(400).json({ error: 'Invalid session id' });
    next();
  });
  // Engines may mirror a session they cannot safely write to (for example one that
  // is open in its desktop client); refuse before a run is created.
  const sendBlocked = async (engine: Engine, id: string | null): Promise<string> => engine.capabilities.sendBlocked || (await engine.blocked?.(id)) || '';
  app.put('/api/sessions/:engine/:id/read', (req, res) => {
    const at = get(req.body, 'at');
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0 || at > Date.now() + 60_000) {
      return res.status(400).json({ error: 'Invalid read timestamp' });
    }
    return res.json({ at: settings.markRead(engineOf(req).id, req.params.id, at) });
  });
  // What an engine's desktop app asks for before a new chat's first message (optional per
  // engine): its controls, read live from the desktop, and one pick made there. A pick answers
  // with the controls as they are afterwards, since one pick can bring up the next.
  const controlsOf = (list: unknown): NewControl[] => (arr(list) || []).slice(0, 20).map((item): NewControl => {
    const options = arr(get(item, 'options'));
    return {
      kind: get(item, 'kind') === 'toggle' ? 'toggle' : 'menu', label: String(get(item, 'label') || ''), value: String(get(item, 'value') || ''),
      // A menu whose options were not read comes without them (the page reads them when needed).
      options: !options ? undefined : options.slice(0, 200).map(option => ({ label: String(get(option, 'label') || ''), section: String(get(option, 'section') || ''), selected: !!get(option, 'selected') })).filter(option => option.label),
    };
  }).filter(item => item.label);
  // `settings` (optional): the model, effort and permission mode the desktop's page shows now, in
  // the console's ids; the composer's menus start on them.
  const settingsOf = (value: unknown): DesktopSettings | undefined => { const out: DesktopSettings = {}; for (const key of ['model', 'effort', 'permissionMode'] as const) { const shown = str(get(value, key)); if (shown) out[key] = shown.slice(0, 200); } return Object.keys(out).length ? out : undefined; };
  // `?read=<label>` (repeatable): only those menus' options are read, the rest come with their values.
  // `?fresh=1`: the person asked to read the desktop again (nothing answered from an earlier read).
  app.get('/api/new-options/:engine', async (req, res) => {
    // An engine whose page asks nothing first may still say what it will start with (newSettings).
    const engine = engineOf(req);
    if (typeof engine.newOptions !== 'function') {
      if (typeof engine.newSettings !== 'function') return res.json({ controls: [] });
      try { const result = await engine.newSettings(); return res.json({ controls: [], settings: settingsOf(result?.settings) }); }
      catch (err) { return res.status(statusOf(err)).json({ error: messageOf(err) }); }
    }
    const asked: unknown = req.query['read'];
    const read = (Array.isArray(asked) ? asked : asked ? [asked] : []).map(item => String(item).slice(0, 200)).filter(Boolean).slice(0, 20);
    try { const result = await engine.newOptions({ read, fresh: req.query['fresh'] === '1' }); res.json({ controls: controlsOf(result?.controls), settings: settingsOf(result?.settings) }); }
    catch (err) { res.status(statusOf(err)).json({ error: messageOf(err) }); }
  });
  // { control, option }, or { picks: [{ control, option }…] } made in order. Answers `picked`: the
  // controls that took their pick (their options are not read again).
  app.post('/api/new-options/:engine', async (req, res) => {
    const engine = engineOf(req), body: unknown = req.body;
    // Bound: an engine's methods may use `this`, as when they were called on it.
    const pickOne = engine.pickNewOption?.bind(engine);
    if (typeof pickOne !== 'function') return res.status(501).json({ error: '这个引擎没有新建选项' });
    const picks = (arr(get(body, 'picks')) || [body]).slice(0, 10)
      .map(item => ({ control: String(get(item, 'control') || '').slice(0, 200), option: String(get(item, 'option') || '').slice(0, 500) }));
    if (!picks.length || picks.some(item => !item.control || !item.option)) return res.status(400).json({ error: '缺少要选的项和选项' });
    const picked = (names: unknown) => (arr(names) || []).map(String).slice(0, 10);
    try {
      let result: unknown;
      if (typeof engine.pickNewOptions === 'function') result = await engine.pickNewOptions(picks);
      else {
        // An engine that picks one at a time: one call each.
        const done: string[] = [];
        for (const item of picks) {
          try { result = await pickOne(item.control, item.option); done.push(item.control); }
          catch (err) { throw Object.assign(err instanceof Error ? err : new Error(String(err)), { picked: done }); }
        }
        result = { ...(typeof result === 'object' ? result : {}), picked: done };
      }
      res.json({ controls: controlsOf(get(result, 'controls')), picked: picked(get(result, 'picked')), settings: settingsOf(get(result, 'settings')) });
    } catch (err) { const controls = errorField(err, 'controls'); res.status(statusOf(err)).json({ error: messageOf(err), controls: controls ? controlsOf(controls) : undefined, picked: picked(errorField(err, 'picked')) }); }
  });
  app.get('/api/sessions/:engine/:id', async (req, res) => {
    const { engine, id } = req.params, target = engineOf(req);
    // A draft stands in for the session until the engine can read it.
    let history: { session: (UnifiedSession | Draft) & { capabilities?: unknown; sendBlocked?: string; isDesktopActive?: boolean } | null | undefined; turns: ReturnType<typeof presentHistory>['turns'] };
    try { const presented = presentHistory(await coordinator.readSession(target.id, id)); history = presented; }
    catch (err) {
      const draft = drafts.get(hub.key(engine, id));
      if (!draft) throw err;
      const role = coordinator.groupSessionRoles(target.id, id)?.get(id);
      history = { session: role ? { ...draft, metadata: { ...draft.metadata, frontdeskRole: role } } : draft, turns: [] };
    }
    if (history.session) history.session.sendBlocked = history.session.sendBlocked || await sendBlocked(target, id);
    const active = runs.get(engine, id);
    if (active) {
      // The turn the console follows is in the desktop's record too: it is shown once, as the
      // console's turn, with the message as the desktop wrote it down (shared/turn-match.ts).
      const run = active.run, mark = { ...run, nativeTurnId: active.emitter?.turnId || run.nativeTurnId };
      const twin = history.turns.find(turn => sameTurn(turn, mark));
      if (twin) { run.nativeTurnId = twin.id; run.userPrompt = twin.userPrompt; run.userImages = twin.userImages; }
      history.turns = history.turns.filter(turn => turn !== twin);
    }
    res.json({ ...history, activeTurn: active?.run || null, queued: runs.queued(engine, id), cursor: hub.cursor(engine, id) });
  });
  // The request's message, checked field by field (the body is whatever the page sent).
  const validateInput = (body: unknown = {}): SendInput & CreateInput => {
    const input: Partial<Record<'prompt' | 'cwd' | 'model' | 'reasoningEffort' | 'permissionMode' | 'title' | 'space' | 'projectId', string>> = {};
    const permissionMode = get(body, 'permissionMode');
    if (permissionMode != null && !/^[A-Za-z]{1,32}$/.test(String(permissionMode))) throw Object.assign(new Error('Invalid permissionMode'), { status: 400 });
    for (const key of ['prompt', 'cwd', 'model', 'reasoningEffort', 'permissionMode', 'title', 'space', 'projectId'] as const) {
      const value = get(body, key);
      if (value != null && typeof value !== 'string') throw Object.assign(new Error(`Invalid ${key}`), { status: 400 });
      if (value) input[key] = value.trim();
    }
    // What the new-chat page was showing as chosen (a new chat only): [{ control, option }].
    const expected = get(body, 'expect');
    if (expected != null && (!Array.isArray(expected) || expected.length > 20)) throw Object.assign(new Error('Invalid expect'), { status: 400 });
    const expect = (arr(expected) || []).map(item => ({ control: String(get(item, 'control') || '').slice(0, 200), option: String(get(item, 'option') || '').slice(0, 500) })).filter(item => item.control && item.option);
    const files = attachments.resolve(get(body, 'attachments'));
    // Files with nothing typed still make a message (a new chat's first one too).
    return { ...input, ...(expect.length ? { expect } : {}), prompt: input.prompt || (files.length ? ATTACHMENTS_ONLY_PROMPT : ''), attachments: files };
  };
  const createSession = async (engine: Engine, input: CreateInput, origin?: string) => {
    const blocked = await sendBlocked(engine, null);
    if (blocked) throw Object.assign(new Error(blocked), { status: 409, notSent: true });
    if (engine.capabilities.createRequiresPrompt && !input.prompt) throw Object.assign(new Error('请输入首条消息'), { status: 400, notSent: true });
    // The desktop has the first message before create() answers: the turn is dated from here.
    const asked = new Date().toISOString();
    const session: CreateResult & { run?: unknown } = await engine.create(input);
    if (!session?.id) throw new Error('引擎未返回会话 ID');
    drafts.set(hub.key(engine.id, session.id), { ...session, engine: engine.id, cwd: session.cwd || input.cwd || '', title: input.title || input.prompt || '新建聊天', updatedAt: new Date().toISOString() });
    const oldest = drafts.keys().next().value;
    if (drafts.size > 128 && oldest !== undefined) drafts.delete(oldest);
    if (session.started && engine.observe) session.run = runs.start(engine.id, session.id, input, { observe: true, at: asked, origin });
    return session;
  };
  const groups = new Groups(path.join(path.dirname(config.settingsFile), '.frontdesk-groups', config.coordinatorProfile || 'default', path.basename(config.settingsFile) + '.sqlite'),
    config.coordinatorProfile || '', host, runs, createSession,
    (binding, id, report) => { if (binding.origin) weixin.groupReport(binding.engine, binding.id, binding.origin, id, report); },
    binding => coordinator.isSession(binding.engine, binding.id));
  coordinator.groups = groups;
  const inbox = new Inbox(host, () => [...activity.pendingRequests(), ...groups.inbox(),
    ...[...host.engines.values()].flatMap(engine => {
      try { return coordinator.inbox(engine); } catch { return []; }
    })]);
  app.get('/api/inbox', async (_req, res) => res.set('Cache-Control', 'no-store').json(await inbox.read()));
  app.get('/api/groups', (req, res) => res.json(groups.search(req.query)));
  app.get('/api/group-engines', (_req, res) => res.json(groups.engines()));
  app.get('/api/group-member-options/:engine', async (req, res) => res.json(await groups.memberOptions(engineOf(req))));
  app.get('/api/group-members', async (req, res) => res.json(await groups.members(String(req.query.engine || ''), String(req.query.q || ''))));
  app.get('/api/group-members/:engine', async (req, res) => res.json(await groups.members(req.params.engine, String(req.query.q || ''))));
  app.post('/api/groups/:engine/create', async (req, res) => res.status(202).json(await groups.create(engineOf(req), req.body)));
  app.get('/api/groups/:group', (req, res) => res.json(groups.view(req.params.group, Number(req.query.before) || undefined)));
  app.get('/api/groups/:group/task', (req, res) => res.json(groups.progress(req.params.group)));
  app.get('/api/groups/:group/context/:message', (req, res) => res.json(groups.messageContext(req.params.group, req.params.message)));
  app.get('/api/groups/:group/results', (req, res) => res.json(groups.results(req.params.group, String(req.query.task || ''), Number(req.query.revision))));
  app.put('/api/groups/:group/results', (req, res) => res.json(groups.adoptResult(req.params.group, req.body)));
  app.post('/api/groups/:group/templates/preview', (req, res) => res.json(groups.previewTemplate(req.params.group, req.body)));
  app.post('/api/groups/:group/templates', (req, res) => res.status(202).json(groups.startTemplate(req.params.group, req.body)));
  app.post('/api/groups/:group/task/cancel', (req, res) => res.json(groups.cancel(req.params.group, req.body)));
  app.post('/api/groups/:group/deliveries/:delivery/interrupt', async (req, res) => res.json(await groups.interruptDelivery(req.params.group, req.params.delivery)));
  app.get('/api/groups/:group/decisions', (req, res) => res.json(groups.decisions(req.params.group, Number(req.query.before) || undefined)));
  app.post('/api/groups/:group/prepare', async (req, res) => res.json(await groups.prepare(req.params.group)));
  app.post('/api/groups/:group/retry', (req, res) => res.json(groups.retry(req.params.group)));
  app.put('/api/groups/:group/host/:engine', async (req, res) => res.json(await groups.chooseHost(req.params.group, engineOf(req), req.body)));
  app.post('/api/groups/:group/deliveries/:delivery/retry', (req, res) => res.json(groups.retryDelivery(req.params.group, req.params.delivery)));
  app.patch('/api/groups/:group/members', async (req, res) => res.json(await groups.changeMembers(req.params.group, req.body)));
  app.put('/api/groups/:group/members/:member/setup', async (req, res) => res.json(await groups.configureMember(req.params.group, req.params.member, req.body)));
  app.post('/api/groups/:group/messages', (req, res) => res.status(202).json(groups.send(req.params.group, req.body)));
  app.put('/api/groups/:group/name', (req, res) => res.json(groups.rename(req.params.group, req.body)));
  app.put('/api/groups/:group/pin', (req, res) => res.json(groups.pin(req.params.group, get(req.body, 'pinned') === true)));
  app.put('/api/groups/:group/pause', (req, res) => res.json(groups.pause(req.params.group, get(req.body, 'paused') === true)));
  app.post('/api/groups/:group/report/:engine', (req, res) => {
    const engine = engineOf(req), id = coordinator.boundId(engine);
    if (!id) throw Object.assign(new Error('请先打开或恢复已有的总控会话'), { status: 409 });
    res.json(groups.report(req.params.group, req.body, { engine: engine.id, id }));
  });
  app.post('/api/sessions/:engine', async (req, res) => {
    res.json(await createSession(engineOf(req), validateInput(req.body)));
  });
  app.get('/api/coordinator', (_req, res) => res.json(coordinator.engines()));
  const weixinUrl = '/api/coordinator/channels/weixin';
  app.use(weixinUrl, (req, res, next) => {
    // QR and binding controls are only served to a browser on this Mac.
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
    res.set('Cache-Control', 'no-store');
    if (!loopback.includes(req.socket.remoteAddress || '') || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(req.hostname)) {
      return res.status(403).json({ error: '请在运行 Frontdesk 的 Mac 上管理微信连接' });
    }
    next();
  });
  app.get(weixinUrl, (_req, res) => res.json(weixin.view()));
  app.post(weixinUrl, (req, res) => {
    const engine = str(get(req.body, 'engine')), sessionId = str(get(req.body, 'sessionId'));
    if (!engine || !/^[a-z][a-z0-9-]*$/.test(engine) || !sessionId || !/^[\w-]{1,200}$/.test(sessionId) || !coordinator.isSession(engine, sessionId)) {
      return res.status(409).json({ error: '请先打开或恢复已有的总控会话' });
    }
    return res.status(202).json(weixin.startPairing({ engine, sessionId }));
  });
  app.post(`${weixinUrl}/verify`, (req, res) => res.json(weixin.verify(str(get(req.body, 'pin')) || '')));
  app.delete(weixinUrl, async (_req, res) => res.json(await weixin.disconnect()));
  app.post('/api/coordinator/:engine/open', async (req, res) => res.json(await coordinator.open(engineOf(req))));
  app.post('/api/coordinator/:engine/prepare', async (req, res) => {
    await coordinator.prepare(engineOf(req));
    res.json({ opened: true });
  });
  app.post('/api/coordinator/:engine/reset', async (req, res) => {
    res.json(await coordinator.reset(engineOf(req)));
  });
  app.get('/api/coordinator/:engine/tasks', (req, res) => res.json(coordinator.tasks(engineOf(req))));
  app.get('/api/coordinator/:engine/models', async (req, res) => res.json(await engineOf(req).models()));
  app.put('/api/coordinator/:engine/session/:id', async (req, res) => {
    await coordinator.bind(engineOf(req), req.params.id);
    res.json({ bound: true });
  });
  app.post('/api/coordinator/:engine/session', async (req, res) => {
    const engine = engineOf(req);
    res.json(await coordinator.create(engine, validateInput(req.body), input => createSession(engine, input)));
  });
  app.post('/api/sessions/:engine/:id/messages', async (req, res) => {
    const engine = engineOf(req);
    const blocked = await sendBlocked(engine, req.params.id);
    if (blocked) return res.status(409).json({ error: blocked });
    const input = await coordinator.messageInput(engine, req.params.id, validateInput(req.body));
    if (!input.prompt) return res.status(400).json({ error: '请输入消息或添加附件' });
    // While a turn runs, a message either joins it (steer) or waits for it to end (queue).
    const mode = get(req.body, 'mode');
    if (mode === 'steer') return res.status(202).json(await runs.steer(req.params.engine, req.params.id, input));
    if (mode === 'queue') return res.status(202).json(runs.enqueue(req.params.engine, req.params.id, input));
    res.status(202).json(runs.start(req.params.engine, req.params.id, input));
  });
  // Deliver the message the desktop is holding for the running turn right away (its Send now).
  app.post('/api/sessions/:engine/:id/send-now', async (req, res) => {
    const engine = engineOf(req);
    if (!engine.sendNow) return res.status(501).json({ error: '这个引擎没有立即发送' });
    res.json(await engine.sendNow(req.params.id));
  });
  app.post('/api/sessions/:engine/:id/queue/:itemId/steer', async (req, res) => {
    res.json(await runs.steerQueued(req.params.engine, req.params.id, String(req.params.itemId)));
  });
  app.delete('/api/sessions/:engine/:id/queue/:itemId', (req, res) => {
    res.json(runs.dequeue(req.params.engine, req.params.id, String(req.params.itemId)));
  });
  // Images inside a session (screenshots in tool results, generated images), served by the engine.
  app.get('/api/sessions/:engine/:id/media/:key', async (req, res) => {
    const engine = engineOf(req);
    if (!/^[\w.-]{1,200}$/.test(req.params.key) || !engine.media) return res.status(404).json({ error: 'Not found' });
    const media = await engine.media(req.params.id, req.params.key);
    if (!media?.data || !/^image\/(png|jpeg|gif|webp)$/.test(media.type || '')) return res.status(404).json({ error: 'Not found' });
    res.set({ 'Content-Type': media.type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' }).send(media.data);
  });
  // A file named in a reply, read-only and only from the session's own working directory.
  // POST keeps local paths out of URLs and access logs.
  // Besides the working directory, an engine may name folders it keeps for the chat (fileRoots).
  const fileScope = async (engine: Engine, id: string) => {
    let cwd = '', roots: string[] = [];
    try { cwd = (await engine.read(id))?.session?.cwd || ''; } catch {}
    try { roots = typeof engine.fileRoots === 'function' ? (await engine.fileRoots(id) || []).filter((root: unknown) => typeof root === 'string' && path.isAbsolute(root)) : []; } catch {}
    return { cwd, roots };
  };
  app.post('/api/sessions/:engine/:id/file', async (req, res) => {
    const { cwd, roots } = await fileScope(engineOf(req), req.params.id);
    try { res.set('Cache-Control', 'no-store').json(previewFile(cwd, get(req.body, 'path'), roots)); }
    catch (err) { res.status(statusOf(err)).json({ error: errorField(err, 'status') ? messageOf(err) : '读取文件失败' }); }
  });
  // The same file, shown where the person works with it: `where: 'finder'` selects it in the
  // system's file manager; `where: 'desktop'` asks the engine to open it in its desktop app, in this
  // chat (capabilities.openFile). Only files inside the session's working directory.
  app.post('/api/sessions/:engine/:id/reveal', async (req, res) => {
    const engine = engineOf(req), body: unknown = req.body;
    const { cwd, roots } = await fileScope(engine, req.params.id);
    try {
      const { file, relative } = resolveFile(cwd, get(body, 'path'), roots);
      if (get(body, 'where') === 'desktop') {
        if (!engine.capabilities?.openFile || typeof engine.openFile !== 'function') return res.status(404).json({ error: '这个 AI 的桌面版不支持打开文件' });
        const result = await engine.openFile(req.params.id, { path: String(get(body, 'path')), absolute: file, relative, label: String(get(body, 'label') || '').slice(0, 200) });
        return res.json({ status: 'opened', pressed: get(result, 'pressed') !== false });
      }
      await revealFile(file);
      res.json({ status: 'revealed' });
    } catch (err) { res.status(statusOf(err)).json({ error: errorField(err, 'status') ? messageOf(err) : '没能打开这个文件' }); }
  });
  // Renames this chat through the desktop's official channel (capabilities.rename). Delete stays on the desktop.
  app.put('/api/sessions/:engine/:id/name', async (req, res) => {
    const engine = engineOf(req), title = String(str(get(req.body, 'title')) || '').trim().slice(0, 200);
    if (!title) return res.status(400).json({ error: '请输入新的聊天标题' });
    if (!engine.capabilities?.rename || typeof engine.rename !== 'function') return res.status(501).json({ error: '这个引擎不能在工作台改名' });
    try { await engine.rename(req.params.id, title); res.json({ status: 'renamed', title }); }
    catch (err) { res.status(statusOf(err)).json({ error: errorField(err, 'status') ? messageOf(err) : '没能给这个聊天改名' }); }
  });
  // Takes the person to this chat in the engine's desktop app (capabilities.showInDesktop).
  app.post('/api/sessions/:engine/:id/show', async (req, res) => {
    const engine = engineOf(req);
    if (!engine.capabilities?.showInDesktop || typeof engine.show !== 'function') return res.status(404).json({ error: '这个 AI 的桌面版不支持打开会话' });
    try { await engine.show(req.params.id); res.json({ status: 'shown' }); }
    catch (err) { res.status(statusOf(err)).json({ error: errorField(err, 'status') ? messageOf(err) : '没能在桌面版里打开这个会话' }); }
  });
  // This chat as the text another chat's message carries to refer to it (services/transcript-export.ts),
  // read from the desktop's own record at this moment. `file: true` is sent by a page whose agent can
  // read this computer's files: a long chat, shortened in the text, is then also written whole as a
  // file the text points to. `attach: true`, by a page whose agent takes files: the text is also kept
  // as an attached file (core/attachments.ts), so it goes with the message as the agent's files do
  // and the composer and the desktop's chat show a card, not the whole text. A chat with nothing in
  // it is not referred to.
  app.post('/api/sessions/:engine/:id/transcript', async (req, res) => {
    const engine = engineOf(req), history = presentHistory(await engine.read(req.params.id));
    if (!history.session) return res.status(404).json({ error: '没有找到这个聊天' });
    if (!history.turns.length) return res.status(409).json({ error: history.session.metadata?.contentUnavailable || '这个聊天还没有内容可以引用' });
    const reference = transcripts.reference(engine.id, history.session, history.turns, engine.label, { file: get(req.body, 'file') === true });
    const attachment = get(req.body, 'attach') === true ? attachments.keep(reference.text, { stem: `chat-${engine.id}`, name: `${reference.title || 'chat'}.md` }) : undefined;
    res.set('Cache-Control', 'no-store').json({ ...reference, ...(attachment ? { attachment } : {}) });
  });
  app.post('/api/sessions/:engine/:id/interrupt', async (req, res) => {
    const result = await runs.interrupt(req.params.engine, req.params.id); res.json({ status: get(result, 'pending') ? 'stopping' : 'interrupted' });
  });
  // The desktop's own buttons on the session's wrap-up card (commit, open a PR…): read from the
  // desktop app (their names are its own, not in the record), then one pressed there by its place
  // among them (capabilities.cardActions). What a button starts is the desktop's to run.
  const cardOf = (body: unknown): WrapUpCard => ({
    ask: String(str(get(body, 'ask')) || '').slice(0, 2000), recap: String(str(get(body, 'recap')) || '').slice(0, 2000),
    replies: list(get(body, 'replies')).map(item => String(str(item) || '').slice(0, 200)).filter(Boolean).slice(0, 8),
  });
  const cardEngine = (engine: Engine) => (engine.capabilities?.cardActions && engine.readCard && engine.pressAction ? { readCard: engine.readCard.bind(engine), pressAction: engine.pressAction.bind(engine) } : null);
  app.post('/api/sessions/:engine/:id/card', async (req, res) => {
    const card = cardOf(req.body), engine = cardEngine(engineOf(req));
    if (!card.ask && !card.recap) return res.status(400).json({ error: '缺少卡片的内容' });
    if (!engine) return res.status(501).json({ error: '这个操作只能在桌面版里点' });
    try { res.set('Cache-Control', 'no-store').json(await engine.readCard(req.params.id, card)); }
    catch (err) { res.status(statusOf(err)).json({ error: errorField(err, 'status') ? messageOf(err) : '没能从桌面版读出这张卡片' }); }
  });
  app.post('/api/sessions/:engine/:id/actions', async (req, res) => {
    const card = cardOf(req.body), index = get(req.body, 'index'), label = String(str(get(req.body, 'label')) || '').slice(0, 200);
    if ((!card.ask && !card.recap) || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 16) return res.status(400).json({ error: '缺少要按的按钮' });
    const engine = cardEngine(engineOf(req));
    if (!engine) return res.status(501).json({ error: '这个操作只能在桌面版里点' });
    try {
      const result = await engine.pressAction(req.params.id, { ...card, index, label });
      res.json({ status: 'pressed', pressed: get(result, 'pressed') !== false });
    } catch (err) { res.status(statusOf(err)).json({ error: errorField(err, 'status') ? messageOf(err) : '没能在桌面版里按下这个按钮' }); }
  });
  app.post('/api/sessions/:engine/:id/approvals/:approvalId', async (req, res) => {
    await runs.decide(req.params.engine, req.params.id, req.params.approvalId, get(req.body, 'decision')); res.json({ status: 'resolved' });
  });
  app.get('/api/sessions/:engine/:id/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); streams.add(res);
    const send = (event: { id?: unknown; type?: unknown }) => {
      if (res.writableEnded || res.destroyed) return;
      if (res.writableLength > 1024 * 1024) { res.end(); return; }
      res.write(`${event.id ? `id: ${event.id}\n` : ''}event: ${event.type === 'stream.reset' ? 'reset' : 'bridge'}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const after: unknown = req.query['after'];
    // Node joins a repeated unknown header into one string; an array never arrives here.
    const cursor = str(req.headers['last-event-id']) || str(after);
    const unsubscribe = hub.subscribe(req.params.engine, req.params.id, cursor, send);
    const releaseObserver = observer.acquire(req.params.engine, req.params.id);
    res.write(`event: ready\ndata: ${JSON.stringify({ cursor: hub.cursor(req.params.engine, req.params.id), activeTurn: runs.get(req.params.engine, req.params.id)?.run || null })}\n\n`);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000); heartbeat.unref?.();
    const open = chatStreams.get(req.params.engine) || new Set<Response>();
    chatStreams.set(req.params.engine, open.add(res));
    res.on('close', () => { clearInterval(heartbeat); unsubscribe(); releaseObserver(); streams.delete(res); open.delete(res); });
  });
  // Dictation: the browser streams 16 kHz PCM to an agent's own speech service. Any agent's can
  // serve any chat and none is required: the person's pick, the default (BRIDGE_DICTATION_ENGINE),
  // the agent being typed for, then the others, the first that can start (shared/dictation.ts).
  // When none can, the answer says why for each, and the page uses the browser's recognizer.
  app.get('/api/dictation', async (req, res) => res.json(await dictation.sources()));
  app.post('/api/dictation/:engine', async (req, res) => {
    const asked = str(get(req.body, 'language')), prefer = str(get(req.body, 'prefer')) || '';
    const language = asked && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(asked) ? asked : 'zh';
    try { res.json(await dictation.start(req.params.engine, { language, ...(/^[\w-]{1,64}$/.test(prefer) ? { prefer } : {}) })); }
    catch (err) { res.status(statusOf(err)).json({ error: messageOf(err), skipped: list(errorField(err, 'skipped')) }); }
  });
  app.post('/api/dictation/:engine/:id/audio', express.raw({ type: 'application/octet-stream', limit: '1mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Empty audio' });
    dictation.audio(req.params.id, req.body); res.status(204).end();
  });
  app.post('/api/dictation/:engine/:id/finish', (req, res) => { dictation.finish(req.params.id); res.status(204).end(); });
  app.post('/api/dictation/:engine/:id/cancel', (req, res) => { dictation.cancel(req.params.id); res.status(204).end(); });
  app.get('/api/dictation/:engine/:id/events', (req, res) => {
    const session = dictation.get(req.params.id);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); streams.add(res);
    const unsubscribe = dictation.subscribe(session.id, snapshot => {
      if (res.writableEnded) return;
      res.write(`event: transcript\ndata: ${JSON.stringify(snapshot)}\n\n`);
      if (snapshot.final) res.end();
    });
    res.on('close', () => { unsubscribe(); streams.delete(res); });
  });
  // Character art read from an installed desktop app (see src/server/services/app-assets.ts).
  app.get('/api/characters/:name', (req, res) => {
    const asset = looks.asset(req.params.name) || host.asset(req.params.name);
    if (!asset) return res.status(404).json({ error: 'Character not available' });
    res.set({ 'Content-Type': asset.type, 'Cache-Control': 'private, max-age=86400' }).send(asset.data);
  });
  // The page's built files carry a hash of their content in their name ("index-Cu2kkF6P.js"): a
  // browser that has one never needs to ask for it again. The page itself is always asked for.
  app.use(express.static(PUBLIC, { setHeaders: (res, file) => {
    if (/[\\/]assets[\\/][^\\/]+-[\w-]{8}\.\w+$/.test(file)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    else if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  } }));
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    res.status(statusOf(err, isUploadError(err) ? 400 : 500)).json({ error: messageOf(err) || '服务异常' });
  });
  return { app, host, hub, runs, activity, async dispose() { for (const res of streams) res.end(); await groups.dispose(); await weixin.dispose(); activity.dispose(); observer.dispose(); dictation.dispose(); await coordinator.dispose(); runs.dispose(); await host.dispose(); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) createApp().then(context => {
  const config = loadConfig();
  const servers = [context.app.listen(config.port, config.host, () => {
    console.log(`Agent Frontdesk · http://${config.host}:${config.port}`);
    const warning = lanBindWarning(config);
    if (warning) console.warn(warning);
  })];
  if (config.httpsPort) {
    try {
      const tls = ensureCertificate(config.certDir);
      servers.push(https.createServer({ key: tls.key, cert: tls.cert }, context.app).listen(config.httpsPort, config.host, () =>
        console.log(`HTTPS（其他设备使用麦克风）· ${tls.names.ips.filter(ip => ip !== '127.0.0.1').map(ip => `https://${ip}:${config.httpsPort}`).join('  ')}`)));
    } catch (err) { console.error(`HTTPS 未启用：${messageOf(err)}`); }
  }
  const close = async () => { await context.dispose(); for (const server of servers) server.close(); };
  process.once('SIGINT', close); process.once('SIGTERM', close);
}).catch((err: unknown) => { console.error(messageOf(err)); process.exitCode = 1; });
export { createApp };
