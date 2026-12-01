const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { MachineClient } = require('../src/machines.cjs');
const { createDirectory } = require('../server/directory.cjs');

test('remote Git reads the selected worktree on demand and isolates owners and versions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-remote-git-'));
  const server = createDirectory({
    file: path.join(root, 'directory.sqlite'),
    verify: async (_, user) => ({ owner: 'github:' + user, expires: Infinity }),
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const clients = [];
  function machine(name, user) {
    const store = new Workspace(path.join(root, name));
    const client = new MachineClient({
      store, name, runner: new Runner(store), url: 'http://127.0.0.1:' + server.address().port,
      key: randomBytes(32).toString('hex'),
      proof: () => ({ provider: 'github', credential: user, owner: 'github:' + user }),
    });
    clients.push(client);
    return client;
  }
  const desk = machine('desktop', 'alice'), laptop = machine('laptop', 'alice'), other = machine('other', 'bob');
  let tick;
  t.after(async () => {
    clearInterval(tick);
    for (const c of clients) {
      c.stop();
      await c.inFlight?.catch(() => {});
      c.store.close();
    }
    await server.closeDirectory();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', windowsHide: true });
  git(repo, 'init', '-b', 'main');
  git(repo, '-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '--allow-empty', '-m', 'base');
  const project = desk.store.openProject(repo);
  const task = desk.store.createTask(project.id, 'remote git');
  fs.writeFileSync(path.join(task.folder, 'sample.txt'), 'only in this worktree\n');
  const scope = { type: 'task', id: task.id };
  for (const c of clients) await c.sync();
  tick = setInterval(() => desk.sync().catch(() => {}), 80);
  const status = await laptop.remoteGit(desk.id, { scope, op: 'status' });
  assert.equal(status.editable, false);
  assert.deepEqual(status.files.map(f => f.path), ['sample.txt']);
  const patch = { op: 'patch', scope, version: status.version, file: 'sample.txt', area: 'working' };
  assert.match((await laptop.remoteGit(desk.id, patch)).text, /\+only in this worktree/);
  assert.equal(git(task.folder, 'diff', '--cached', '--name-only'), '');
  await assert.rejects(laptop.remoteGit(desk.id, { ...patch, file: '../directory.sqlite' }));
  git(task.folder, 'add', 'sample.txt');
  await assert.rejects(laptop.remoteGit(desk.id, patch), /刷新/);
  assert.equal((await laptop.remoteGit(desk.id, { op: 'status', scope: { type: 'project', id: project.id } })).branch, 'main');
  const selection = { op: 'branches', scope: { type: 'project', id: project.id } };
  git(repo, 'branch', 'feature/remote');
  const branches = await laptop.remoteGit(desk.id, selection);
  assert.ok(branches.names.includes('feature/remote'));
  assert.equal(branches.current, 'main');
  assert.equal('folder' in branches, false);
  await assert.rejects(other.remoteGit(desk.id, selection));
  await assert.rejects(laptop.remoteGit(desk.id, { op: 'branches', scope }));
  await assert.rejects(other.remoteGit(desk.id, { op: 'status', scope }));
  await assert.rejects(laptop.remoteGit(desk.id, { op: 'stage', scope }));
  clearInterval(tick);
  await desk.inFlight;
  const snapshot = laptop.remoteGit(desk.id, { op: 'status', scope });
  let pending;
  for (let attempt = 0; attempt < 20 && !pending; attempt++) {
    const response = await desk.request('/v1/sync', 'POST', { name: desk.name, turns: [], gitReads: true });
    pending = response.gitReads[0];
  }
  assert.ok(pending, 'the target receives the outstanding read on its next heartbeat');
  const reply = '/v1/git-results/' + pending.ticket;
  for (const wrong of [other, laptop]) {
    await assert.rejects(wrong.read(reply, 'POST', { result: {} }), { status: 404 });
  }
  await desk.answerGitRead(pending);
  assert.ok((await snapshot).files[0].staged);
  await assert.rejects(desk.read(reply, 'POST', { result: {} }), { status: 404 });
  const realFetch = globalThis.fetch;
  let dropped = false;
  const network = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await realFetch(url, options);
    if (!dropped && String(url).endsWith('/v1/sync') && (await response.clone().json()).gitReads?.length) {
      dropped = true;
      await response.arrayBuffer();
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }) });
    }
    return response;
  });
  try {
    const read = laptop.remoteGit(desk.id, { op: 'status', scope });
    read.catch(() => {}); // The request can outlive a failing heartbeat assertion.
    for (let n = 0; n < 20 && !dropped; n++) await desk.sync();
    assert.equal(dropped, true);
    assert.ok((await read).files[0].staged, 'a lost heartbeat response preserves an outstanding Git read');
  } finally {
    network.mock.restore();
  }
  await desk.request('/v1/sync', 'POST', { name: desk.name, turns: [] });
  await assert.rejects(laptop.remoteGit(desk.id, { op: 'status', scope }), /更新执行机器/);
  await desk.disconnect();
  await assert.rejects(laptop.remoteGit(desk.id, { op: 'status', scope }), /离线/);
});
