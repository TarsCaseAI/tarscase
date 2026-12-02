const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { DatabaseSync } = require('node:sqlite');
const { execFileSync } = require('node:child_process');
const { backup, restore, diagnose } = require('../src/maintenance.cjs');

test('SQLITE_FULL, busy writers, damaged databases and newer formats preserve original inputs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-fault-'));
  const store = new Workspace(root),
    runner = new Runner(store, () => {
      throw Error('test');
    });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const task = store.createChat('quota'),
    id = randomUUID();
  const image = Buffer.alloc(1024 * 1024);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(image);
  const pages = store.db.prepare('PRAGMA page_count').get().page_count;
  store.db.exec('PRAGMA max_page_count=' + pages);
  assert.throws(() => runner.submit(task.id, 'first', [image], id), /full/i);
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS n FROM submissions').get().n,
    0,
  );
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS n FROM submission_images').get().n,
    0,
  );
  store.db.exec('PRAGMA max_page_count=100000; PRAGMA busy_timeout=20');
  const lock = new DatabaseSync(path.join(root, 'studio.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    assert.throws(() => runner.submit(task.id, 'first', [image], id), /locked/);
  } finally {
    lock.close();
  }
  assert.equal(runner.submit(task.id, 'first', [image], id), id);
  assert.equal(runner.pending(task.id).length, 1);
  store.db.exec('PRAGMA user_version=999');
  assert.throws(() => new Workspace(root), /更新版本/);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 999);
  const corrupt = path.join(root, 'corrupt');
  fs.mkdirSync(corrupt);
  const f = path.join(corrupt, 'studio.sqlite');
  fs.writeFileSync(f, 'original damaged bytes');
  assert.throws(() => new Workspace(corrupt), /database/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'original damaged bytes');
});

test('an interrupted numbered migration rolls back DDL and reopens the old account', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-migration-'));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }),
  );
  const original = new Workspace(dir),
    id = original.createChat('old').id;
  original.db.exec('PRAGMA user_version=1');
  original.close();
  class Interrupted extends Workspace {
    migrate() {
      super.migrate();
      this.db.exec('CREATE TABLE incomplete(x)');
      throw Error('interrupted');
    }
  }
  assert.throws(() => new Interrupted(dir), /interrupted/);
  const db = new DatabaseSync(path.join(dir, 'studio.sqlite'));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='incomplete'").get(),
    undefined,
  );
  db.close();
  const reopened = new Workspace(dir);
  try {
    assert.equal(reopened.task(id).title, 'old');
  } finally {
    reopened.close();
  }
});

test('engine capacity is shared across accounts and releasing a slot honors arrival order', async (t) => {
  const { EngineSlots } = require('../src/capacity.cjs'),
    { setTimeout: delay } = require('node:timers/promises');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-slots-')),
    slots = new EngineSlots(1);
  const stores = ['A', 'B'].map((name) => new Workspace(path.join(root, name)));
  const order = path.join(root, 'order');
  const cmd = () => ({
    file: process.execPath,
    prefix: [
      '-e',
      "require('fs').appendFileSync(" +
        JSON.stringify(order) +
        ", require('fs').readFileSync(0,'utf8'));setTimeout(()=>{},50)",
      '--',
    ],
  });
  const [a, b] = stores.map(
    (s) =>
      new Runner(
        s,
        cmd,
        () => true,
        () => {},
        slots,
      ),
  );
  t.after(() => {
    for (const s of stores) s.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const ta = stores[0].createChat('A'),
    tb = stores[1].createChat('B');
  a.submit(ta.id, '1');
  a.submit(ta.id, '3');
  b.submit(tb.id, '2');
  assert.equal(a.sessions.size + b.sessions.size, 1);
  for (
    let i = 0;
    i < 300 &&
    (a.sessions.size + b.sessions.size ||
      a.pending(ta.id).length ||
      b.pending(tb.id).length);
    i++
  )
    await delay(20);
  assert.equal(fs.readFileSync(order, 'utf8'), '123');
});

test(
  'a whole Windows engine job exits after its host disappears, including detached descendants',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { spawn } = require('node:child_process'),
      { setTimeout: delay } = require('node:timers/promises');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-tree-'));
    const token = randomUUID(),
      moduleFile = require.resolve('../src/process-guard.cjs');
    const engine = path.join(root, 'engine.cjs'),
      host = path.join(root, 'host.cjs'),
      marker = path.join(root, 'pids');
    fs.writeFileSync(
      engine,
      `const sub=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},5000)'],{detached:true,stdio:'ignore'}); require('node:fs').writeFileSync(process.argv[2],JSON.stringify([process.pid,sub.pid]));setInterval(()=>{},5000);`,
    );
    fs.writeFileSync(
      host,
      `const {file,args}=require(process.argv[2]).guarded(process.execPath,process.argv.slice(4),process.argv[3]);require('node:child_process').spawn(file,args,{stdio:'ignore'});setInterval(()=>{},5000);`,
    );
    const parent = spawn(
      process.execPath,
      [host, moduleFile, token, engine, marker],
      { windowsHide: true, stdio: 'ignore' },
    );
    t.after(() => {
      parent.kill();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    async function until(check) {
      for (let i = 0; i < 150; i++) {
        if (check()) return;
        await delay(40);
      }
      assert.fail('engine job did not settle');
    }
    await until(() => fs.existsSync(marker));
    const pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const probe = require(moduleFile).ownership;
    assert.equal(probe({ guard: token }), 'active');
    assert.equal(probe({ guard: randomUUID(), pid: process.pid }), 'gone');
    parent.kill();
    await until(
      () =>
        probe({ guard: token }) === 'gone' &&
        pids.every((pid) => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (e) {
            return e.code === 'ESRCH';
          }
        }),
    );
  },
);

test('a saved first send survives failure before task creation and log admission', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-admit-'));
  const store = new Workspace(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const id = randomUUID(),
    png = fs.readFileSync(path.join(__dirname, '../src/icon.png'));
  const create = { project: null, branch: null, engine: 'codex' };
  const options = { model: 'test', effort: 'high' };
  const runner = new Runner(store, () => {
    throw Error('no engine');
  });
  const original = store.createChat;
  store.createChat = () => {
    throw Error('injected full disk');
  };
  const send = (r, text = 'first', img = png, perm = 'ask', model = options) =>
    r.submit(id, text, [img], id, perm, model, create);
  assert.throws(() => send(runner), /injected full disk/);
  store.createChat = original;
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'logs', id + '.log'), 'orphan');
  const reopened = new Runner(store, () => {
    throw Error('no engine');
  });
  reopened.recoverInterrupted();
  assert.equal(reopened.pending(id)[0].prompt, 'first');
  assert.equal(send(reopened), id);
  assert.throws(() => send(reopened, 'different'), /编号/);
  assert.throws(
    () => send(reopened, 'first', Buffer.concat([png, Buffer.from('x')])),
    /编号/,
  );
  assert.throws(() => send(reopened, 'first', png, 'full'), /编号/);
  assert.throws(
    () => send(reopened, 'first', png, 'ask', { model: 'other' }),
    /编号/,
  );
  assert.throws(() => reopened.resumeQueue(id), /no engine/);
  assert.equal(reopened.pending(id).length, 1);
});

test('aborting after the log open resumes the same first message exactly once', async (t) => {
  const { spawnSync } = require('node:child_process'),
    { setTimeout: delay } = require('node:timers/promises');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-before-log-')),
    id = randomUUID();
  t.after(() =>
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const worker = path.join(root, 'fault.cjs');
  fs.writeFileSync(
    worker,
    `const fs=require('node:fs');const [workspace,runner,root,id]=process.argv.slice(2);const store=new (require(workspace).Workspace)(root), r=new (require(runner).Runner)(store,()=>({file:process.execPath}));const open=fs.openSync;fs.openSync=function(file,...args){const fd=open.call(fs,file,...args);if(String(file).endsWith(id+'.log'))process.exit(77);return fd;};r.submit(id,'first',[],id,null,null,{engine:'codex'});`,
  );
  assert.equal(
    spawnSync(process.execPath, [
      worker,
      require.resolve('../src/workspace.cjs'),
      require.resolve('../src/runner.cjs'),
      root,
      id,
    ]).status,
    77,
  );
  const store = new Workspace(root),
    marker = path.join(root, 'effects');
  try {
    const runner = new Runner(store, () => ({
      file: process.execPath,
      prefix: [
        '-e',
        "require('fs').appendFileSync(" + JSON.stringify(marker) + ",'1')",
        '--',
      ],
    }));
    runner.recoverInterrupted();
    assert.equal(runner.pending(id)[0].id, id);
    runner.resumeQueue(id);
    for (let i = 0; i < 200 && runner.sessions.size; i++) await delay(20);
    assert.equal(runner.status(id).state, 'done');
    assert.equal(fs.readFileSync(marker, 'utf8'), '1');
    assert.equal(
      runner.submit(id, 'first', [], id, null, null, { engine: 'codex' }),
      id,
    );
    assert.equal(runner.history(id).length, 1);
  } finally {
    store.close();
  }
});

test('restore an independent workspace with refs, staged and unstaged files, private attachments and diffs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-restore-'));
  const repo = path.join(root, 'project'),
    data = path.join(root, 'account');
  fs.mkdirSync(repo);
  const git = (dir, ...args) =>
    execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
      .toString()
      .trimEnd();
  git(repo, 'init', '-b', 'main');
  git(
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );
  const store = new Workspace(data);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const project = store.openProject(repo);
  const task = store.createTask(project.id, 'work');
  const f = path.join(task.folder, 'state.txt');
  fs.writeFileSync(f, 'staged');
  git(task.folder, 'add', 'state.txt');
  fs.writeFileSync(f, 'private unstaged text');
  const run = randomUUID(),
    runner = new Runner(store, () => {
      throw Error('test');
    });
  runner.submit(
    task.id,
    'secret prompt',
    [fs.readFileSync(path.join(__dirname, '../src/icon.png'))],
    run,
  );
  store.db
    .prepare(
      "INSERT INTO runs(id,task,prompt,state,started) VALUES(?,?,?,'done',1)",
    )
    .run(run, task.id, 'secret prompt');
  store.db
    .prepare('INSERT INTO run_changes(run,path,patch) VALUES(?,?,?)')
    .run(run, 'private-path', 'private patch');
  store.setSetting('workspace.owner', 'github:123');
  store.setSetting('machine.url', 'https://directory.example.invalid');
  store.setSetting('machine.customUrl', 'https://directory.example.invalid');
  store.setSetting('machine.accept', 'yes');
  store.setSetting('machine.key', 'opaque-device-key');
  const snap = backup(data, path.join(root, 'backup'));
  const restored = restore(snap, path.join(root, 'restored'));
  const other = new Workspace(restored);
  try {
    assert.equal(other.getSetting('workspace.legacyOwner'), 'github:123');
    assert.equal(other.getSetting('machine.url'), '');
    assert.equal(require('../src/machines.cjs').deviceSettings(other, 'https://default.example').url, '');
    assert.equal(other.getSetting('machine.key'), undefined);
    assert.equal(other.getSetting('machine.accept'), 'no');
    assert.equal(store.getSetting('machine.key'), 'opaque-device-key');
    const folder = other.task(task.id).folder;
    assert.equal(
      git(folder, 'branch', '--show-current'),
      'tarscase/' + task.id,
    );
    assert.equal(git(folder, 'show', ':state.txt'), 'staged');
    assert.equal(
      fs.readFileSync(path.join(folder, 'state.txt'), 'utf8'),
      'private unstaged text',
    );
    const r = new Runner(other);
    assert.equal(r.images(task.id, run).length, 1);
    assert.equal(r.turnPatch(task.id, run, 'private-path'), 'private patch');
    assert.doesNotMatch(
      JSON.stringify(diagnose(other.db, run)),
      /secret|private/,
    );
  } finally {
    other.close();
  }
  fs.appendFileSync(path.join(snap, 'studio.sqlite'), 'damaged');
  assert.throws(() => restore(snap, path.join(root, 'bad')), /校验/);
  assert.equal(fs.existsSync(path.join(root, 'bad')), false);
});

test('same-registry rollback repairs an interior history gap without dispatching a task, and revocation survives reconnect', async (t) => {
  const { MachineClient } = require('../src/machines.cjs');
  const { createDirectory } = require('../server/directory.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-directory-'));
  const file = path.join(dir, 'directory.sqlite');
  const open = () =>
    createDirectory({
      file,
      verify: async () => ({ owner: 'github:test', expires: Infinity }),
    });
  let service = open();
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  const port = service.address().port;
  function client(name, key) {
    const store = new Workspace(path.join(dir, name));
    new Runner(store);
    return new MachineClient({
      store,
      name,
      key,
      url: 'http://127.0.0.1:' + port,
      proof: () => ({
        owner: 'github:test',
        provider: 'github',
        credential: 'test',
      }),
    });
  }
  const a = client('A', 'a'.repeat(64)),
    b = client('B', 'b'.repeat(64));
  t.after(async () => {
    for (const c of [a, b]) {
      c.stop();
      c.store.close();
    }
    await service.closeDirectory();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const task = a.store.createChat('saved');
  const insert = a.store.db.prepare(
    "INSERT INTO runs(id,task,prompt,state,started) VALUES(?,?,'saved','done',1)",
  );
  for (let i = 0; i < 3; i++) insert.run(randomUUID(), task.id);
  await a.sync();
  await b.sync();
  assert.equal((await b.turns(a.id, task.id)).items.length, 3);
  await service.closeDirectory();
  const old = new DatabaseSync(file);
  old.prepare('DELETE FROM turns WHERE device=? AND seq=2').run(a.id);
  old.close();
  service = open();
  await new Promise((r) => service.listen(port, '127.0.0.1', r));
  a.token = null;
  b.token = null;
  a.receive = () => assert.fail('history repair dispatched work');
  await a.sync();
  assert.equal((await b.turns(a.id, task.id)).items.length, 3);
  await b.read('/v1/machines/' + a.id, 'DELETE');
  await assert.rejects(a.sync(), /撤销/);
});
