const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { invocation } = require('../src/engines.cjs');

async function until(read) {
  for (let n = 0; n < 200; n++) {
    const result = read();
    if (result) return result;
    await delay(20);
  }
  assert.fail('timed out waiting for the engine');
}

test('Codex pauses for a decision and applies the queued mode on resume', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-permissions-'));
  const store = new Workspace(root);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const cli = path.join(root, 'codex.cjs');
  fs.writeFileSync(
    cli,
    `
    const assert = require('node:assert/strict');
    assert.ok(process.argv.includes('app-server'));
    const send = (event) => console.log(JSON.stringify(event));
    const thread = { id: 'da613269-f320-4c61-a2a4-55c24b404143' };
    const finish = (text) => {
      send({ method: 'item/completed', params: { threadId: thread.id, item: { type: 'agentMessage', id: 'answer', text } } });
      send({ method: 'turn/completed', params: { threadId: thread.id, turn: { status: 'completed' } } });
    };
    let mode, threadMethod;
    require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
      const { id, method, params, result } = JSON.parse(line);
      if (method === 'initialize') return send({ id, result: {} });
      if (method === 'initialized') return;
      if (method === 'thread/start' || method === 'thread/resume') {
        threadMethod = method;
        mode = [params.approvalPolicy, params.approvalsReviewer, params.sandbox].join('/');
        if (method === 'thread/resume') assert.equal(params.threadId, thread.id);
        const type = { 'danger-full-access': 'dangerFullAccess', 'read-only': 'readOnly' }[params.sandbox];
        return send({ id, result: { thread, model: params.model || 'model-one', approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandbox: {type} } });
      }
      if (method === 'turn/start') {
        send({method:'turn/plan/updated',params:{threadId:thread.id,plan:[{step:'Check status',status:'inProgress'}]}});
        if (params.input[0].text === 'second') {
          assert.equal(threadMethod, 'thread/resume');
          assert.equal(params.threadId, thread.id);
          assert.equal(params.model, 'model-two');
          assert.equal(params.effort, 'xhigh');
          assert.equal(params.serviceTier, 'priority');
        }
        send({ id, result: {turn: {id: 'turn'}} });
        send({ method: 'turn/completed', params: { threadId: 'child-thread', turn: {status: 'completed'} } });
        if (params.input[0].text !== 'first') return finish(mode);
        send({ method: 'item/started', params: { threadId: thread.id, item: {id:'cmd',type:'commandExecution',command:'git status'} } });
        return send({ id: 80, method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, itemId:'cmd', command: 'git status', cwd: process.cwd() } });
      }
      assert.equal(id, 80);
      send({ method: 'item/completed', params: { threadId: thread.id, item: {id:'cmd',type:'commandExecution',command:'git status',status:'declined'} } });
      finish(mode + '/' + result.decision);
    });
  `,
  );
  const runner = new Runner(store, () => ({
    file: process.execPath,
    prefix: [cli],
  }));
  const task = store.createChat('permissions').id;
  const first = runner.submit(task, 'first', [], randomUUID(), 'ask');
  runner.submit(task, 'second', [], randomUUID(), 'full', {
    model: 'model-two',
    effort: 'xhigh',
    tier: 'priority',
  });
  runner.submit(task, 'third', [], randomUUID(), 'auto');
  const approval = await until(() => runner.output(task).approval);
  assert.match(approval.detail, /git status/);
  assert.deepEqual(runner.timeline(task)[0].plan, [{content:'Check status', status:'in_progress'}]);
  assert.equal(runner.output(task).lastModel, 'model-two');
  assert.equal(runner.output(task, null, { summary: true }).runningModel, 'model-one');
  assert.equal(runner.timeline(task)[0].tools[0].approval, 'waiting');
  assert.throws(() =>
    runner.answerApproval(
      store.createChat('other').id,
      first,
      approval.id,
      true,
    ),
  );
  runner.answerApproval(task, first, approval.id, false);
  assert.throws(() => runner.answerApproval(task, first, approval.id, true));
  await until(
    () =>
      runner.history(task).length === 3 && runner.status(task).state === 'done',
  );
  assert.deepEqual(
    runner.timeline(task).map((r) => r.reply),
    [
      'on-request/auto_review/read-only',
      'never/user/danger-full-access',
      'on-request/user/read-only/decline',
    ],
  );
  const tools = runner.timeline(task).at(-1).tools;
  const runs = store.db.prepare('SELECT thread,model_options FROM runs WHERE task=? ORDER BY rowid').all(task);
  assert.equal(new Set(runs.map(row => row.thread)).size, 1);
  assert.deepEqual(runs.map(row => JSON.parse(row.model_options).model), ['model-one', 'model-two', 'model-two']);
  assert.deepEqual(
    tools.map((x) => [x.title, x.status, x.approval]),
    [['git status', 'failed', 'denied']],
  );
});

test('Claude launch uses the selected approval policy and rejects unknown modes', () => {
  const task = { engine: 'claude', project: 'project' };
  for (const [choice, policy] of [
    ['ask', 'manual'],
    ['auto', 'auto'],
    ['full', 'bypassPermissions'],
  ]) {
    const { args } = invocation({}, task, null, [], 'hello', choice);
    assert.equal(args[args.indexOf('--permission-mode') + 1], policy);
  }
  assert.throws(() => invocation({}, task, null, [], 'hello', 'typo'));
});

test('Claude and DeepSeek relay cancelled and one-time approvals through ACP', async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'tarscase-acp-approvals-'),
  );
  const store = new Workspace(root);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const cli = path.join(root, 'approvals.cjs');
  fs.writeFileSync(
    cli,
    `
    const assert = require('node:assert/strict');
    const send = message => console.log(JSON.stringify(message));
    const inputFor = id => ({ file_path: 'note.txt', content: id });
    const ask = id => {
      const input = inputFor(id);
      send({type:'assistant', message:{content:[{type:'tool_use', id, name:'Write', input}]}});
      send({ type: 'control_request', request_id: id,
        request: { subtype: 'can_use_tool', tool_use_id: id, tool_name: 'Write', input } });
    };
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const event = JSON.parse(line);
      if (event.type === 'user') {
        ask('cancelled');
        send({ type:'control_cancel_request', request_id:'cancelled' });
        return ask('one');
      }
      const {request_id, response} = event.response;
      send({type:'user', message:{content:[{type:'tool_result',tool_use_id:request_id,is_error:response.behavior==='deny'}]}});
      if (request_id === 'one') {
        assert.deepEqual(response, {behavior:'allow', updatedInput:inputFor('one')});
        return ask('two');
      }
      assert.equal(request_id, 'two');
      assert.equal(response.behavior, 'deny');
      send({type:'result',subtype:'success',result:'finished',session_id:'ab71b708-9001-4b00-9e23-94847b563e62'});
    });
  `,
  );
  const runner = new Runner(store, () => ({
    file: process.execPath,
    prefix: [cli],
  }));
  for (const engine of ['claude', 'deepseek']) {
    const task = store.createChat('permissions', engine).id;
    const run = runner.submit(task, 'write', [], randomUUID(), 'ask');
    for (const [request, allow] of [
      ['one', true],
      ['two', false],
    ]) {
      const approval = await until(() => {
        const pending = runner.output(task).approval;
        return (
          pending && JSON.parse(pending.detail).content === request && pending
        );
      });
      assert.match(approval.detail, /note\.txt/);
      runner.answerApproval(task, run, approval.id, allow);
      assert.throws(() => runner.answerApproval(task, run, approval.id, allow));
    }
    await until(() => runner.status(task).state !== 'running');
    assert.equal(runner.output(task).run.reply, 'finished');
    assert.deepEqual(
      runner.timeline(task)[0].tools.map((x) => [x.item, x.status, x.approval]),
      [
        ['cancelled', 'unconfirmed', 'cancelled'],
        ['one', 'completed', 'allowed'],
        ['two', 'failed', 'denied'],
      ],
    );
  }
});
