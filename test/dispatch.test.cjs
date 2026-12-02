const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { MachineClient, newChatTarget } = require('../src/machines.cjs');
const { createDirectory } = require('../server/directory.cjs');
const engines = require('../src/engines.cjs');
const { execFileSync } = require('node:child_process');

test('changing a DeepSeek endpoint requires its own key and preserves the previous working profile', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-provider-'));
  const store = new Workspace(root), vault = { seal: key => key };
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  engines.saveProfile(store, vault, 'deepseek', { key: 'official', model: 'existing' });
  const baseUrl = 'https://relay.example/v1';
  assert.throws(() => engines.saveProfile(store, vault, 'deepseek', { baseUrl }), /API Key/);
  assert.equal(engines.profile(store, 'deepseek').model, 'existing');
  const updated = engines.saveProfile(store, vault, 'deepseek', { baseUrl: baseUrl + '/', key: 'relay' });
  assert.equal(updated.baseUrl, baseUrl);
  assert.equal(updated.model, '');
  assert.throws(() => engines.saveProfile(store, vault, 'deepseek', { baseUrl: '', key: '' }), /API Key/);
});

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
  assert.ok(engines.kinds.includes('kimi'));
  for (const id of engines.kinds) {
    const bundled = id === 'deepseek' || id === 'kimi';
    const p = engines.saveProfile(a, vault, id, {
      file: bundled ? '' : process.execPath,
      model: 'test-model',
      key: id === 'codex' ? '' : 'test-api-key',
    });
    assert.equal(p.ready, true);
    assert.ok(!JSON.stringify(p).includes('test-api-key'));
    const cmd = engines.command(a, vault, id);
    assert.equal(cmd.model, 'test-model');
    assert.ok(!a.getSetting('engine.' + id).includes('test-api-key'));
    assert.equal(engines.profile(b, id).hasKey, false);
    if (bundled) {
      assert.equal(p.bundled, true);
      assert.equal(cmd.native, id);
      assert.ok(!cmd.file.toLowerCase().includes('claude'));
      continue;
    }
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
  }
  engines.saveProfile(a, vault, 'deepseek', {
    file: process.execPath,
    clearKey: true,
  });
  assert.equal(engines.profile(a, 'deepseek').ready, false);
  engines.saveProfile(a, vault, 'kimi', { account: 'moonshot' });
  assert.equal(engines.profile(a, 'kimi').ready, false);
  engines.saveProfile(a, vault, 'kimi', { account: 'moonshot', key: 'test-api-key' });
  assert.equal(engines.command(a, vault, 'kimi').baseUrl, 'https://api.moonshot.cn/v1');
  engines.saveProfile(a, vault, 'kimi', { model: 'kimi-test' });
  assert.throws(() => engines.removeKey(a, 'kimi', 'coding'), /账号类型/);
  assert.ok(engines.profile(a, 'kimi').hasKey);
  const withoutKey = engines.removeKey(a, 'kimi', 'moonshot');
  assert.equal(withoutKey.hasKey, false);
  assert.equal(withoutKey.account, 'moonshot');
  assert.equal(withoutKey.model, 'kimi-test');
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
    `require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
      const prompt = JSON.parse(line).message.content[0].text;
      console.log(JSON.stringify({
        type: 'result',
        session_id: 'ab71b708-9001-4b00-9e23-94847b563e62',
        result: (process.argv.includes('--resume') ? 'continued ' : 'first ') + prompt,
      }));
    });`,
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
  const targetFor = (owner, directory = owner) => newChatTarget({ store: owner.store, runner: owner.runner }, directory);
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
  assert.equal(await targetFor(a), null, 'waiting for acceptance does not select a machine');
  await b.sync();
  const wait = async () => {
    for (let i = 0; i < 100 && b.runner.sessions.size; i++)
      await new Promise((r) => setTimeout(r, 30));
    assert.equal(b.runner.sessions.size, 0);
    await b.sync();
  };
  await wait();
  assert.equal((await a.receipt(job.id)).state, 'accepted');
  assert.equal((await targetFor(a)).device.id, b.id);
  assert.equal(await targetFor(b), null, 'receiving another machine’s task does not change the local default');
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
  git('switch', '-c', 'feature/start');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-m', 'feature base');
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('switch', 'main');
  await b.sync();
  const coding = {
    ...job,
    id: randomUUID(),
    project: project.id,
    branch: 'feature/start',
    engine: 'claude',
    prompt: 'project',
  };
  await a.dispatch(b.id, coding);
  await b.sync();
  await wait();
  assert.equal((await a.receipt(coding.id)).state, 'accepted');
  const remembered = await targetFor(a);
  assert.equal(remembered.device.id, b.id);
  assert.equal(remembered.group.id, project.id);
  assert.equal(await targetFor(a, c), null, 'a changed directory identity cannot resolve this target');
  // Older clients discarded the payload on acceptance, before receipts retained the project ID.
  a.store.db.prepare('UPDATE outgoing_jobs SET project=NULL WHERE destination=? AND id=?').run(a.destination, coding.id);
  assert.equal((await targetFor(a))?.group.id, project.id, 'an older receipt still identifies the task on its owning machine');
  assert.notEqual(b.store.task(coding.id).folder, repo);
  assert.equal(b.store.task(coding.id).project, project.id);
  assert.equal(b.store.task(coding.id).target, 'feature/start');
  assert.equal(b.store.task(coding.id).base, base);
  await assert.rejects(a.dispatch(b.id, { ...coding, branch: 'main' }), /编号/);
  await assert.rejects(a.dispatch(b.id, { ...next, id: randomUUID(), branch: 'main' }));
  const removed = { ...coding, id: randomUUID(), branch: 'missing-branch' };
  await a.dispatch(b.id, removed);
  await b.sync();
  const missing = await a.receipt(removed.id);
  assert.equal(missing.state, 'failed');
  assert.match(missing.detail, /重新选择/);
  assert.equal((await targetFor(a)).group.id, project.id);
  assert.throws(() => b.store.task(removed.id));
  assert.equal((await a.turns(b.id, coding.id)).items[0].engine, 'claude');
  assert.equal(a.store.projects().length, 0);

  const queued = { ...coding, id: randomUUID() };
  await a.dispatch(b.id, queued);
  const legacy = await b.request('/v1/sync', 'POST', { name: b.name, engines: ['claude'], turns: [], gitReads: true });
  assert.ok(!legacy.jobs.some(item => item.id === queued.id));
  assert.match((await a.receipt(queued.id)).detail, /更新执行机器/);
  await assert.rejects(a.dispatch(b.id, { ...coding, id: randomUUID() }), /执行机器/);
  await b.sync();
  const retired = { ...coding, id: randomUUID() };
  await a.dispatch(b.id, retired);
  b.store.removeProject(project.id);
  await b.sync();
  assert.equal(await targetFor(a), null, 'a removed project falls back to ordinary local chat');
  assert.equal((await a.receipt(retired.id)).state, 'failed');
  assert.throws(() => b.store.task(retired.id));
  a.capabilities = a.capabilities.filter(c => c !== 'project-branches');
  await assert.rejects(a.dispatch(b.id, { ...coding, id: randomUUID() }), /更新设备目录/);
});
