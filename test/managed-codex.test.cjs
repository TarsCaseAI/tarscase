const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runtime, modeFor } = require('../src/managed-codex.cjs');

test('instant model display uses the task-bound Codex configuration', (t) => {
  const { modelPreview } = require('../src/engines.cjs');
  const { randomUUID } = require('node:crypto');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-model-preview-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const active = randomUUID(), bound = randomUUID();
  const settings = new Map([['codex.activeProfile', active]]);
  const store = { data, getSetting: (key) => settings.get(key), task: () => ({ codex_profile: bound }) };
  for (const [id, config] of [
    [active, 'model = "a"\nmodel_reasoning_effort = "medium"'],
    [bound, 'profile = "work"\n[profiles.work]\nmodel = "b"\nmodel_reasoning_effort = "high"'],
  ]) {
    const home = path.join(data, 'codex-profiles', id);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.toml'), config);
  }
  assert.deepEqual(modelPreview(store, 'codex'), { model: 'a', effort: 'medium' });
  assert.deepEqual(modelPreview(store, 'codex', 'task'), { model: 'b', effort: 'high' });
  settings.set('engine.codex', JSON.stringify({ model: 'override' }));
  assert.deepEqual(modelPreview(store, 'codex', 'task'), { model: 'override', effort: 'high' });
});

test('only a fresh account needs initial model setup and an explicit default wins over history', (t) => {
  const { Workspace } = require('../src/workspace.cjs');
  const { Runner } = require('../src/runner.cjs');
  const { initialEngine } = require('../src/engines.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-first-engine-'));
  const store = new Workspace(dir);
  new Runner(store, () => {
    throw Error('unexpected model invocation');
  });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(initialEngine(store), {
    preferred: 'codex',
    firstRun: true,
  });
  const task = store.createChat('prior task', 'claude');
  store.db
    .prepare(
      "INSERT INTO runs(id,task,prompt,state,started) VALUES('previous',?,'hello','done',1)",
    )
    .run(task.id);
  assert.deepEqual(initialEngine(store), {
    preferred: 'claude',
    firstRun: false,
  });
  store.setSetting('engine.preferred', 'deepseek');
  assert.deepEqual(initialEngine(store), {
    preferred: 'deepseek',
    firstRun: false,
  });
});

test(
  'Windows ships the pinned native Codex and a separately executable Lody ACP adapter',
  { skip: process.platform !== 'win32' },
  () => {
    const { binary, adapter } = runtime();
    assert.match(
      execFileSync(binary, ['--version'], { encoding: 'utf8' }),
      /0\.172\.0/,
    );
    assert.match(
      execFileSync(process.execPath, [adapter, '--version'], {
        encoding: 'utf8',
      }),
      /acp-extension-codex 1\.12\.0/,
    );
  },
);

test('Codex permission mappings preserve read-only chats and explicit full access', () => {
  assert.equal(modeFor({ project: null }, 'ask'), 'read-only');
  assert.equal(modeFor({ project: null }, 'auto'), 'read-only-auto-review');
  assert.equal(modeFor({ project: 'project' }, 'ask'), 'agent');
  assert.equal(modeFor({ project: 'project' }, 'auto'), 'agent-auto-review');
  assert.equal(modeFor({ project: 'project' }, 'full'), 'agent-full-access');
});

test(
  'connecting an isolated Codex identity preserves old tasks and rejects failed replacements',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const { Workspace } = require('../src/workspace.cjs');
    const { CodexLogin } = require('../src/codex-login.cjs');
    const managed = require('../src/managed-codex.cjs');
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'tarscase-codex-profile-'),
    );
    const store = new Workspace(dir);
    const login = new CodexLogin();
    const old = store.createChat('existing');
    let home;
    t.after(() => {
      login.cancelAll();
      if (home)
        execFileSync(runtime().binary, ['logout'], {
          env: managed.environment(home),
          stdio: 'ignore',
        });
      store.db.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const fetch = t.mock.method(
      global,
      'fetch',
      async () => new Response(null, { status: 200 }),
    );
    await login.start(store, null, 'key', 'test-profile-fixture');
    for (let n = 0; n < 100 && !store.getSetting('codex.activeProfile'); n++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    const id = store.getSetting('codex.activeProfile');
    assert.ok(id);
    home = managed.profileHome(store, id);
    assert.equal((await login.status(store)).method, 'API Key');
    assert.equal(fs.existsSync(path.join(home, 'auth.json')), false);
    assert.equal(store.task(old.id).codex_profile, null);
    const next = store.createChat('new');
    assert.equal(next.codex_profile, id);
    fetch.mock.mockImplementation(
      async () => new Response(null, { status: 401 }),
    );
    await assert.rejects(
      login.start(store, null, 'key', 'rejected-fixture'),
      /拒绝/,
    );
    assert.equal(store.getSetting('codex.activeProfile'), id);
    store.setSetting('codex.activeProfile', '');
    assert.equal((await login.status(store, next.id)).method, 'API Key');
    assert.equal(store.task(old.id).codex_profile, null);
  },
);
