const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { agent, PROTOCOL_VERSION, RequestError } = require('@agentclientprotocol/sdk');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const managed = require('../src/managed-codex.cjs');

async function queueFixture(t, native) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-steer-'));
  const store = new Workspace(root);
  const task = store.createChat('queue').id;
  const prompts = [], requests = [];
  let acknowledge, finish;
  const adapter = agent({ name: 'queue-test' })
    .onRequest('initialize', () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { resume: {} },
        _meta: { lody: { steering: native && { version: 1, transport: 'request', upstreamTurn: 'same', configPolicy: 'active' } } } },
    }))
    .onRequest('session/new', () => ({ sessionId: task }))
    .onRequest('session/resume', () => ({}))
    .onRequest('session/set_mode', () => ({}))
    .onRequest('session/prompt', ({ params }) => {
      prompts.push(params.prompt[0].text);
      return new Promise(resolve => { finish = (reason = 'end_turn') => resolve({ stopReason: reason }); });
    })
    .onNotification('session/cancel', () => finish('cancelled'))
    .onRequest('_lody/session/steer', p => p, ({ params, client }) => {
      requests.push(params);
      if (params.prompt[0].text === 'refuse') throw RequestError.invalidRequest();
      acknowledge = () => client.notify('_lody/session/steer_applied', { sessionId: task, steerId: params.steerId });
      return { outcome: 'injected' };
    });
  const processes = [];
  t.mock.method(managed, 'transport', () => {
    const child = { stream: adapter, closed: false, logTo() {},
      alive: () => !child.closed, close: () => { child.closed = true; } };
    processes.push(child);
    return child;
  });
  const runner = new Runner(store, () => ({ managed: true }));
  t.after(async () => {
    if (runner.sessions.size) await runner.stop(task);
    runner.dropIdleCodex();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const send = (text, images = [], permission = 'ask', options = null) =>
    runner.submit(task, text, images, undefined, permission, options);
  const run = send('first');
  await until(() => prompts.length === 1);
  return { runner, task, run, send, prompts, requests, store, processes, finish: () => finish(),
    ack: () => acknowledge() };
}

test('a queued follow-up reuses Codex and idle collection only counts time after the latest turn', async t => {
  const { runner, task, send, prompts, processes, finish } = await queueFixture(t, true);
  const notifications = [];
  runner.onAttention = event => notifications.push(event.kind);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  send('queued follow-up');
  finish();
  await until(() => prompts.length === 2);
  assert.deepEqual(notifications, []);
  t.mock.timers.tick(21 * 60_000);
  assert.equal(processes.length, 1);
  assert.equal(processes[0].closed, false);
  finish();
  await until(() => runner.latest(task).state === 'done');
  assert.deepEqual(notifications, ['done']);
  t.mock.timers.tick(19 * 60_000);
  assert.equal(processes[0].closed, false);
  t.mock.timers.tick(60_000);
  assert.equal(processes[0].closed, true);
  send('after idle collection');
  await until(() => prompts.length === 3);
  assert.equal(processes.length, 2);
  finish();
  await until(() => runner.latest(task).state === 'done');
  runner.pauseQueues();
  assert.equal(processes[1].closed, true);
});

test('a turn records its latest plan and announces completion with the final reply', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-plan-'));
  const store = new Workspace(root);
  const task = store.createChat('计划').id;
  const adapter = agent({ name: 'plan-test' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: task }))
    .onRequest('session/set_mode', () => ({}))
    .onRequest('session/prompt', async ({ client }) => {
      const update = (value) => client.notify('session/update', { sessionId: task, update: value });
      await update({ sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'in_progress', priority: 'high' }] });
      await update({ sessionUpdate: 'plan', entries: [
        { content: '读代码', status: 'completed', priority: 'high' },
        { content: '改代码', status: 'in_progress', priority: 'high' },
      ] });
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已经改好了。' } });
      return { stopReason: 'end_turn' };
    });
  t.mock.method(managed, 'transport', () => ({ stream: adapter, logTo() {}, alive: () => true, close() {} }));
  const runner = new Runner(store, () => ({ managed: true }));
  const events = [];
  runner.onAttention = (event) => events.push(event);
  t.after(() => {
    runner.dropIdleCodex();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  runner.submit(task, 'hello', [], undefined, 'ask', null);
  await until(() => runner.latest(task)?.state === 'done');
  assert.deepEqual(runner.timeline(task)[0].plan, [
    { content: '读代码', status: 'completed' },
    { content: '改代码', status: 'in_progress' },
  ]);
  assert.deepEqual(events, [{ task, project: null, title: '计划', kind: 'done', text: '已经改好了。' }]);
});

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'queue state did not update');
    await delay(10);
  }
}

test('a queued message with an image steers the same turn once and waits for the applied receipt', async t => {
  const { runner, task, run, send, prompts, requests, ack } = await queueFixture(t, true);
  const first = send('keep queued');
  const png = fs.readFileSync(path.join(__dirname, '../src/icon.png'));
  const selected = send('selected', [png]);
  const steer = () => runner.steerInput(task, selected, run, 'native');
  assert.deepEqual(runner.output(task).pending.map(item => item.steerMode), ['native', 'native']);
  await steer();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].steerId, selected);
  assert.deepEqual(requests[0].prompt.map(block => block.type), ['text', 'image']);
  await assert.rejects(steer);
  assert.throws(() => runner.beginEdit(task, selected));
  await ack();
  await until(() => runner.pending(task).length === 1);
  assert.equal(runner.pending(task)[0].id, first);
  const [turn] = runner.timeline(task);
  assert.deepEqual(turn.steers.map(item => item.prompt), ['selected']);
  assert.equal(runner.promptWithSteers(turn), 'first\n\n引导：selected');
  assert.deepEqual(runner.images(task, selected)[0].bytes, png);
  assert.throws(() => runner.images(runner.workspace.createChat('other').id, selected));
  await ack();
  assert.equal(runner.steers(run).length, 1);
  assert.deepEqual(prompts, ['first']);
  assert.equal(runner.latest(task).id, run);
});

test('different permissions and model choices stay with the queued message', async t => {
  const { runner, task, run, send, requests } = await queueFixture(t, true);
  const first = send('full access only in next turn', [], 'full');
  const second = send('use chosen model', [], 'ask', { model: 'other-model' });
  assert.deepEqual(runner.output(task).pending.map(item => item.steerMode), ['interrupt', null]);
  await assert.rejects(runner.steerInput(task, first, run, 'native'));
  await assert.rejects(runner.steerInput(task, second, run, 'interrupt'));
  assert.deepEqual(requests, []);
  assert.equal(runner.pending(task)[0].permission, 'full');
});

test('a refused steer stays queued and an unconfirmed steer cannot be replayed after reopening', async t => {
  const { runner, task, run, send, store } = await queueFixture(t, true);
  const first = send('refuse'), next = send('unconfirmed');
  await assert.rejects(runner.steerInput(task, first, run, 'native'));
  assert.equal(runner.output(task).pending[0].steerMode, 'native');
  await runner.steerInput(task, next, run, 'native');
  await runner.stop(task);
  runner.withdraw(task, first);
  const recovered = new Runner(store, () => { throw Error('unexpected dispatch'); });
  assert.throws(() => recovered.resumeQueue(task), /引导/);
  assert.equal(recovered.pending(task)[0].id, next);
  recovered.withdraw(task, next);
  assert.deepEqual(recovered.pending(task), []);
});

test('an engine without native steering interrupts only for the displayed queue head', async t => {
  const { runner, task, run, send, prompts } = await queueFixture(t, false);
  const first = send('next'), second = send('later');
  assert.deepEqual(runner.output(task).pending.map(item => item.steerMode), ['interrupt', null]);
  await assert.rejects(runner.steerInput(task, second, run, 'interrupt'));
  await runner.steerInput(task, first, run, 'interrupt');
  await until(() => prompts.length === 2);
  assert.deepEqual(prompts, ['first', 'next']);
  await assert.rejects(runner.steerInput(task, second, run, 'interrupt'));
  assert.equal(runner.latest(task).id, first);
  assert.equal(runner.pending(task)[0].id, second);
});
