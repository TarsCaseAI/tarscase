const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { client, PROTOCOL_VERSION } = require('@agentclientprotocol/sdk');
const { createEngineAgent } = require('../src/acp-agent.cjs');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { setTimeout: delay } = require('node:timers/promises');

test('an ACP client resumes a native session and receives only new message chunks', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-acp-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const thread = '12345678-1234-4321-8123-123456789abc';
  for (const engine of ['codex', 'claude', 'deepseek']) {
    const cli = path.join(cwd, engine + '.cjs');
    fs.writeFileSync(
      cli,
      `
      const assert = require('node:assert/strict');
      const prompt = require('node:fs').readFileSync(0, 'utf8');
      assert.equal(prompt, 'continue');
      assert(process.argv.includes('${thread}'));
      const send = event => console.log(JSON.stringify(event));
      if ('${engine}' === 'codex') {
        send({type:'thread.started',thread_id:'${thread}'});
        send({type:'item.updated',item:{type:'todo_list',items:[{text:'Check files',completed:false}]}});
        send({type:'item.completed',item:{type:'agent_message',text:'response'}});
      } else {
        if ('${engine}' === 'claude') {
          const todo = content => ({type:'tool_use',id:'todo',name:'TodoWrite',input:{todos:[{content,status:'pending'}]}});
          send({type:'assistant',message:{content:[todo('Check files')]}});
          send({type:'assistant',parent_tool_use_id:'child',message:{content:[todo('Child task')]}});
        }
        send({type:'result',subtype:'success',session_id:'${thread}',result:'response'});
      }
    `,
    );
    const command = { engine, file: process.execPath, prefix: [cli] };
    const agent = createEngineAgent({
      command,
      task: { id: 'task', folder: cwd, project: null, engine },
      thread,
    });
    const updates = [];
    const peer = client({ name: 'test-client' })
      .onNotification('session/update', ({ params }) => updates.push(params))
      .connect(agent);
    try {
      const init = await peer.agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      assert.ok(init.agentCapabilities.sessionCapabilities.resume);
      assert.equal(
        init.agentCapabilities.promptCapabilities.image,
        engine !== 'deepseek',
      );
      await peer.agent.request('session/resume', {
        sessionId: 'task',
        cwd,
        mcpServers: [],
      });
      const result = await peer.agent.request('session/prompt', {
        sessionId: 'task',
        prompt: [{ type: 'text', text: 'continue' }],
      });
      assert.equal(result.stopReason, 'end_turn');
      const plans = updates.filter(p => p.update.sessionUpdate === 'plan').map(p => p.update.entries);
      assert.deepEqual(plans, engine === 'deepseek' ? [] : [[{content:'Check files', status:'pending', priority:'medium'}]]);
      assert.deepEqual(
        updates
          .filter((p) => p.update.sessionUpdate === 'agent_message_chunk')
          .map((p) => [p.sessionId, p.update.content.text]),
        [['task', 'response']],
      );
    } finally {
      peer.close();
    }
  }
});

test('an oversized engine output line fails its turn before another record is accepted', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-line-limit-'));
  const store = new Workspace(root);
  t.after(async () => {
    store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  });
  const script = "process.stdin.resume(); process.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 1, 120)); console.log(); console.log(JSON.stringify({type:'result',result:'ignored'}))";
  const runner = new Runner(store, () => ({ file: process.execPath, prefix: ['-e', script, '--'] }));
  const task = store.createChat('oversized', 'claude').id;
  runner.submit(task, 'hello');
  const deadline = Date.now() + 15000;
  while (runner.latest(task).state === 'running' && Date.now() < deadline) await delay(20);
  assert.equal(runner.latest(task).state, 'failed');
  assert.match(runner.latest(task).detail, /16 MiB/);
});

test('cancelling an ACP turn stops its process and holds the next queued message', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-acp-stop-'));
  const store = new Workspace(cwd);
  t.after(() => {
    store.close();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const runner = new Runner(store, () => ({
    file: process.execPath,
    prefix: ['-e', 'setInterval(() => {}, 1000)', '--'],
  }));
  for (const waitForStart of [false, true]) {
    const task = store.createChat('stop').id;
    runner.submit(task, 'first');
    const second = runner.submit(task, 'queued');
    const deadline = Date.now() + 5000;
    while (waitForStart && !runner.status(task).pid && Date.now() < deadline)
      await delay(10);
    if (waitForStart) assert.ok(runner.status(task).pid);
    await runner.stop(task);
    while (runner.status(task).state === 'running' && Date.now() < deadline)
      await delay(10);
    assert.equal(runner.status(task).state, 'interrupted');
    assert.deepEqual(
      runner.pending(task).map((row) => row.id),
      [second],
    );
  }
});
