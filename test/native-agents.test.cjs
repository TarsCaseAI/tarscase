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

for (const engine of ['deepseek', 'kimi']) {
  test(engine + ' uses its bundled agent and restores history on a second turn', { skip: process.platform !== 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-native-'));
    const store = new Workspace(dir);
    const calls = [];
    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [] }));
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
    engines.saveProfile(store, vault, engine, { key });
    const runner = new Runner(store, (id, model) => ({
      ...engines.command(store, vault, id, model),
      baseUrl: 'http://127.0.0.1:' + server.address().port + (id === 'kimi' ? '/v1' : ''),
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
    const models = engine === 'kimi' ? ['k3', 'k3.1-pro'] : ['deepseek-flash', 'deepseek-v4-pro'];
    let thread;
    for (const [index, model] of models.entries()) {
      const prompt = index ? 'remember the first note' : 'a brand new note';
      const id = runner.submit(task, prompt, [], randomUUID(), 'ask', { model });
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
