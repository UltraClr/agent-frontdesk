import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  DEEP_LINK, GrokBridge, SETTINGS_BLOCK, decodeBlobName, encodeBlobKey, parseTranscript,
} from '../src/server/grok-bridge.js';

process.env.GROK_SKIP_HELPER = '1';

const ACCOUNT = 'test|user_FIXTURE';
const OTHER = 'other|user_OTHER';
const ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BETA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SECRET = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function accountKey(account: string, suffix: string): string {
  return `sand.client.slice.account.${encodeURIComponent(account)}.${suffix}`;
}

function writeBlob(dir: string, key: string, value: unknown, schemaVersion = 1) {
  fs.writeFileSync(path.join(dir, encodeBlobKey(key)), JSON.stringify({ schemaVersion, value }));
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-frontdesk-'));
const persist = path.join(home, 'sand-client-persistence');

before(() => {
  fs.mkdirSync(persist, { recursive: true });
  writeBlob(persist, 'sand.client.slice.client-meta.account-slot', ACCOUNT);
  writeBlob(persist, accountKey(ACCOUNT, 'roster.last-roster'), {
    rows: [
      { id: ALPHA, name: 'Alpha', lastActivityAt: 2000, lastViewedAt: 2000, unreadCount: 0, awaitingUserResponse: null, isHiddenFromSidebar: false },
      { id: BETA, name: 'Beta', lastActivityAt: 1000, unreadCount: 1, awaitingUserResponse: true, isHiddenFromSidebar: false },
    ],
  });
  writeBlob(persist, accountKey(ACCOUNT, 'selection.last-agent'), { agentId: ALPHA });
  writeBlob(persist, accountKey(ACCOUNT, 'ui-agent-refs'), { pinnedAgentIds: [BETA] });
  writeBlob(persist, accountKey(ACCOUNT, 'sidebar.last-sections'), { sections: [] });
  writeBlob(persist, accountKey(ACCOUNT, 'weekly-usage.cache'), {
    kind: 'present',
    reading: { usage: { percentUsed: 0.25, nextResetMs: 2000000000000, grokPlanLabel: 'Test Plan', onDemand: { usedCents: 10, limitCents: 100 } } },
  });
  writeBlob(persist, accountKey(ACCOUNT, `transcript.replicas.${ALPHA}`), {
    entries: [
      { kind: 'message', id: 'u1', role: 'user', content: 'Hello', isStreaming: false, timestampMs: 1000, seq: 1 },
      { kind: 'send-message', id: 's1', message: { type: 'text', content: 'Hi there' }, timestampMs: 1100, seq: 2 },
      { kind: 'message', id: 'u2', role: 'user', content: 'Pick one', isStreaming: false, timestampMs: 2000, seq: 3 },
      { kind: 'send-message', id: 's2', message: { type: 'widget', widget: { prompt: 'Which?', options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }], allowCustom: true } }, timestampMs: 2100, seq: 4 },
    ],
  });
  writeBlob(persist, accountKey(ACCOUNT, `transcript.replicas.${BETA}`), {
    entries: [
      { kind: 'message', id: 'u9', role: 'user', content: 'Run', isStreaming: false, timestampMs: 3000, seq: 1 },
      { kind: 'message', id: 'a9', role: 'assistant', content: 'Working', isStreaming: true, timestampMs: 3100, seq: 2 },
    ],
  });
  writeBlob(persist, accountKey(OTHER, 'roster.last-roster'), {
    rows: [{ id: SECRET, name: 'Secret', lastActivityAt: 9000 }],
  });
  fs.writeFileSync(path.join(home, 'desktop-status.json'), JSON.stringify({ version: 1, signedIn: true, appVersion: '1.4.0' }));
});

after(() => { fs.rmSync(home, { recursive: true, force: true }); });

test('blob key encoding round-trips and matches on-disk names', () => {
  const key = accountKey(ACCOUNT, `transcript.replicas.${ALPHA}`);
  assert.equal(decodeBlobName(encodeBlobKey(key)), key);
  assert.equal(fs.existsSync(path.join(persist, encodeBlobKey(key))), true);
});

test('lists only the active account, in roster order, with native running and waiting state', async () => {
  const bridge = new GrokBridge({ home });
  const sessions = await bridge.list();
  assert.deepEqual(sessions.map(item => [item.id, item.title, item.status, item.engine]), [
    [ALPHA, 'Alpha', 'idle', 'grok'],
    [BETA, 'Beta', 'busy', 'grok'],
  ]);
  assert.equal(sessions.some(item => item.id === SECRET || item.title === 'Secret'), false);
  const alpha = sessions.find(item => item.id === ALPHA);
  const beta = sessions.find(item => item.id === BETA);
  assert.equal(alpha?.metadata.waitingFor, 'input');
  assert.equal(beta?.metadata.waitingFor, 'input');
  assert.equal(beta?.metadata.pinnedRank, 0);
  assert.equal(beta?.metadata.latestTurn?.statusEvidence, 'message.isStreaming');
  assert.equal(alpha?.sendBlocked, '');
  assert.equal((await bridge.projects()).length, 0);
  const waiting = await bridge.listWaiting();
  assert.deepEqual(waiting.map(item => item.sessionId).sort(), [ALPHA, BETA].sort());
});

test('reads turns, widgets as question cards, and streaming replies', async () => {
  const bridge = new GrokBridge({ home });
  const alpha = await bridge.read(ALPHA);
  assert.equal(alpha.session?.title, 'Alpha');
  assert.deepEqual(alpha.turns.map(item => [item.userPrompt, item.assistantReply, item.status]), [
    ['Hello', 'Hi there', 'completed'],
    ['Pick one', '', 'completed'],
  ]);
  const card = alpha.turns[1]?.approvals?.[0];
  assert.equal(card?.kind, 'input');
  assert.equal(card?.title, 'Which?');
  assert.deepEqual(card?.decisions, ['Yes', 'No']);
  assert.equal(card?.questions?.[0]?.freeform, true);
  assert.equal(Object.getPrototypeOf(alpha.turns[0]).constructor.name, 'UnifiedTurn');

  const beta = await bridge.read(BETA);
  assert.equal(beta.session?.status, 'busy');
  assert.equal(beta.turns[0]?.status, 'running');
  assert.equal(beta.turns[0]?.statusEvidence, 'message.isStreaming');
  assert.equal(beta.turns[0]?.messages[0]?.status, 'streaming');
  assert.equal(beta.turns[0]?.assistantReply, 'Working');
});

test('usage is the desktop cache, as percents, with the plan name', async () => {
  const usage = await new GrokBridge({ home }).usage();
  assert.equal(usage.available, true);
  assert.equal(usage.plan, 'Test Plan');
  assert.equal(usage.windows?.[0]?.id, 'weekly');
  assert.equal(usage.windows?.[0]?.usedPercent, 25);
  assert.equal(usage.windows?.[1]?.id, 'on-demand');
  assert.equal(usage.windows?.[1]?.usedPercent, 10);
});

test('the Open-in-desktop link is the official agent deep link', () => {
  assert.equal(DEEP_LINK(ALPHA), `grokbot://app/v1/agent?id=${encodeURIComponent(ALPHA)}`);
});

test('a model, effort, or permission change is refused and nothing is sent', async () => {
  const bridge = new GrokBridge({ home });
  assert.throws(() => { bridge.send(ALPHA, { prompt: 'hi', model: 'x', attachments: [] }); }, error => {
    assert.match(String(error), new RegExp(SETTINGS_BLOCK));
    return true;
  });
  await assert.rejects(() => bridge.create({ prompt: 'hi', reasoningEffort: 'high', attachments: [] }), error => {
    assert.match(String(error), new RegExp(SETTINGS_BLOCK));
    return true;
  });
});

test('parseTranscript splits user messages from send-message replies', () => {
  const { turns, streaming } = parseTranscript([
    { kind: 'message', id: 'u', role: 'user', content: 'Q', isStreaming: false, timestampMs: 1 },
    { kind: 'send-message', id: 'a', message: { type: 'text', content: 'A' }, timestampMs: 2 },
    { kind: 'notice', id: 'n', text: 'Note', timestampMs: 3 },
  ]);
  assert.equal(streaming, false);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.userPrompt, 'Q');
  assert.equal(turns[0]?.assistantReply, 'A');
  assert.equal(turns[0]?.steps.some(step => step.type === 'notice'), true);
});

test('a trailing user message without a reply is running if it is recent', () => {
  const recent = Date.now() - 1000;
  const { turns, streaming } = parseTranscript([
    { kind: 'message', id: 'u', role: 'user', content: 'Q', isStreaming: false, timestampMs: recent },
  ]);
  assert.equal(streaming, true);
  assert.equal(turns[0]?.status, 'running');
  assert.equal(turns[0]?.assistantReply, '');
});

test('an old trailing user message without a reply is settled', () => {
  const { turns, streaming } = parseTranscript([
    { kind: 'message', id: 'u', role: 'user', content: 'Q', isStreaming: false, timestampMs: Date.now() - 10 * 60_000 },
  ]);
  assert.equal(streaming, false);
  assert.equal(turns[0]?.status, 'completed');
});

test('a follow-up user message settles the previous empty turn and keeps the reply on the latest', () => {
  const { turns, streaming } = parseTranscript([
    { kind: 'message', id: 'u1', role: 'user', content: 'Count', isStreaming: false, timestampMs: Date.now() - 2000 },
    { kind: 'message', id: 'u2', role: 'user', content: 'Stop', isStreaming: false, timestampMs: Date.now() - 1000 },
    { kind: 'send-message', id: 'a2', message: { type: 'text', content: 'done' }, timestampMs: Date.now() },
  ]);
  assert.equal(streaming, false);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.userPrompt, 'Count');
  assert.equal(turns[0]?.assistantReply, '');
  assert.equal(turns[0]?.status, 'completed');
  assert.equal(turns[1]?.userPrompt, 'Stop');
  assert.equal(turns[1]?.assistantReply, 'done');
  assert.equal(turns[1]?.status, 'completed');
});

test('status says connected only while the app runs and is signed in, and sendBlockedReason names what is off', async () => {
  const bridge = new GrokBridge({ home });
  // No pid in desktop-status.json: the app is not running, whatever the console used to say.
  assert.equal(bridge.available, true, 'the data is here, which is what used to pass for connected');
  let status = await bridge.status();
  assert.equal(status.connected, false);
  assert.equal(status.error, 'Grok Bot 桌面版没有在运行');
  assert.equal(await bridge.sendBlockedReason(), 'Grok Bot 桌面版没有在运行', 'the composer is gated with the reason');

  const statusFile = path.join(home, 'desktop-status.json');
  const original = fs.readFileSync(statusFile, 'utf8');
  try {
    // Running (this process stands in for the app) and signed in: connected, no error.
    fs.writeFileSync(statusFile, JSON.stringify({ version: 1, pid: process.pid, signedIn: true, appVersion: '1.4.0' }));
    status = await bridge.status();
    assert.equal(status.connected, true);
    assert.equal(status.error, undefined);

    // Signed out: not connected, and it says so.
    fs.writeFileSync(statusFile, JSON.stringify({ version: 1, pid: process.pid, signedIn: false, appVersion: '1.4.0' }));
    status = await bridge.status();
    assert.equal(status.connected, false);
    assert.equal(status.error, 'Grok Bot 桌面版还没有登录');
  } finally { fs.writeFileSync(statusFile, original); bridge.dispose(); }
});

test('a turn that runs in the desktop is handed to the run service, which reports how it ended', async () => {
  const bridge = new GrokBridge({ home });
  const answered: Array<{ title: string; localId: string; text: string }> = [];
  // The driver's own send is replaced: the test is about what the bridge does afterwards.
  Object.assign(bridge, { desktop: {
    send: async (session: { title: string; localId: string }, text: string) => { answered.push({ ...session, text }); return { ok: true, cleared: true }; },
    check: async () => ({ available: true }),
  } });
  const entries = [
    { kind: 'message', id: 'u1', role: 'user', content: 'Hello', isStreaming: false, timestampMs: 1000, seq: 1 },
    { kind: 'send-message', id: 's1', message: { type: 'text', content: 'Hi there' }, timestampMs: 1100, seq: 2 },
  ];
  writeBlob(persist, accountKey(ACCOUNT, `transcript.replicas.${ALPHA}`), { entries });

  const emitter = bridge.send(ALPHA, { prompt: 'Think about it', attachments: [] });
  const warnings: Array<{ message?: string; awaitingEnd?: boolean }> = [];
  emitter.on('warning', data => warnings.push(data));
  // The desktop records the message, and starts streaming its answer.
  writeBlob(persist, accountKey(ACCOUNT, `transcript.replicas.${ALPHA}`), { entries: [
    ...entries,
    { kind: 'message', id: 'u3', role: 'user', content: 'Think about it', isStreaming: false, timestampMs: 5000, seq: 3 },
    { kind: 'message', id: 'a3', role: 'assistant', content: 'Let me', isStreaming: true, timestampMs: 5100, seq: 4 },
  ] });
  await new Promise(resolve => setTimeout(resolve, 400));

  assert.equal(answered.length, 1, 'the message went through the desktop once');
  assert.equal(answered[0]?.title, 'Alpha');
  assert.equal(answered[0]?.localId, ALPHA);
  assert.ok(warnings.some(item => item.awaitingEnd === true), 'the running turn is handed off for the run service to follow');
  assert.ok(emitter.turnId, 'the native turn is named so the record can be matched');
  bridge.dispose();
});

test('answering a card that is no longer the pending one is refused instead of answering the pending one', async () => {
  const bridge = new GrokBridge({ home });
  // Its own transcript: a question card is pending.
  writeBlob(persist, accountKey(ACCOUNT, `transcript.replicas.${ALPHA}`), { entries: [
    { kind: 'message', id: 'u2', role: 'user', content: 'Pick one', isStreaming: false, timestampMs: 2000, seq: 3 },
    { kind: 'send-message', id: 's2', message: { type: 'widget', widget: { prompt: 'Which?', options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }], allowCustom: true } }, timestampMs: 2100, seq: 4 },
  ] });
  const calls: Array<[string, string | null]> = [];
  Object.assign(bridge, { desktop: {
    check: async () => ({ available: true }),
    answer: async (_session: unknown, question: string, option: string | null) => { calls.push([question, option]); return { ok: true }; },
  } });
  await assert.rejects(bridge.decideNative(ALPHA, 'stale-card', 'Yes'), /审批不存在或已失效/);
  assert.equal(calls.length, 0, 'nothing was answered in the desktop');
  await bridge.decideNative(ALPHA, 's2', 'Yes');
  assert.deepEqual(calls, [['Which?', 'Yes']], 'the pending card is answered with the chosen option');
  bridge.dispose();
});
