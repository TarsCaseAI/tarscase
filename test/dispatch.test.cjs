const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { MachineClient } = require('../src/machines.cjs');
const { createDirectory } = require('../server/directory.cjs');
const engines = require('../src/engines.cjs');
const { execFileSync } = require('node:child_process');

test('engine settings and credentials stay in the account on the executing machine', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-engines-'));
  const a = new Workspace(path.join(root, 'a')),
    b = new Workspace(path.join(root, 'b'));
  t.after(() => {
    a.close();
    b.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const vault = { seal: () => 'sealed-test-value', open: () => 'test-api-key' };
  for (const id of engines.kinds) {
    const p = engines.saveProfile(a, vault, id, {
      file: process.execPath,
      model: 'test-model',
      key: id === 'codex' ? '' : 'test-api-key',
    });
    assert.equal(p.ready, true);
    assert.ok(!JSON.stringify(p).includes('test-api-key'));
    const cmd = engines.command(a, vault, id);
    assert.equal(cmd.model, 'test-model');
    const launch = engines.invocation(
      cmd,
      { engine: id, project: 'project' },
      null,
      [],
      'one',
    );
    assert.ok(launch.args.includes('test-model'));
    assert.equal(launch.input, 'one');
    assert.ok(!launch.args.includes('test-api-key'));
    if (id === 'deepseek')
      assert.equal(
        cmd.env.ANTHROPIC_BASE_URL,
        'https://api.deepseek.com/anthropic',
      );
    assert.ok(!a.getSetting('engine.' + id).includes('test-api-key'));
    assert.equal(engines.profile(b, id).hasKey, false);
  }
  engines.saveProfile(a, vault, 'deepseek', {
    file: process.execPath,
    clearKey: true,
  });
  assert.equal(engines.profile(a, 'deepseek').ready, false);
});

test('another device of the same account starts and continues a task on its owner using the chosen engine exactly once', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-dispatch-'));
  const server = createDirectory({
    file: path.join(root, 'service.sqlite'),
    verify: async (_, id) => ({ owner: 'github:' + id, expires: Infinity }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const clients = [];
  t.after(async () => {
    for (const c of clients) {
      c.stop();
      c.store.close();
    }
    await server.closeDirectory();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const fake = path.join(root, 'cli.cjs');
  fs.writeFileSync(
    fake,
    `let input=require('fs').readFileSync(0,'utf8');console.log(JSON.stringify({type:'result',session_id:'ab71b708-9001-4b00-9e23-94847b563e62',result:process.argv.includes('--resume')?'continued '+input:'first '+input}));`,
  );
  function machine(name, user, accept = false) {
    const store = new Workspace(path.join(root, name));
    const runner = new Runner(store, (engine) => ({
      file: process.execPath,
      prefix: [fake],
      engine,
    }));
    const c = new MachineClient({
      url: 'http://127.0.0.1:' + server.address().port,
      key: randomBytes(32).toString('hex'),
      name,
      store,
      runner,
      engines: () => (accept ? ['claude', 'deepseek'] : []),
      proof: () => ({
        provider: 'github',
        owner: 'github:' + user,
        credential: user,
      }),
    });
    clients.push(c);
    return c;
  }
  const a = machine('laptop', 'alice'),
    b = machine('work', 'alice', true),
    c = machine('other', 'bob');
  for (const m of [a, b, c]) await m.sync();
  const job = {
    id: randomUUID(),
    project: null,
    task: null,
    engine: 'deepseek',
    prompt: 'hello',
  };
  await assert.rejects(c.dispatch(b.id, job));
  await assert.rejects(b.dispatch(a.id, job));
  await a.dispatch(b.id, job);
  await a.dispatch(b.id, job);
  await b.sync();
  const wait = async () => {
    for (let i = 0; i < 100 && b.runner.sessions.size; i++)
      await new Promise((r) => setTimeout(r, 30));
    assert.equal(b.runner.sessions.size, 0);
    await b.sync();
  };
  await wait();
  assert.equal((await a.receipt(job.id)).state, 'accepted');
  assert.equal((await a.turns(b.id, job.id)).items[0].reply, 'first hello');
  const next = { ...job, id: randomUUID(), task: job.id, prompt: 'again' };
  await a.dispatch(b.id, next);
  await b.sync();
  await wait();
  const turns = await a.turns(b.id, job.id);
  assert.deepEqual(
    turns.items.map((t) => t.reply),
    ['continued again', 'first hello'],
  );
  assert.equal(b.store.task(job.id).engine, 'deepseek');
  await assert.rejects(c.receipt(next.id));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', ['-C', repo, ...args], {
      windowsHide: true,
      stdio: 'pipe',
    });
  git('init', '-b', 'main');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'start',
  );
  const project = b.store.openProject(repo);
  await b.sync();
  const coding = {
    ...job,
    id: randomUUID(),
    project: project.id,
    engine: 'claude',
    prompt: 'project',
  };
  await a.dispatch(b.id, coding);
  await b.sync();
  await wait();
  assert.notEqual(b.store.task(coding.id).folder, repo);
  assert.equal(b.store.task(coding.id).project, project.id);
  assert.equal((await a.turns(b.id, coding.id)).items[0].engine, 'claude');
  assert.equal(a.store.projects().length, 0);
});
