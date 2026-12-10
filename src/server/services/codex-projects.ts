import { bag, get, list } from '../../shared/guards.js';
import { CodexGlobalStateFile } from './codex-global-state.js';

export interface CodexProject { id: string; name: string; roots: string[]; position: number; legacyId: string; pinned?: boolean }
interface DesktopProjects { pinnedThreads: Map<string, number>; pinnedProjects: unknown[]; assignments: Map<string, string>; projectless: Set<unknown>; order: unknown[]; legacy: Map<string, unknown> }

// Which project a Codex thread belongs to, as the Codex desktop app shows it.
// The project list comes from the app-server (project/list). Until the desktop app has moved
// its thread assignments there, they live in its own state (codex-global-state.ts), which is read
// here (read-only, only the project keys below): thread → project, the threads that belong to no
// project, and the order the sidebar lists projects in.
class CodexProjects {
  source: CodexGlobalStateFile; stamp: string; state: DesktopProjects;
  constructor({ codexHome }: { codexHome: string }) {
    this.source = new CodexGlobalStateFile({ codexHome,
      global: ['app-server-project-id-by-legacy-project-id-by-host', 'thread-project-assignments', 'projectless-thread-ids', 'project-order', 'local-projects',
        'pinned-thread-ids', 'pinned-project-ids'],
      atoms: ['unified-sidebar-project-order-v1'] });
    this.stamp = ''; this.state = this.empty();
  }
  empty(): DesktopProjects { return { pinnedThreads: new Map(), pinnedProjects: [], assignments: new Map(), projectless: new Set(), order: [], legacy: new Map() }; }  desktop(): DesktopProjects {
    try {
      const stamp = this.source.stamp();
      if (stamp === this.stamp) return this.state;
      // The desktop's state, narrowed key by key (only the project keys are read).
      const { global: raw, atoms } = this.source.read();
      const state = this.empty();
      for (const map of Object.values(bag(raw['app-server-project-id-by-legacy-project-id-by-host']) || {})) for (const [legacy, id] of Object.entries(bag(map) || {})) state.legacy.set(legacy, id);
      for (const [thread, entry] of Object.entries(bag(raw['thread-project-assignments']) || {})) { const projectId = get(entry, 'projectId'); if (projectId) state.assignments.set(thread, String(projectId)); }
      for (const thread of list(raw['projectless-thread-ids'])) state.projectless.add(thread);
      list(raw['pinned-thread-ids']).forEach((id, index) => { if (typeof id === 'string') state.pinnedThreads.set(id, index); });
      state.pinnedProjects = list(raw['pinned-project-ids']);
      // The sidebar's order. Both of the app's modes now list projects in one order of their own
      // (unified-sidebar-project-order-v1: "codex:project:<id>", and a project backed by a ChatGPT
      // one, like "network", once, as "chatgpt:project:<its id>", which local-projects names).
      // project-order, the older list, no longer says where such a project sits: it is the order
      // only for an app that has no unified one. (Seen 2026-12-09: "network", in the unified order
      // second and missing from project-order, is second in the Codex mode's sidebar.)
      const backed = new Map<string, string>();
      for (const [id, project] of Object.entries(bag(raw['local-projects']) || {})) { const backing = get(project, 'chatGptBacking', 'projectId'); if (backing) backed.set(String(backing), id); }
      const unified = list(atoms['unified-sidebar-project-order-v1']).flatMap((key): string[] => {
        const [, kind, id] = /^(codex|chatgpt):project:(.+)$/.exec(String(key)) || [];
        const local = kind === 'codex' ? id : kind === 'chatgpt' && id ? backed.get(id) : undefined;
        return local ? [local] : [];
      });
      state.order = unified.length ? unified : list(raw['project-order']);      this.stamp = stamp; this.state = state;
    } catch { /* No desktop app (CLI only), or the state is mid-write: keep what was read last. */ }
    return this.state;
  }
  // rows: project/list data. Returns the projects in the desktop's order and resolve(thread).
  index(rows: unknown[] = []): { projects: CodexProject[]; resolve: (thread: { id: string; projectId?: unknown; cwd?: unknown }) => CodexProject | null | undefined } {
    const desktop = this.desktop();
    // A root without its trailing separator. A whole disk ("/", "C:\") is no project's root and is
    // dropped, as "/" always was: it would hold every chat on the machine.
    const stripTrail = (raw: string): string => { const trimmed = raw.replace(/[\\/]+$/, ''); return /^[a-zA-Z]:$/.test(trimmed) ? '' : trimmed; };
    // Compared with "/" for "\" and a lower-case drive letter; on Windows, whole paths case-insensitively.
    const normPath = (raw: string): string => {
      const p = raw.replace(/\\/g, '/').replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`).replace(/\/+$/, '');
      return process.platform === 'win32' ? p.toLowerCase() : p;
    };
    const projects = rows.filter(row => get(row, 'id')).map((row): CodexProject => ({ id: String(get(row, 'id')), name: String(get(row, 'name') || ''), roots: list(get(row, 'roots')).map(root => stripTrail(String(get(root, 'path') || ''))).filter(Boolean), position: Number(get(row, 'position') ?? 0), legacyId: String(get(row, 'metadata', 'codex.localProjectId') || '') }));
    const byId = new Map(projects.map(project => [project.id, project]));
    const legacy = new Map<string, unknown>(desktop.legacy);
    for (const project of projects) if (project.legacyId) legacy.set(project.legacyId, project.id);
    const current = (id: unknown): string => { const key = String(id); if (byId.has(key)) return key; const mapped = legacy.get(key); return typeof mapped === 'string' && byId.has(mapped) ? mapped : ''; };
    for (const id of desktop.pinnedProjects) {
      const project = byId.get(current(id));
      if (project) project.pinned = true;
    }
    // The desktop lists projects it has not ordered yet first (newest first), then its saved order.
    const rank = new Map(desktop.order.map(current).filter(Boolean).map((id, index) => [id, index]));
    const ordered = [...projects].sort((a, b) => (Number(rank.has(a.id)) - Number(rank.has(b.id))) || (rank.has(a.id) ? (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0) : desktop.order.length ? b.position - a.position : a.position - b.position));
    const byRoot = [...projects].sort((a, b) => a.position - b.position);
    const under = (cwd: string): CodexProject | null => {
      const c = normPath(cwd);
      if (!c) return null;
      let best: CodexProject | null = null, length = -1;
      for (const project of byRoot) for (const root of project.roots) {
        const r = normPath(root);
        if (r && (c === r || c.startsWith(`${r}/`)) && r.length > length) { best = project; length = r.length; }
      }
      return best;
    };
    const resolve = (thread: { id: string; projectId?: unknown; cwd?: unknown }) => {
      const assigned = current(thread.projectId || '') || current(desktop.assignments.get(thread.id) || '');
      if (assigned) return byId.get(assigned);
      if (desktop.projectless.has(thread.id)) return null;
      return under(String(thread.cwd || ''));
    };
    return { projects: ordered, resolve };
  }
}
export { CodexProjects };
