// The page and BRIDGE_TOKEN (src/client/js/api.ts): the token in the address is kept, every request
// names it, the sign-in hands it to the server as a cookie, and one the server refuses is forgotten.
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Call = { url: string; method: string; headers: Record<string, string> };

test('the page keeps the token it is given, names it in its requests, and forgets one the server refuses', async t => {
  const data = new Map<string, string>(), address = { hash: '#token=given%20token', pathname: '/', search: '' };
  let replaced = '';
  const names = ['window', 'location', 'history', 'fetch'] as const;
  const before = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.assign(globalThis, {
    window: { localStorage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } } },
    location: address,
    history: { state: null, replaceState: (_state: unknown, _title: string, url: string) => { replaced = url; } },
  });
  t.after(() => { for (const [name, descriptor] of before) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as Record<string, unknown>)[name]; } });

  const calls: Call[] = [];
  let accepted = true;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), method = init?.method || 'GET';
    calls.push({ url, method, headers: (init?.headers || {}) as Record<string, string> });
    if (url === '/api/session') return new Response(null, { status: method === 'DELETE' || accepted ? 204 : 401 });
    return new Response('{}', { status: accepted ? 200 : 401, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const api = await import('../src/client/js/api.js');
  assert.equal(api.takeTokenFromAddress(), 'given token', 'the token in the address is taken as it was written');
  assert.equal(replaced, '/', 'and it leaves the address');
  assert.equal(api.savedToken(), 'given token');
  assert.equal(data.get('desktop-bridge:token'), 'given token', 'it is kept in this browser');
  assert.equal(await api.signIn(), true);
  assert.deepEqual(calls.at(-1), { url: '/api/session', method: 'POST', headers: { Authorization: 'Bearer given token' } }, 'the sign-in hands it to the server');
  await api.request('/api/engines');
  assert.equal(calls.at(-1)?.headers['Authorization'], 'Bearer given token', 'a request names it');

  accepted = false;
  assert.equal(await api.signIn(), false, 'the server no longer takes it');
  assert.equal(api.savedToken(), '', 'one the server refuses is forgotten');
  assert.equal(calls.at(-1)?.method, 'DELETE', 'and the cookie held for it is dropped');
  await assert.rejects(api.request('/api/engines'), (err: Error & { status?: number }) => err.status === 401, 'what a refusal threw carries its status');
  assert.equal(calls.at(-1)?.headers['Authorization'], undefined, 'with no token kept, none is named');

  address.hash = '#coordinator&token=next'; replaced = '';
  assert.equal(api.takeTokenFromAddress(), 'next');
  assert.equal(replaced, '/#coordinator', 'the rest of the address stays as it was');
  address.hash = '#coordinator'; replaced = '';
  assert.equal(api.takeTokenFromAddress(), '');
  assert.equal(replaced, '', 'an address without a token is not touched');

  api.saveToken('typed');   // what the page keeps when a person types the token
  assert.equal(api.savedToken(), 'typed');
  await api.signOut();
  assert.equal(api.savedToken(), '');
  assert.equal(data.has('desktop-bridge:token'), false, 'and it is gone from this browser');
  assert.equal(calls.at(-1)?.method, 'DELETE');
});
