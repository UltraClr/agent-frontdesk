import fs from 'node:fs';
import path from 'node:path';
import { bag, parseJson, text } from '../../shared/guards.js';
import { readSqlite } from './sqlite-reader.js';

// The Codex desktop app's own state under ~/.codex (which project a thread is in, the order its
// sidebar lists projects in, the ChatGPT mode's projects): read-only, and only the keys a caller
// names.
// The app kept it in one JSON file, .codex-global-state.json: its keys at the top, the page's
// "atoms" under electron-persisted-atom-state and, for the signed-in owner, under
// electron-owner-atoms:<owner>. Since its update of 2026-11-29 it is a SQLite table,
// .codex-global-state.sqlite, settings(scope, key, value): scope "global" holds the top keys,
// "atom" and "electron-owner-atoms:<owner>" the atoms, every value as JSON. The app left the JSON
// file where it was and no longer writes it (measured 2026-12-09: ten days stale, three thread
// assignments behind), so of the two the one written last is read.
export interface CodexGlobalState { global: Record<string, unknown>; atoms: Record<string, unknown> }
const OWNER_ATOMS = 'electron-owner-atoms';
class CodexGlobalStateFile {
  json: string; sqlite: string; globalKeys: string[]; atomKeys: string[];
  constructor({ codexHome, global, atoms = [] }: { codexHome: string; global: string[]; atoms?: string[] }) {
    this.json = path.join(codexHome, '.codex-global-state.json');
    this.sqlite = path.join(codexHome, '.codex-global-state.sqlite');
    this.globalKeys = global; this.atomKeys = atoms;
  }
  // When each file was last written (SQLite: its write-ahead log counts), 0 for one that is not there.
  times(): { json: number; sqlite: number; mark: string } {
    const stat = (file: string): { at: number; mark: string } => { try { const s = fs.statSync(file); return { at: s.mtimeMs, mark: `${s.mtimeMs}:${s.size}` }; } catch { return { at: 0, mark: '-' }; } };
    const json = stat(this.json), db = stat(this.sqlite), wal = stat(`${this.sqlite}-wal`);
    return { json: json.at, sqlite: db.at ? Math.max(db.at, wal.at) : 0, mark: [json.mark, db.mark, wal.mark].join('|') };
  }
  /** Changes whenever either file does; '' when the app has neither (CLI only, or not installed). */
  stamp(): string { const times = this.times(); return times.json || times.sqlite ? times.mark : ''; }
  /** The named keys, from the file the app wrote last. Throws while that file is mid-write. */
  read(): CodexGlobalState {
    const times = this.times();
    return times.sqlite && times.sqlite >= times.json ? this.fromSqlite() : this.fromJson();
  }
  fromSqlite(): CodexGlobalState {
    const marks = (keys: string[]): string => keys.map(() => '?').join(', ');
    const rows = readSqlite(this.sqlite,
      `SELECT scope, key, value FROM settings WHERE (scope = 'global' AND key IN (${marks(this.globalKeys)})) OR (scope != 'global' AND key IN (${marks(this.atomKeys)})) ORDER BY scope`,
      [...this.globalKeys, ...this.atomKeys]);
    const state: CodexGlobalState = { global: {}, atoms: {} };
    // ("atom" sorts before the owner's scope, so what the owner set is what stays, as in the JSON file.)
    for (const row of rows) {
      const scope = text(row['scope']), key = text(row['key']);
      let value: unknown;
      try { value = parseJson(text(row['value'])); } catch { continue; }
      if (scope === 'global') state.global[key] = value;
      else if (scope === 'atom' || scope.startsWith(OWNER_ATOMS)) state.atoms[key] = value;
    }
    return state;
  }
  fromJson(): CodexGlobalState {
    const raw = bag(parseJson(fs.readFileSync(this.json, 'utf8'))) || {};
    const all: Record<string, unknown> = { ...bag(raw['electron-persisted-atom-state']) };
    for (const [key, value] of Object.entries(raw)) if (key.startsWith(OWNER_ATOMS) && value && typeof value === 'object') Object.assign(all, value);
    const pick = (from: Record<string, unknown>, keys: string[]): Record<string, unknown> => Object.fromEntries(keys.filter(key => key in from).map(key => [key, from[key]]));
    return { global: pick(raw, this.globalKeys), atoms: pick(all, this.atomKeys) };
  }
}

export { CodexGlobalStateFile };
