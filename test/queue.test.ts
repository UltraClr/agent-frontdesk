import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineEvents } from '../src/server/types.js';
import { errorField } from '../src/shared/guards.js';
import { fake } from './support.js';
import type { Engine, History, UnifiedSession } from '../src/shared/contract.js';
import { PluginHost } from '../src/server/core/plugin-host.js';
import { EventHub } from '../src/server/core/event-hub.js';
import { QUEUE_CAP, RunService } from '../src/server/core/run-service.js';

function provider(): Engine & { busy: boolean } {
  const engine = {
    id: 'fixture', label: 'Fixture', capabilities: { interrupt: true }, busy: true,
    status: async () => ({ connected: true }), models: async () => [], list: async () => [],
    read: async (): Promise<History> => fake<History>({ session: fake<UnifiedSession>({ status: engine.busy ? 'busy' : 'idle' }), turns: [] }),
    create: async () => ({ id: 'new-session', isNew: true }),
    send() { return new EngineEvents(); },
  };
  return engine;
}

test('the workbench queue persists across a restart and restores unsent items', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-queue-'));
  const file = path.join(dir, '.frontdesk-queue.json');
  const host = new PluginHost(), engine = provider(); host.register(engine);
  const first = new RunService(host, new EventHub(), { queueFile: file });
  first.start('fixture', 'session', { prompt: 'running', attachments: [] });
  const queued = first.enqueue('fixture', 'session', { prompt: 'after this turn', attachments: [] });
  assert.equal(first.queueDurable, true);
  assert.equal(first.queued('fixture', 'session').length, 1);
  first.dispose();
  const second = new RunService(host, new EventHub(), { queueFile: file });
  assert.equal(second.queueDurable, true);
  assert.deepEqual(second.queued('fixture', 'session').map(item => item.prompt), ['after this turn']);
  assert.equal(second.queued('fixture', 'session')[0]?.id, queued.id);
  second.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the workbench queue refuses a twenty-first item', () => {
  const host = new PluginHost(); host.register(provider());
  const service = new RunService(host, new EventHub());
  service.start('fixture', 'session', { prompt: 'running', attachments: [] });
  for (let i = 0; i < QUEUE_CAP; i++) service.enqueue('fixture', 'session', { prompt: `item ${i}`, attachments: [] });
  assert.equal(service.queued('fixture', 'session').length, QUEUE_CAP);
  assert.throws(() => service.enqueue('fixture', 'session', { prompt: 'overflow', attachments: [] }), err => errorField(err, 'status') === 429);
  service.dispose();
});

test('without a queue file the workbench queue is not durable', () => {
  const host = new PluginHost(); host.register(provider());
  const service = new RunService(host, new EventHub());
  assert.equal(service.queueDurable, false);
  service.start('fixture', 'session', { prompt: 'running', attachments: [] });
  service.enqueue('fixture', 'session', { prompt: 'held', attachments: [] });
  assert.equal(service.queueDurable, false);
  service.dispose();
});

test('a queue that never held anything writes no file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontdesk-queue-empty-')), file = path.join(dir, '.frontdesk-queue.json');
  const host = new PluginHost(); host.register(provider());
  const service = new RunService(host, new EventHub(), { queueFile: file });
  assert.equal(service.queueDurable, true);
  service.dispose();
  assert.equal(fs.existsSync(file), false, 'a start and a stop with nothing waiting write nothing');
  // Once a file is there, it is kept current: emptied when the last message went out.
  const again = new RunService(host, new EventHub(), { queueFile: file });
  again.enqueue('fixture', 'session', { prompt: 'held', attachments: [] });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 1);
  again.dequeue('fixture', 'session', again.queued('fixture', 'session')[0]!.id);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 0);
  again.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});
