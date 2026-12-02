const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { Workspace } = require('../src/workspace.cjs');
const { AccountSpaces, MachineClient, deviceSettings } = require('../src/machines.cjs');
const {
  createDirectory,
  providerVerifier,
} = require('../server/directory.cjs');

function setup() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-machines-'));
}
test('device sync defaults to the deployment directory and keeps existing account overrides', () => {
  const directory = 'https://directory.example', custom = 'https://private.example';
  const settings = new Map();
  const store = { getSetting: key => settings.get(key) };
  assert.equal(deviceSettings(store, directory).url, directory);
  assert.equal(deviceSettings(store, '').url, '');
  settings.set('machine.url', '');
  assert.equal(deviceSettings(store, directory).url, directory);
  settings.set('machine.url', directory);
  assert.equal(deviceSettings(store, directory + '/').customUrl, '');
  settings.set('machine.url', custom);
  assert.equal(deviceSettings(store, directory).customUrl, custom);
  settings.set('machine.url', '');
  settings.set('machine.customUrl', custom);
  assert.equal(deviceSettings(store, directory).url, custom);
  settings.set('machine.customUrl', '');
  settings.set('machine.url', 'https://former-default.example');
  assert.equal(deviceSettings(store, directory).url, directory);
});
test('pending deliveries retain the composer project after upgrading and clearing the message body', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { RemoteOutbox } = require('../src/remote-outbox.cjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const project = randomUUID(), id = randomUUID(), target = randomBytes(32).toString('hex');
  db.exec(`CREATE TABLE outgoing_jobs(destination TEXT,id TEXT,target TEXT,task TEXT,digest TEXT,
    payload TEXT,state TEXT,detail TEXT,created INTEGER,PRIMARY KEY(destination,id))`);
  db.prepare('INSERT INTO outgoing_jobs VALUES(?,?,?,?,?,?,?,?,?)').run(
    'dir', id, target, id, 'digest', JSON.stringify({ project, prompt: 'existing draft' }), 'unconfirmed', '', 1);
  const outbox = new RemoteOutbox(db);
  await outbox.reconcile('dir', [{ id, state: 'waiting' }]);
  const row = new RemoteOutbox(db).list('dir')[0];
  assert.equal(row.state, 'waiting');
  assert.equal(row.project, project);
  assert.equal(row.preview, null);
});
test('the latest accepted new chat survives later replies, delayed receipts and outbox pruning', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { RemoteOutbox } = require('../src/remote-outbox.cjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const outbox = new RemoteOutbox(db), device = randomBytes(32).toString('hex');
  const project = randomUUID();
  let created = 0;
  t.mock.method(Date, 'now', () => ++created);
  const send = (task, project) => outbox.save('dir', device, { id: randomUUID(), task, project, engine: 'claude', prompt: 'one' });
  const older = send(null, randomUUID());
  const latest = send(null, project);
  outbox.applyReceipt('dir', latest, { state: 'accepted' });
  outbox.applyReceipt('dir', latest, { state: 'waiting' });
  outbox.applyReceipt('dir', older, { state: 'accepted' });
  for (let i = 0; i < 55; i++) outbox.applyReceipt('dir', send(older, null), { state: 'accepted' });
  await outbox.reconcile('dir', []);
  assert.equal(outbox.list('dir').length, 50);
  assert.equal(outbox.get('dir', older), undefined);
  assert.equal(outbox.get('dir', latest).state, 'accepted');
  assert.equal(outbox.latestStart().project, project);
});
test('switching accounts while an engine runs preserves its result and holds its queued input', async (t) => {
  const { setTimeout: delay } = require('node:timers/promises');
  const dir = setup(),
    base = new Workspace(dir),
    alice = { provider: 'github', id: '1' },
    bob = { provider: 'github', id: '2' };
  let active = 'github:1';
  const cli = path.join(dir, 'cli.cjs');
  fs.writeFileSync(
    cli,
    "const value=require('fs').readFileSync(0,'utf8'); setTimeout(()=>console.log(JSON.stringify({type:'result',result:value})),100)",
  );
  const spaces = new AccountSpaces(
    base,
    alice,
    () => ({ file: process.execPath, prefix: [cli] }),
    undefined,
    (key) => active === key,
  );
  t.after(() => {
    spaces.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = spaces.get(alice),
    task = a.store.createChat('private A', 'claude');
  const id = randomUUID(),
    pending = randomUUID();
  a.runner.submit(task.id, 'alpha', [], id);
  a.runner.submit(task.id, 'held', [], pending);
  active = 'github:2';
  spaces.pauseQueues();
  const b = spaces.get(bob),
    other = b.store.createChat('private B', 'claude');
  b.runner.submit(other.id, 'beta', [], id);
  for (let i = 0; i < 300 && spaces.running(); i++) await delay(25);
  assert.equal(a.runner.output(task.id).run.reply, 'alpha');
  assert.equal(b.runner.output(other.id).run.reply, 'beta');
  assert.equal(a.runner.pending(task.id)[0].id, pending);
  assert.throws(() => b.store.task(task.id));
});
test('account workspaces keep the saved legacy owner and separate identical provider IDs', () => {
  const dir = setup();
  const base = new Workspace(dir);
  const a = { provider: 'github', id: '42' },
    b = { provider: 'google', id: '42' };
  const spaces = new AccountSpaces(base, a, () => {
    throw Error('unused CLI');
  });
  const old = spaces.get(a),
    other = spaces.get(b);
  try {
    assert.equal(old.store, base);
    old.store.db
      .prepare('INSERT INTO projects VALUES (?,?)')
      .run('one', 'private repo');
    assert.deepEqual(other.store.projects(), []);
    assert.throws(() => other.store.project('one'));
    assert.equal(spaces.get({ ...a, name: 'renamed' }), old);
  } finally {
    spaces.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('an unassigned legacy project stays private across logins and restarts until its owner is specified', () => {
  const dir = setup();
  const base = new Workspace(dir);
  const owner = { provider: 'github', id: '51' };
  const other = { provider: 'google', id: '51' };
  const command = () => {
    throw Error('unused CLI');
  };
  let spaces;
  try {
    base.db
      .prepare('INSERT INTO projects VALUES (?,?)')
      .run('old', 'old-project');
    spaces = new AccountSpaces(base, undefined, command);
    const otherStore = spaces.get(other).store;
    assert.deepEqual(otherStore.projects(), []);
    otherStore.db
      .prepare('INSERT INTO projects VALUES (?,?)')
      .run('new', 'new-project');
    spaces.close();
    spaces = new AccountSpaces(base, other, command, 'google:51');
    assert.equal(spaces.get(other).store.project('new').folder, 'new-project');
    assert.throws(() => spaces.get(other).store.project('old'));
    assert.deepEqual(spaces.get(owner).store.projects(), []);
    spaces.close();
    spaces = new AccountSpaces(base, other, command, 'github:51');
    assert.equal(spaces.get(owner).store.project('old').folder, 'old-project');
    assert.equal(spaces.get(other).store.project('new').folder, 'new-project');
  } finally {
    spaces?.close();
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('two installations browse the same account, including offline history, while other accounts and expired sessions cannot read it', async (t) => {
  const dir = setup();
  let now = Date.now();
  const service = createDirectory({
    file: path.join(dir, 'registry.sqlite'),
    now: () => now,
    verify: async (provider, credential) => {
      if (!['alice', 'bob'].includes(credential)) throw Error('invalid');
      return { owner: provider + ':' + credential, expires: now + 3600000 };
    },
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  const clients = [];
  t.after(async () => {
    for (const { client, store } of clients) {
      client.stop();
      store.close();
    }
    await service.closeDirectory();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const url = 'http://127.0.0.1:' + service.address().port;
  const metadata = await fetch(url + '/v1/info');
  assert.equal(metadata.status, 200);
  assert.deepEqual(await metadata.json(), { service: 'tarscase-machine-directory', protocol: 1 });
  const project = randomUUID(),
    task = randomUUID();
  async function machine(name, credential, seed = false) {
    const store = new Workspace(path.join(dir, name + credential));
    const { Runner } = require('../src/runner.cjs');
    new Runner(store, () => {
      throw Error('unused CLI');
    });
    if (seed) {
      store.db
        .prepare('INSERT INTO projects VALUES (?,?)')
        .run(project, path.join('local-private', 'example'));
      store.db
        .prepare(
          'INSERT INTO tasks(id,project,title,folder,base,target,state,created) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(
          task,
          project,
          '设计笔记',
          'private path',
          'base',
          'main',
          'open',
          1,
        );
      store.db
        .prepare(
          'INSERT INTO runs(id,task,prompt,state,started,reply) VALUES(?,?,?,?,?,?)',
        )
        .run(randomUUID(), task, '你好', 'done', 2, '完成');
    }
    const client = new MachineClient({
      url,
      key: randomBytes(32).toString('hex'),
      name,
      store,
      proof: () => ({
        provider: 'github',
        credential,
        owner: 'github:' + credential,
      }),
    });
    clients.push({ client, store });
    await client.sync();
    return client;
  }
  const a = await machine('desk', 'alice', true),
    b = await machine('laptop', 'alice');
  assert.equal(b.state().devices.length, 2);
  await b.renameDevice(a.id, '工作站');
  await a.sync();
  assert.equal(a.store.navigation().machineName, '工作站');
  await a.sync();
  assert.equal(a.state().devices.find(d => d.id === a.id).name, '工作站');
  const catalog = await b.catalog(a.id);
  assert.equal(catalog[0].name, 'example');
  assert.equal(catalog[0].tasks[0].title, '设计笔记');
  assert.ok(!JSON.stringify(catalog).includes('private'));
  const turns = await b.turns(a.id, task);
  assert.equal(turns.items[0].reply, '完成');
  const regular = a.store.createChat('截图问题');
  a.store.db
    .prepare(
      'INSERT INTO runs(id,task,prompt,state,started,reply) VALUES(?,?,?,?,?,?)',
    )
    .run(randomUUID(), regular.id, '截图里有什么', 'done', now, '已回答');
  await a.sync();
  const chatGroup = (await b.catalog(a.id)).find(
    (group) => group.name === '普通对话',
  );
  assert.equal(chatGroup.tasks[0].id, regular.id);
  assert.equal((await b.turns(a.id, regular.id)).items[0].reply, '已回答');
  const stranger = await machine('desk', 'bob');
  assert.equal(stranger.state().devices.length, 1);
  await assert.rejects(stranger.catalog(a.id));
  await assert.rejects(stranger.read('/v1/machines/' + a.id, 'PATCH', { name: 'other' }));
  await assert.rejects(stranger.turns(a.id, task));
  const localNow = Date.now();
  const clock = t.mock.method(Date, 'now', () => localNow + 90000);
  try {
    assert.equal(b.state().devices.find(d => d.id === a.id).online, null);
  } finally {
    clock.mock.restore();
  }
  now += 90000;
  await b.sync();
  assert.equal(b.state().devices.find((d) => d.id === a.id).online, false);
  assert.equal((await b.turns(a.id, task)).items[0].prompt, '你好');
  const oldToken = b.token;
  now += 31 * 60000;
  assert.equal(
    (
      await fetch(url + '/v1/machines/' + a.id, {
        headers: { Authorization: 'Bearer ' + oldToken },
      })
    ).status,
    401,
  );
  assert.equal((await b.turns(a.id, task)).items[0].reply, '完成');
  const add = a.store.db.prepare(
    'INSERT INTO runs(id,task,prompt,state,started,reply) VALUES(?,?,?,?,?,?)',
  );
  for (let i = 1; i <= 12; i++)
    add.run(randomUUID(), task, 'turn ' + i, 'done', now + i, 'reply');
  add.run(randomUUID(), task, 'pending', 'running', now + 13, '');
  await a.sync();
  await a.sync();
  const newest = await b.turns(a.id, task);
  assert.equal(newest.items.length, 13);
  assert.equal(newest.hasMore, false);
  assert.equal(newest.nextCursor, newest.items.at(-1).seq);
  assert.equal(newest.items[0].prompt, 'turn 12');
  assert.equal(newest.items.at(-1).prompt, '你好');
  await a.disconnect();
  await assert.rejects(a.catalog(b.id));
});

test('history paging returns hasMore and cursors while older clients keep the bare list', async (t) => {
  const dir = setup();
  let now = Date.now();
  const service = createDirectory({
    file: path.join(dir, 'registry.sqlite'),
    now: () => now,
    verify: async (provider, credential) => {
      if (credential !== 'alice') throw Error('invalid');
      return { owner: 'github:alice', expires: now + 3600000 };
    },
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  const clients = [];
  t.after(async () => {
    for (const { client, store } of clients) {
      client.stop();
      store.close();
    }
    await service.closeDirectory();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const url = 'http://127.0.0.1:' + service.address().port;
  const project = randomUUID(),
    task = randomUUID();
  async function machine(name, seed = false) {
    const store = new Workspace(path.join(dir, name));
    const { Runner } = require('../src/runner.cjs');
    new Runner(store, () => {
      throw Error('unused CLI');
    });
    if (seed) {
      store.db.prepare('INSERT INTO projects VALUES (?,?)').run(project, 'local');
      store.db
        .prepare(
          'INSERT INTO tasks(id,project,title,folder,base,target,state,created) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(task, project, '分页测试', 'private path', 'base', 'main', 'open', 1);
      for (let i = 1; i <= 7; i++)
        store.db
          .prepare(
            'INSERT INTO runs(id,task,prompt,state,started,reply) VALUES(?,?,?,?,?,?)',
          )
          .run(randomUUID(), task, 'turn ' + i, 'done', now + i, 'reply ' + i);
    }
    const client = new MachineClient({
      url,
      key: randomBytes(32).toString('hex'),
      name,
      store,
      proof: () => ({
        provider: 'github',
        credential: 'alice',
        owner: 'github:alice',
      }),
    });
    clients.push({ client, store });
    await client.sync();
    return client;
  }
  const a = await machine('desk', true),
    b = await machine('laptop');
  const auth = { Authorization: 'Bearer ' + b.token };
  const bare = await (
    await fetch(url + '/v1/machines/' + a.id + '/tasks/' + task + '/turns', {
      headers: auth,
    })
  ).json();
  assert.ok(Array.isArray(bare), 'legacy shape without limit stays a bare list');
  const first = await (
    await fetch(
      url +
        '/v1/machines/' +
        a.id +
        '/tasks/' +
        task +
        '/turns?limit=3',
      { headers: auth },
    )
  ).json();
  assert.equal(first.items.length, 3);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, first.items.at(-1).seq);
  const second = await (
    await fetch(
      url +
        '/v1/machines/' +
        a.id +
        '/tasks/' +
        task +
        '/turns?limit=3&before=' +
        first.nextCursor,
      { headers: auth },
    )
  ).json();
  assert.equal(second.items.length, 3);
  assert.equal(second.hasMore, true);
  const last = await (
    await fetch(
      url +
        '/v1/machines/' +
        a.id +
        '/tasks/' +
        task +
        '/turns?limit=100&before=' +
        second.nextCursor,
      { headers: auth },
    )
  ).json();
  assert.equal(last.items.length, 1);
  assert.equal(last.hasMore, false);
  const clamped = await (
    await fetch(
      url +
        '/v1/machines/' +
        a.id +
        '/tasks/' +
        task +
        '/turns?limit=5000',
      { headers: auth },
    )
  ).json();
  assert.equal(clamped.items.length, 7, 'limit clamps to 100');
  const page = await b.turns(a.id, task);
  assert.equal(page.items.length, 7);
  assert.equal(page.hasMore, false);
  assert.equal(page.nextCursor, page.items.at(-1).seq);
  b.capabilities = b.capabilities.filter((c) => c !== 'history-paging');
  const legacy = await b.turns(a.id, task);
  assert.equal(legacy.items.length, 7);
  assert.equal(legacy.hasMore, false);
  assert.equal(legacy.nextCursor, legacy.items.at(-1).seq);
});

test('GitHub directory verification binds the account to the configured OAuth app', async (t) => {
  let app = 'configured';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.github.com/applications/configured/token');
    assert.deepEqual(JSON.parse(options.body), { access_token: 'test-token' });
    assert.equal(
      options.headers.Authorization,
      'Basic ' + Buffer.from('configured:server-only').toString('base64'),
    );
    return Response.json({
      app: { client_id: app },
      user: { id: 52, login: 'display-name' },
    });
  });
  const verify = providerVerifier({
    GITHUB_CLIENT_ID: 'configured',
    GITHUB_CLIENT_SECRET: 'server-only',
  });
  assert.equal((await verify('github', 'test-token')).owner, 'github:52');
  app = 'different';
  await assert.rejects(verify('github', 'test-token'));
  await assert.rejects(verify('local', 'test-token'));
});
