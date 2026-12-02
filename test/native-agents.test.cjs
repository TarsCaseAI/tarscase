const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const src = path.join(process.env.TARSCASE_TEST_APP_ASAR || path.resolve(__dirname, '..'), 'src');
const { Workspace } = require(path.join(src, 'workspace.cjs'));
const { Runner } = require(path.join(src, 'runner.cjs'));
const engines = require(path.join(src, 'engines.cjs'));

test('a custom Codex connection uses the selected endpoint and keeps existing chat bindings', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-api-'));
  const store = new Workspace(root), login = new (require(path.join(src, 'codex-login.cjs')).CodexLogin)();
  let apiKey = 'fixture-key';
  const vault = { seal: () => 'sealed-key', open: () => apiKey };
  const calls = [];
  let holdNextRequest;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'fixture-first' }, { id: 'fixture-second' }] }));
    }
    if (req.url !== '/v1/responses') { res.writeHead(404); return res.end(); }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    calls.push({ model: body.model, auth: req.headers.authorization, at: performance.now(), input: JSON.stringify(body.input) });
    if (holdNextRequest) {
      holdNextRequest();
      holdNextRequest = null;
      return;
    }
    const id = 'resp_fixture';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant',
        id: 'msg_fixture', content: [{ type: 'output_text', text: 'fixture response' }] } },
      { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const runner = new Runner(store, (id, model, task) => engines.command(store, vault, id, model, task));
  let task;
  t.after(async () => {
    if (task && runner.latest(task.id)?.state === 'running') await runner.stop(task.id);
    runner.dropIdleCodex();
    server.closeAllConnections(); server.close(); login.cancelAll(); store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 });
  });
  const old = store.createChat('old', 'codex');
  await login.start(store, null, 'key', 'fixture-key', baseUrl, vault);
  task = store.createChat('new', 'codex');
  assert.ok(task.codex_profile);
  assert.equal(store.task(old.id).codex_profile, null);
  assert.equal((await login.status(store, task.id)).baseUrl, baseUrl);
  await assert.rejects(login.start(store, task.id, 'key', 'fixture-key', baseUrl + '/other', vault), /绑定/);
  const catalog = await require(path.join(src, 'acp-client.cjs')).modelCatalog(engines.command(store, vault, 'codex', null, task), root);
  assert.deepEqual(catalog.models.map(m => m.id), ['fixture-first', 'fixture-second']);
  async function send(prompt, permission = 'ask', model = 'fixture-second') {
    const start = performance.now();
    const run = runner.submit(task.id, prompt, [], randomUUID(), permission, { model });
    const pid = runner.latest(task.id).pid;
    const until = Date.now() + 90000;
    let row;
    do { await delay(50); row = store.db.prepare('SELECT * FROM runs WHERE id=?').get(run); }
    while ((!row || row.state === 'running') && Date.now() < until);
    assert.equal(row?.state, 'done', row?.detail || 'No model response');
    const call = calls.find(c => c.input.includes(prompt));
    assert.equal(call?.model, model);
    assert.equal(call.auth, 'Bearer ' + apiKey);
    assert.equal(runner.reply(row), 'fixture response');
    t.diagnostic(prompt + ' to first model request: ' + Math.round(call.at - start) + ' ms');
    return { ...row, pid };
  }
  const first = await send('fixture first prompt');
  const follow = await send('fixture follow-up');
  assert.equal(follow.thread, first.thread);
  assert.equal(follow.guard, first.guard, 'Consecutive turns should use the same guarded Codex process');
  const changed = await send('fixture changed permission', 'full');
  assert.notEqual(changed.guard, first.guard);
  assert.equal(changed.thread, first.thread);
  // Terminate only the guard this test launched, modelling an idle adapter crash.
  assert.ok(changed.pid > 0);
  process.kill(changed.pid);
  const ownership = require(path.join(src, 'process-guard.cjs')).ownership;
  const deadline = Date.now() + 10000;
  while (ownership(changed) !== 'gone' && Date.now() < deadline) await delay(50);
  assert.equal(ownership(changed), 'gone');
  const recovered = await send('fixture recovered prompt', 'full');
  assert.notEqual(recovered.guard, changed.guard);
  assert.equal(recovered.thread, first.thread);
  const received = new Promise(resolve => { holdNextRequest = resolve; });
  const waiting = runner.submit(task.id, 'fixture wait for stop', [], randomUUID(), 'full', { model: 'fixture-second' });
  assert.equal(runner.latest(task.id).guard, recovered.guard);
  await Promise.race([received, delay(10000, null, { ref: false }).then(() => { throw Error('Missing model request'); })]);
  await runner.stop(task.id);
  assert.equal(runner.latest(task.id).id, waiting);
  assert.equal(runner.latest(task.id).state, 'interrupted');
  assert.equal(ownership(recovered), 'gone');
  const restarted = await send('fixture after stop', 'full');
  assert.equal(restarted.thread, first.thread);
  assert.notEqual(restarted.guard, recovered.guard);
  apiKey = 'rotated-fixture-key';
  const rotated = await send('fixture after key rotation', 'full');
  assert.equal(rotated.thread, first.thread);
  assert.notEqual(rotated.guard, restarted.guard);
  const switched = await send('fixture after model switch', 'full', 'fixture-first');
  assert.equal(switched.thread, first.thread);
  assert.notEqual(switched.guard, rotated.guard);
});

// Drive the unmodified provider runtimes against local model APIs, including a process restart.
function reply(res, body, anthropic) {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, usage: { input_tokens: 8, output_tokens: 1 } };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (anthropic) {
    for (const event of [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'native reply' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  } else {
    for (const choice of [
      { delta: { role: 'assistant', content: 'native reply' }, finish_reason: null },
      { delta: {}, finish_reason: 'stop' },
    ]) res.write('data: ' + JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk',
      created: 1, model: body.model, choices: [{ index: 0, ...choice }] }) + '\n\n');
    res.write('data: [DONE]\n\n');
  }
  res.end();
}

for (const [engine, login] of [['deepseek', false], ['kimi', false], ['kimi', true]]) {
  test(engine + (login ? ' with a signed-in runtime' : ' with an API key') + ' restores history on a second turn', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-native-'));
    const store = new Workspace(dir);
    const calls = [];
    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'team-reasoner' }] }));
      }
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts));
      calls.push({ body, path: req.url, auth: req.headers.authorization || req.headers['x-api-key'] });
      reply(res, body, req.url.includes('/messages'));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const key = 'sk-' + 'a'.repeat(32);
    const vault = { seal: () => 'encrypted', open: () => key };
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    const input = engine === 'deepseek' ? { key, baseUrl } : { key };
    if (engine === 'deepseek') await engines.verifyDeepSeek(store, input);
    if (login) {
      const home = path.join(store.data, 'agent-sessions', 'kimi');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'config.toml'), [
        'default_model="small"', '[providers.fixture]', 'type="kimi"',
        'base_url=' + JSON.stringify(baseUrl + '/v1'), 'api_key=' + JSON.stringify(key),
        '[models.small]', 'provider="fixture"', 'model="k3"', 'max_context_size=32000',
        '[models.large]', 'provider="fixture"', 'model="k3.1-pro"', 'max_context_size=64000',
        'capabilities=["thinking"]', 'support_efforts=["low","high"]',
      ].join('\n'));
      engines.kimiConnected(store);
      const catalog = await require(path.join(src, 'acp-client.cjs')).modelCatalog(engines.command(store, vault, 'kimi'), dir);
      assert.equal(catalog.model, 'small');
      assert.deepEqual(catalog.models.find(m => m.id === 'small').efforts, []);
      assert.ok(catalog.models.find(m => m.id === 'large').efforts.includes('high'));
    } else engines.saveProfile(store, vault, engine, input);
    const runner = new Runner(store, (id, model) => ({
      ...engines.command(store, vault, id, model),
      ...(id === 'kimi' && { baseUrl: baseUrl + '/v1' }),
    }));
    const task = store.createChat('native', engine).id;
    t.after(async () => {
      if (runner.latest(task)?.state === 'running') await runner.stop(task);
      server.closeAllConnections();
      server.close();
      store.close();
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    });
    if (engine === 'deepseek')
      store.db.prepare("INSERT INTO runs(id,task,prompt,reply,state,started,thread) VALUES(?,?,?,?,'done',1,?)")
        .run(randomUUID(), task, 'old question', 'old answer', randomUUID());
    const models = engine === 'kimi' ? ['k3', 'k3.1-pro'] : ['deepseek-flash', 'team-reasoner'];
    let thread;
    for (const [index, model] of models.entries()) {
      const prompt = index ? 'remember the first note' : 'a brand new note';
      const id = runner.submit(task, prompt, [], randomUUID(), 'ask', login ?
        { model: index ? 'large' : 'small', effort: index ? 'high' : null } : { model });
      const deadline = Date.now() + 65000;
      let row;
      do {
        await delay(50);
        row = store.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
      } while ((!row || row.state === 'running') && Date.now() < deadline);
      assert.equal(row?.state, 'done', row?.detail || 'No model response');
      assert.match(runner.reply(row), /native reply/);
      const call = calls.findLast(c => JSON.stringify(c.body.messages).includes(prompt));
      assert.equal(call?.body.model, model);
      assert.ok(call.auth?.includes(key));
      if (index) {
        assert.equal(row.thread, thread);
        assert.ok(call.body.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('a brand new note')),
          'The resumed model request must include the first user message.');
      } else if (engine === 'deepseek') {
        assert.match(JSON.stringify(call.body.messages), /old answer/);
      }
      assert.ok(row.thread);
      thread = row.thread;
    }
  });
}
