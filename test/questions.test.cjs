const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { agent, PROTOCOL_VERSION } = require('@agentclientprotocol/sdk');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const managed = require('../src/managed-codex.cjs');

const schema = { type: 'object', properties: {
  question_0: { type: 'string', title: 'question_0', description: '如何发布？',
    oneOf: [{ const: 'release', title: '发布正式版' }, { const: 'push', title: '仅推送' }] },
  question_0_note: { type: 'string', _meta: { lody: { elicitation: { version: 1, customAnswerFor: 'question_0' } } } },
} };

async function until(check) {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail('等待提问状态超时');
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-question-'));
  const store = new Workspace(root);
  const task = store.createChat('提问').id;
  const prompts = [];
  let peer, finish, capabilities;
  const adapter = agent({ name: 'questions-test' })
    .onRequest('initialize', ({ params }) => {
      capabilities = params.clientCapabilities;
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: { resume: {} } } };
    })
    .onRequest('session/new', () => ({ sessionId: task }))
    .onRequest('session/resume', () => ({}))
    .onRequest('session/set_mode', () => ({}))
    .onRequest('session/prompt', ({ client, params }) => {
      peer = client;
      prompts.push(params.prompt.at(-1).text);
      return new Promise(resolve => { finish = reason => resolve({ stopReason: reason }); });
    })
    .onNotification('session/cancel', () => finish('cancelled'));
  t.mock.method(managed, 'transport', () => ({ stream: adapter, close() {} }));
  const runner = new Runner(store, () => ({ managed: true }));
  t.after(async () => {
    if (runner.sessions.size) await runner.stop(task);
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const run = runner.submit(task, '开始');
  await until(() => {
    const state = runner.status(task);
    assert.equal(state.state, 'running', state.detail);
    return peer;
  });
  assert.deepEqual(capabilities.elicitation?.form, {});
  return { task, run, runner, prompts, finish: () => finish('end_turn'),
    dropped: () => peer.notify('session/update', { sessionId: task, update: {
      sessionUpdate: 'notice', severity: 'warning', title: 'Answer not sent',
    } }),
    ask: (overrides, options) => peer.request('elicitation/create', {
      sessionId: task, mode: 'form', message: 'Input requested', requestedSchema: schema,
      _meta: { codex: { delivery: 'async' } }, ...overrides,
    }, options),
    question: () => until(() => runner.output(task).question),
  };
}

test('the selected option or custom answer reaches only the originating ACP request', async t => {
  const f = await fixture(t);
  const before = f.runner.output(f.task, null, { summary: true }).cursor;
  const first = f.ask(), second = f.ask();
  const q = await f.question();
  assert.equal(f.runner.output(f.task, null, { summary: true, cursor: before }).question.id, q.id);
  assert.throws(() => f.runner.answerQuestion('other task', f.run, q.id, { question_0: 'push' }));
  assert.throws(() => f.runner.answerQuestion(f.task, f.run, q.id, { question_0: 'invalid' }));
  f.runner.answerQuestion(f.task, f.run, q.id, { question_0: 'push' });
  assert.deepEqual(await first, { action: 'accept', content: { question_0: 'push' } });
  assert.throws(() => f.runner.answerQuestion(f.task, f.run, q.id, { question_0: 'release' }));
  const next = await f.question();
  f.runner.answerQuestion(f.task, f.run, next.id, { question_0_note: '稍后再说' });
  assert.deepEqual(await second, { action: 'accept', content: { question_0_note: '稍后再说' } });
  const skipped = f.ask({ _meta: {} });
  f.runner.answerQuestion(f.task, f.run, (await f.question()).id, null);
  assert.equal((await skipped).action, 'cancel');
  assert.equal(f.runner.output(f.task).question, undefined);
  await f.dropped();
  await until(() => f.runner.timeline(f.task)[0].reply?.includes('回答未送达'));
});

test('blocking and secret forms expire with their request, and cannot be answered as a new message', async t => {
  const f = await fixture(t);
  assert.equal((await f.ask({ sessionId: 'different session' })).action, 'cancel');
  const blocking = f.ask({ _meta: {}, requestedSchema: { type: 'object', properties: {
    one: { type: 'string', title: '第一项' }, two: { type: 'string', title: '第二项' },
  }, required: ['one','two'] } });
  const q = await f.question();
  assert.throws(() => f.runner.answerQuestion(f.task, f.run, q.id, { one: 'A' }));
  f.runner.answerQuestion(f.task, f.run, q.id, { one: 'A', two: 'B' });
  assert.deepEqual((await blocking).content, { one: 'A', two: 'B' });
  const secret = f.ask({ requestedSchema: { type: 'object', properties: {
    one: { type: 'string', _meta: { lody: { elicitation: { version: 1, secret: true } } } },
  } } }).catch(() => {});
  assert.equal((await f.question()).fields[0].secret, true);
  const pending = f.ask({ _meta: {} }).catch(() => {});
  f.finish();
  await Promise.all([pending, secret]);
  await until(() => !f.runner.sessions.size);
  assert.equal(f.runner.output(f.task).question, undefined);
});

test('after a completed turn its unanswered async form can send one explicit follow-up', async t => {
  const f = await fixture(t);
  const ctrl = new AbortController();
  const request = f.ask({}, { cancellationSignal: ctrl.signal }).catch(() => {});
  const q = await f.question();
  ctrl.abort();
  f.finish();
  await request;
  await until(() => !f.runner.sessions.size);
  const later = await f.question();
  assert.equal(later.id, q.id);
  assert.equal(later.followUp, true);
  assert.deepEqual(f.prompts, ['开始']);
  assert.throws(() => f.runner.answerQuestion(f.task, f.run, q.id, { question_0: 'push' }, false));
  f.runner.answerQuestion(f.task, f.run, q.id, { question_0: 'push' }, true, 'ask');
  await until(() => f.prompts.length === 2);
  assert.match(f.prompts[1], /如何发布？[\s\S]+仅推送/);
  assert.throws(() => f.runner.answerQuestion(f.task, f.run, q.id, { question_0: 'release' }, true, 'ask'));
});
