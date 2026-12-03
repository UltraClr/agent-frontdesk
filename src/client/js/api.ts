import { say } from './i18n.js';
import { get, str } from '../../shared/guards.js';
import type { BridgeEvent, RunTurn } from '../../shared/contract.js';

export interface RequestOptions { method?: string; body?: BodyInit | null; headers?: Record<string, string>; signal?: AbortSignal; keepalive?: boolean }

// BRIDGE_TOKEN: the token a page on another machine needs. This browser keeps it and names it in a
// header; the server also holds it as a session cookie for what cannot carry a header (an event
// stream, a picture, a download).
const TOKEN_KEY = 'desktop-bridge:token';
// What was kept last when browser storage cannot be read or written: for this page's life.
let held: string | null = null;
const tokenStore = (): Storage | null => { try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; } };
/** The token this browser keeps for this Frontdesk, or '' when it has none. */
export const savedToken = (): string => held !== null ? held : (tokenStore()?.getItem(TOKEN_KEY) || '');
/** Keeps a token in this browser; '' forgets it. */
export function saveToken(token: string): void {
  held = token;
  try {
    const store = tokenStore();
    if (!store) return;
    if (token) store.setItem(TOKEN_KEY, token); else store.removeItem(TOKEN_KEY);
  } catch { /* kept for this page only */ }
}
const auth = (token: string): Record<string, string> => token ? { Authorization: `Bearer ${token}` } : {};
const sent = (options: RequestOptions): RequestInit => ({ ...options, headers: { ...auth(savedToken()), ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
const SESSION = '/api/session';
/**
 * The server's JSON answer. Trust boundary, on purpose: the page and the server are built from
 * the same contract (src/shared/contract.ts), so the caller names the shape it asked for; the
 * value comes from response.json(), which is typed as any by the DOM library.
 * What is thrown carries the response's status (`status`).
 */
export async function request<T = unknown>(url: string, options: RequestOptions = {}): Promise<T> {
  const response = await fetch(url, sent(options));
  const data: T = await response.json();
  if (!response.ok) throw Object.assign(new Error(say(str(get(data, 'error')) || '') || `Request failed (${response.status})`), { status: response.status });
  return data;
}
/** The server's answer whatever its status, for a request whose refusal carries data the page acts on (same trust boundary as request). */
export async function answer<T = unknown>(url: string, options: RequestOptions = {}): Promise<{ ok: boolean; status: number; data: T }> {
  const response = await fetch(url, sent(options));
  const data: T = await response.json();
  return { ok: response.ok, status: response.status, data };
}
/** `#token=…` in the address is how another device is given the token: it is kept here, then leaves the address. */
export function takeTokenFromAddress(): string {
  if (typeof location === 'undefined' || typeof history === 'undefined') return '';
  const parts = location.hash.replace(/^#/, '').split('&'), given = parts.find(part => part.startsWith('token='));
  if (given === undefined) return '';
  let token = given.slice(6).trim();
  try { token = decodeURIComponent(token); } catch { /* kept as it was written */ }
  const rest = parts.filter(part => part && part !== given);
  history.replaceState(history.state, '', location.pathname + location.search + (rest.length ? `#${rest.join('&')}` : ''));
  if (token) saveToken(token);
  return token;
}
/**
 * Signs this page in with the token it keeps, so that the server holds it as a session cookie too.
 * A token the server refuses is forgotten here. False when there is none, or it was refused.
 */
export async function signIn(): Promise<boolean> {
  const token = savedToken();
  if (!token) return false;
  try {
    const response = await fetch(SESSION, { method: 'POST', headers: auth(token) });
    if (response.status !== 401) return response.ok;
    saveToken('');
    await fetch(SESSION, { method: 'DELETE' }).catch(() => {});
  } catch { /* the page's next request says whether it is admitted */ }
  return false;
}
/** Forgets the token here, and the cookie the server held for it. */
export async function signOut(): Promise<void> {
  saveToken('');
  try { await fetch(SESSION, { method: 'DELETE' }); } catch { /* nothing of it is held here */ }
}
export const sessionUrl = (engine: string, id: string): string => `/api/sessions/${encodeURIComponent(engine)}/${encodeURIComponent(id)}`;
export interface StreamHandlers { event(data: BridgeEvent): void; ready(data: StreamReady): void; reset(): void; error(): void }
/** The stream's first frame: where it starts, and the run the server is following, if any. */
export interface StreamReady { cursor: string | null; activeTurn: RunTurn | null }
// The stream's frames are JSON the server wrote from the same contract (see request above).
const frame = <T>(message: MessageEvent<string>): T => JSON.parse(message.data);
// A stream cannot carry a header: on another machine it is admitted by the session cookie of signIn().
export function connect(engine: string, id: string, cursor: string | null | undefined, { event, ready, reset, error }: StreamHandlers): EventSource {
  const source = new EventSource(`${sessionUrl(engine, id)}/events${cursor ? `?after=${encodeURIComponent(cursor)}` : ''}`);
  source.addEventListener('bridge', message => event(frame<BridgeEvent>(message)));
  source.addEventListener('ready', message => ready(frame<StreamReady>(message)));
  source.addEventListener('reset', reset);
  source.onerror = error;
  return source;
}
