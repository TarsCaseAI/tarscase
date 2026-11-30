const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, randomBytes } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { MachineClient } = require('../src/machines.cjs');
const { createDirectory } = require('../server/directory.cjs');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-recovery-'));
  t.after(() =>
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  return root;
}

test('reopening the sender reconciles lost responses and resends only requests missing from the directory', async (t) => {
  const root = directory(t);
  const startDirectory = () =>
    createDirectory({
      file: ':memory:',
      verify: async () => ({ owner: 'github:1', expires: Infinity }),
    });
  let server = startDirectory();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const clients = [];
  const key = randomBytes(32).toString('hex');
  function open(name) {
    const store = new Workspace(path.join(root, name));
    new Runner(store);
    const client = new MachineClient({
      store,
      url: 'http://127.0.0.1:' + server.address().port,
      key: name === 'A' ? key : randomBytes(32).toString('hex'),
      name,
      engines: () => (name === 'B' ? ['codex'] : []),
      proof: () => ({
        owner: 'github:1',
        provider: 'github',
        credential: 'test',
      }),
    });
    clients.push(client);
    return client;
  }
  try {
    const a = open('A'),
      b = open('B');
    await b.sync();
    await a.sync();
    const original = a.request.bind(a);
    const jobs = [
      'lost response',
      'lost before arrival',
      'lost before arrival',
    ].map((prompt) => ({
      id: randomUUID(),
      project: null,
      task: null,
      engine: 'codex',
      prompt,
    }));
    a.request = async (route, method, body, ...rest) => {
      if (route !== '/v1/jobs' || method !== 'POST')
        return original(route, method, body, ...rest);
      if (body.id === jobs[0].id) await original(route, method, body, ...rest);
      throw Error('simulated disconnect');
    };
    for (const job of jobs)
      assert.equal((await a.dispatch(b.id, job)).state, 'unconfirmed');
    a.stop();
    a.store.close();
    clients.splice(clients.indexOf(a), 1);
    const reopened = open('A');
    const send = reopened.request.bind(reopened),
      reposted = [];
    reopened.request = async (route, method, body, ...args) => {
      if (route === '/v1/jobs' && method === 'POST') reposted.push(body.id);
      return send(route, method, body, ...args);
    };
    await reopened.sync();
    await reopened.sync();
    assert.deepEqual(
      reposted,
      jobs.slice(1).map((job) => job.id),
    );
    for (const job of jobs)
      assert.equal((await reopened.receipt(job.id)).state, 'waiting');
    assert.deepEqual(
      reopened
        .state()
        .outbox.map((x) => x.id)
        .sort(),
      jobs.map((x) => x.id).sort(),
    );
    // A restored directory at the same URL cannot inherit an old pending delivery.
    reopened.request = async (route, method, ...args) => {
      if (route === '/v1/jobs' && method === 'POST') throw Error('offline');
      return send(route, method, ...args);
    };
    const isolated = {
      ...jobs[1],
      id: randomUUID(),
      prompt: 'only for the original directory',
    };
    assert.equal(
      (await reopened.dispatch(b.id, isolated)).state,
      'unconfirmed',
    );
    const port = server.address().port;
    await server.closeDirectory();
    server = startDirectory();
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    const attempts = [];
    reopened.request = async (route, method, ...args) => {
      if (route === '/v1/jobs' && method === 'POST') attempts.push(route);
      return send(route, method, ...args);
    };
    // The old keep-alive socket may close during the directory restart.
    await reopened.sync().catch(() => reopened.wake());
    assert.deepEqual(attempts, []);
    assert.equal(reopened.state().outbox.length, 0);
  } finally {
    for (const c of clients) {
      c.stop();
      c.store.close();
    }
    await server.closeDirectory();
  }
});

test('after a crash between Git and SQLite a verified worktree is recovered, and a changed branch is preserved', (t) => {
  const root = directory(t),
    repo = path.join(root, 'repo'),
    profile = path.join(root, 'profile');
  fs.mkdirSync(repo);
  function git(folder, ...args) {
    return execFileSync('git', ['-C', folder, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  }
  git(repo, 'init', '-b', 'main');
  git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );
  let store = new Workspace(profile);
  const project = store.openProject(repo).id;
  store.close();
  const crash = (id, phase = 'before-insert') => {
    const script = `
      const [profile,project,id,phase]=process.argv.slice(2);
      const cp=require('node:child_process'), git=cp.execFileSync;
      cp.execFileSync=(file,args,opts)=>{
        if(phase==='before-git' && args.includes('worktree') && args.includes('add'))process.exit(39);
        return git(file,args,opts);
      };
      const {Workspace}=require(process.argv[1]);
      const s=new Workspace(profile), prepare=s.db.prepare.bind(s.db);
      s.db.prepare=sql=>{if(/INSERT INTO tasks\\s*\\(/i.test(sql))process.exit(39);return prepare(sql)};
      s.createTask(project,'recover me','main','claude',id);`;
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        script,
        require.resolve('../src/workspace.cjs'),
        profile,
        project,
        id,
        phase,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 39, result.stderr);
  };
  const id = randomUUID();
  crash(id);
  const tree = path.join(profile, 'trees', id);
  fs.writeFileSync(path.join(tree, 'untracked'), 'keep');
  store = new Workspace(profile);
  try {
    const task = store.task(id);
    assert.deepEqual(
      [task.project, task.engine, task.title, task.target],
      [project, 'claude', 'recover me', 'main'],
    );
    assert.equal(fs.readFileSync(path.join(tree, 'untracked'), 'utf8'), 'keep');
  } finally {
    store.close();
  }
  const changed = randomUUID();
  crash(changed);
  const changedTree = path.join(profile, 'trees', changed);
  git(changedTree, 'branch', '-m', 'user-branch');
  store = new Workspace(profile);
  try {
    assert.throws(() => store.task(changed));
    assert.match(store.navigation().recoveryNotice, /recover me/);
    assert.equal(git(changedTree, 'branch', '--show-current'), 'user-branch');
    assert.equal(store.tasks(project).length, 1);
    git(changedTree, 'branch', '-m', 'tarscase/' + changed);
    git(
      repo,
      'worktree',
      'lock',
      '--reason',
      'checkout in progress',
      changedTree,
    );
    store.openProject(repo);
    assert.throws(() => store.task(changed));
    git(repo, 'worktree', 'unlock', changedTree);
    store.openProject(repo);
    assert.equal(store.task(changed).project, project);
    assert.equal(store.navigation().recoveryNotice, '');
  } finally {
    store.close();
  }
  const beforeGit = randomUUID();
  crash(beforeGit, 'before-git');
  assert.equal(fs.existsSync(path.join(profile, 'trees', beforeGit)), false);
  store = new Workspace(profile);
  try {
    const recovered = store.task(beforeGit);
    assert.equal(
      git(recovered.folder, 'branch', '--show-current'),
      'tarscase/' + beforeGit,
    );
    assert.equal(git(recovered.folder, 'rev-parse', 'HEAD'), recovered.base);
  } finally {
    store.close();
  }
});

test('directory reads share outage backoff and an explicit wake tries immediately', async (t) => {
  const root = directory(t),
    store = new Workspace(root);
  new Runner(store);
  const c = new MachineClient({
    url: 'http://127.0.0.1:1',
    key: 'a'.repeat(64),
    name: 'A',
    store,
    proof: () => ({ owner: 'github:1' }),
  });
  c.token = 'test';
  c.liveVersion = 1;
  c.destination = 'fixture';
  let requests = 0,
    online = false,
    now = 100000,
    throttled = false;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Math, 'random', () => 0.5);
  t.mock.method(global, 'fetch', async () => {
    requests++;
    if (throttled)
      return Response.json(
        { error: 'later' },
        { status: 429, headers: { 'Retry-After': '60' } },
      );
    if (!online) throw Error('offline');
    return Response.json({ live: null, devices: [] });
  });
  try {
    await assert.rejects(c.activity('b', 't'));
    await assert.rejects(c.turns('b', 't'));
    assert.equal(requests, 1);
    now += 1000;
    await assert.rejects(c.activity('b', 't'));
    now += 1500;
    await assert.rejects(c.activity('b', 't'));
    assert.equal(requests, 2);
    online = true;
    await c.wake();
    assert.ok(requests > 1);
    assert.equal((await c.activity('b', 't')).live, null);
    throttled = true;
    await assert.rejects(c.activity('b', 't'));
    const count = requests;
    now += 2000;
    await assert.rejects(c.wake());
    assert.equal(requests, count);
    now += 60000;
    throttled = false;
    assert.equal((await c.activity('b', 't')).live, null);
  } finally {
    c.stop();
    store.close();
  }
});
