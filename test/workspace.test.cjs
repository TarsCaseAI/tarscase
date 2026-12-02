const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-test-'));
  const repo = path.join(root, 'project with spaces');
  const data = path.join(root, 'data');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  const app = new Workspace(data);
  const project = app.openProject(repo);
  t.after(() => {
    app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { app, project, repo, data, root };
}

test('sidebar actions keep project files and history, and archive a whole project atomically', (t) => {
  const { app, repo, project } = fixture(t);
  git(repo, 'branch', 'topic');
  app.updateProject(project.id, { name: '  工作台  ', defaultBranch: 'topic' });
  const first = app.createTask(project.id, 'first');
  const second = app.createTask(project.id, 'second');
  const chat = app.createChat('ordinary');
  assert.equal(first.target, 'topic');
  app.setTaskFlag(first.id, 'pinned', true);
  app.setTaskFlag(second.id, 'unread', true);
  const [group] = app.navigation().projects;
  assert.equal(group.name, '工作台');
  assert.deepEqual(group.tasks.map(t => [t.title, t.pinned, t.unread]), [['first', 1, 0], ['second', 0, 1]]);
  assert.throws(() => app.archiveProject(project.id, id => { if (id === first.id) throw Error('busy'); }), /busy/);
  assert.equal(app.navigation().projects[0].tasks.length, 2);
  app.archiveProject(project.id, () => {});
  assert.equal(app.navigation(true).projects[0].tasks.length, 2);
  app.removeProject(project.id);
  assert.equal(app.navigation(true).projects.length, 0);
  assert.equal(app.navigation().chats[0].id, chat.id);
  assert.ok(fs.existsSync(first.folder));
  assert.equal(app.openProject(repo).id, project.id);
  assert.equal(app.navigation(true).projects[0].name, '工作台');
  assert.equal(app.task(first.id).archived, 1);
});

test('queued turns keep their chosen models across restart within the same agent', t => {
  const { app, data, project } = fixture(t);
  const id = () => require('node:crypto').randomUUID();
  const chosen = { model: 'model-a', effort: 'high', tier: 'default' };
  const runner = new Runner(app, () => { throw Error('held'); });
  for (const projectId of [null, project.id]) {
    const task = id();
    runner.submit(task, 'first', [], task, null, chosen,
      { project: projectId, engine: 'claude', branch: projectId && 'main' }, true);
    assert.equal(runner.output(task).modelOptions.model, chosen.model);
    runner.submit(task, 'next', [], id(), null, { ...chosen, effort: 'low' }, null, true);
    assert.equal(JSON.parse(runner.pending(task)[1].model_options).effort, 'low');
    const reopened = new Workspace(data);
    try {
      const afterRestart = new Runner(reopened, () => { throw Error('held'); });
      afterRestart.submit(task, 'switch model', [], id(), null, { model: 'other-model' }, null, true);
      afterRestart.submit(task, 'no override', [], id(), null, null, null, true);
      assert.deepEqual(afterRestart.pending(task).map(row => JSON.parse(row.model_options).model),
        ['model-a', 'model-a', 'other-model', 'other-model']);
      const nav = reopened.navigation();
      const saved = (projectId ? nav.projects[0].tasks : nav.chats)[0];
      assert.equal(saved.engine, 'claude');
      assert.equal(saved.lastModel, 'other-model');
    } finally { reopened.close(); }
  }
});

test('upgrading existing conversations retains their most recent model and allows switching', t => {
  const { app, data } = fixture(t);
  new Runner(app, () => {});
  const old = app.createChat('old'), empty = app.createChat('empty');
  const insert = app.db.prepare("INSERT INTO runs(id,task,prompt,state,started,model_options) VALUES(?,?,'old','done',1,?)");
  insert.run('first', old.id, JSON.stringify({ model: 'earlier' }));
  insert.run('last', old.id, JSON.stringify({ model: 'latest' }));
  app.db.prepare("DELETE FROM settings WHERE name='migration.taskModels'").run();
  const upgraded = new Workspace(data);
  try {
    const runner = new Runner(upgraded, () => {});
    assert.equal(upgraded.task(old.id).lastModel, 'latest');
    assert.equal(upgraded.task(empty.id).lastModel, null);
    runner.submit(empty.id, 'choose agent before sending', [], undefined, null, { model: 'first' }, null, true, 'claude');
    assert.equal(upgraded.task(empty.id).engine, 'claude');
    assert.throws(() => runner.submit(empty.id, 'switch agent', [], undefined, null, null, null, true, 'codex'), /Agent/);
    runner.submit(old.id, 'continue', [], undefined, null, { model: 'other' }, null, true);
    assert.equal(JSON.parse(runner.pending(old.id)[0].model_options).model, 'other');
  } finally { upgraded.close(); }
});

test('queued turns keep FIFO order, hold during edits and run only once including images', async (t) => {
  const { app, root } = fixture(t);
  const chat = app.createChat('queue');
  const other = app.createChat('other');
  const cli = path.join(root, 'queue-cli.cjs');
  fs.writeFileSync(
    cli,
    `const prompt=require('fs').readFileSync(0,'utf8');
    setTimeout(()=>{console.log(JSON.stringify({type:'thread.started',thread_id:'04fd34f3-1562-4187-a85e-e42de6c04074'}));
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt+' reply'}}));
    },120);`,
  );
  const runner = new Runner(app, () => ({
    file: process.execPath,
    prefix: [cli],
  }));
  const id = () => require('node:crypto').randomUUID();
  const first = runner.submit(chat.id, 'first', [], id());
  const second = id(),
    third = id();
  const png = fs.readFileSync(path.join(__dirname, '../src/icon.png'));
  runner.submit(chat.id, 'second', [png], second);
  runner.submit(chat.id, 'second', [png], second);
  runner.submit(chat.id, 'third', [], third);
  assert.deepEqual(
    runner.pending(chat.id).map((p) => p.id),
    [second, third],
  );
  assert.throws(() => runner.withdraw(other.id, second));
  runner.beginEdit(chat.id, second);
  runner.withdraw(chat.id, third);
  runner.submit(chat.id, 'third', [], third);
  assert.deepEqual(
    runner.pending(chat.id).map((row) => row.id),
    [second],
  );
  await waitForRun(runner, chat.id);
  assert.equal(runner.history(chat.id).length, 1);
  runner.endEdit(chat.id, second, 'edited');
  await waitForRun(runner, chat.id);
  assert.deepEqual(
    runner.timeline(chat.id).map((r) => [r.prompt, r.reply]),
    [
      ['edited', 'edited reply'],
      ['first', 'first reply'],
    ],
  );
  assert.deepEqual(
    runner.timeline(chat.id, runner.timeline(chat.id)[0].seq).map((r) => r.id),
    [first],
  );
  assert.equal(
    runner.output(chat.id).run.thread,
    '04fd34f3-1562-4187-a85e-e42de6c04074',
  );
  assert.deepEqual(Buffer.from(runner.images(chat.id, second)[0].bytes), png);
  assert.deepEqual(runner.pending(chat.id), []);
  assert.throws(() => runner.submit(chat.id, 'edited', [], second), /编号/);
  assert.equal(runner.submit(chat.id, 'second', [png], second), second);
  assert.equal(runner.history(chat.id).length, 2);
});

test('pending turns survive a failed run and reopening the workspace until resumed', async (t) => {
  const { app, root, data } = fixture(t);
  const chat = app.createChat('recover');
  const cli = path.join(root, 'retry-cli.cjs');
  fs.writeFileSync(
    cli,
    "process.exitCode = require('node:fs').readFileSync(0, 'utf8') === 'fail' ? 1 : 0;",
  );
  const command = () => ({ file: process.execPath, prefix: [cli] });
  const runner = new Runner(app, command);
  runner.submit(chat.id, 'fail');
  const next = runner.submit(chat.id, 'continue');
  await waitForRun(runner, chat.id);
  assert.equal(runner.status(chat.id).state, 'failed');
  const reopened = new Workspace(data);
  try {
    const restored = new Runner(reopened, command);
    assert.deepEqual(
      restored.pending(chat.id).map((row) => row.id),
      [next],
    );
    assert.equal(restored.history(chat.id).length, 1);
    restored.resumeQueue(chat.id);
    await waitForRun(restored, chat.id);
    assert.equal(restored.status(chat.id).id, next);
    assert.equal(restored.status(chat.id).state, 'done');
    assert.deepEqual(restored.pending(chat.id), []);
  } finally {
    reopened.close();
  }
});

test('staged review confirms the exact file list and merges without absorbing leftover edits', (t) => {
  const { app, project, repo } = fixture(t);
  const task = app.createTask(project.id, '范围');
  const file = path.join(task.folder, 'base.txt');
  fs.writeFileSync(file, 'selected\n');
  git(task.folder, 'add', 'base.txt');
  fs.appendFileSync(file, 'later\n');
  fs.writeFileSync(path.join(task.folder, 'scratch.txt'), 'private\n');
  const plan = app.previewReview(task.id, 'staged');
  assert.deepEqual(plan.files, ['base.txt']);
  assert.deepEqual(app.previewReview(task.id, 'all').files.sort(), [
    'base.txt',
    'scratch.txt',
  ]);
  assert.equal(git(task.folder, 'show', ':base.txt'), 'selected');
  const reviewed = app.review(task.id, plan);
  assert.equal(git(task.folder, 'show', 'HEAD:base.txt'), 'selected');
  assert.equal(git(task.folder, 'rev-parse', 'HEAD^{tree}'), plan.tree);
  app.merge(task.id);
  assert.equal(
    fs.readFileSync(path.join(repo, 'base.txt'), 'utf8').trimEnd(),
    'selected',
  );
  assert.ok(!fs.existsSync(path.join(repo, 'scratch.txt')));
  assert.equal(app.task(task.id).state, 'open');
  assert.equal(app.task(task.id).base, reviewed.tip);
  const stale = app.previewReview(task.id, 'all');
  fs.writeFileSync(file, 'different\n');
  assert.throws(() => app.review(task.id, stale), /变化/);
  assert.equal(git(task.folder, 'rev-parse', 'HEAD'), reviewed.tip);
  assert.equal(git(task.folder, 'show', ':base.txt'), 'selected');
});

function commitFile(folder, file, contents) {
  fs.writeFileSync(path.join(folder, file), contents);
  git(folder, '--literal-pathspecs', 'add', '--', file);
  git(folder, 'commit', '-m', file);
  return git(folder, 'rev-parse', 'HEAD');
}

test('a conversation fork keeps exactly the selected history, starts an independent engine session and can fork again', async (t) => {
  const { app, root } = fixture(t);
  const chat = app.createChat('source');
  const engine = path.join(root, 'fork-engine.cjs');
  fs.writeFileSync(
    engine,
    `const fs = require('node:fs');
     fs.writeFileSync('received.txt', fs.readFileSync(0));
     fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
     console.log(JSON.stringify({type:'thread.started', thread_id:'ce277654-eaed-4305-a2fd-b9ac42e2efc2'}));
     console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'child reply'}}));`,
  );
  const runner = new Runner(app, () => ({
    file: process.execPath,
    prefix: [engine],
  }));
  const add = app.db.prepare(
    "INSERT INTO runs(id,task,prompt,reply,started,state,thread) VALUES(?,?,?,?,1,'done','7236cbb0-fabc-44ee-9e71-f1cb3cf667d8')",
  );
  add.run('one', chat.id, 'first question', 'first answer');
  add.run('two', chat.id, 'chosen question', 'chosen answer');
  add.run('three', chat.id, 'later question', 'later answer');
  app.db
    .prepare("UPDATE runs SET model_options=? WHERE id='two'")
    .run(JSON.stringify({ model: 'chosen-model' }));
  app.db
    .prepare("INSERT INTO run_changes(run,path,patch) VALUES('two','sample.txt','saved diff')")
    .run();
  app.db
    .prepare(
      "INSERT INTO run_changes(run,path,patch) VALUES('three','sample.txt','later diff')",
    )
    .run();
  const forkId = require('node:crypto').randomUUID();
  const plan = app.previewFork(chat.id, 'two');
  const fork = () => app.forkConversation(chat.id, 'two', forkId, plan);
  const child = fork();
  assert.equal(fork().id, child.id);
  assert.deepEqual(
    runner.timeline(child.id).map((row) => row.id),
    ['two', 'one'],
  );
  assert.equal(runner.output(child.id).modelOptions.model, 'chosen-model');
  assert.equal(runner.turnPatch(child.id, 'two', 'sample.txt'), 'saved diff');
  assert.throws(() => runner.turnPatch(child.id, 'three', 'sample.txt'));
  assert.throws(() => app.previewFork(child.id, 'three'));
  const first = runner.submit(child.id, 'alternative');
  await waitForRun(runner, child.id);
  const received = fs.readFileSync(
    path.join(child.folder, 'received.txt'),
    'utf8',
  );
  assert.match(received, /chosen answer/);
  assert.match(received, /first question/);
  assert.doesNotMatch(received, /later question/);
  assert.doesNotMatch(
    fs.readFileSync(path.join(child.folder, 'args.json'), 'utf8'),
    /resume/,
  );
  runner.submit(child.id, 'again');
  await waitForRun(runner, child.id);
  assert.doesNotMatch(
    fs.readFileSync(path.join(child.folder, 'received.txt'), 'utf8'),
    /chosen answer/,
  );
  const nested = app.forkConversation(
    child.id,
    first,
    require('node:crypto').randomUUID(),
    app.previewFork(child.id, first),
  );
  assert.deepEqual(
    runner.timeline(nested.id).map((row) => row.id),
    [first, 'two', 'one'],
  );
  assert.deepEqual(
    runner.timeline(chat.id).map((row) => row.id),
    ['three', 'two', 'one'],
  );
});

test('a project fork starts at the confirmed source commit with its own tree and the original merge target', (t) => {
  const { app, project, repo, data } = fixture(t);
  const task = app.createTask(project.id, 'original');
  new Runner(app, () => ({}));
  app.db
    .prepare(
      "INSERT INTO runs(id,task,prompt,state,started) VALUES('turn',?,'source','done',1)",
    )
    .run(task.id);
  const before = app.previewFork(task.id, 'turn');
  const pinned = commitFile(task.folder, 'existing.txt', 'branch history');
  fs.writeFileSync(path.join(task.folder, 'local.txt'), 'private edit');
  const id = require('node:crypto').randomUUID();
  assert.throws(
    () => app.forkConversation(task.id, 'turn', id, before),
    /变化/,
  );
  const plan = app.previewFork(task.id, 'turn');
  assert.equal(plan.dirty, true);
  app.db.exec(
    "CREATE TEMP TRIGGER lose_fork BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT,'lost fork receipt'); END",
  );
  assert.throws(
    () => app.forkConversation(task.id, 'turn', id, plan),
    /lost fork receipt/,
  );
  commitFile(task.folder, 'later.txt', 'later source commit');
  const reopened = new Workspace(data);
  try {
    assert.equal(reopened.task(id).base, task.base);
    assert.deepEqual(
      new Runner(reopened, () => ({})).timeline(id).map((row) => row.id),
      ['turn'],
    );
  } finally {
    reopened.close();
  }
  const child = app.forkConversation(task.id, 'turn', id, plan);
  assert.equal(child.target, task.target);
  assert.equal(child.base, task.base);
  assert.equal(git(child.folder, 'rev-parse', 'HEAD'), pinned);
  assert.equal(fs.existsSync(path.join(child.folder, 'local.txt')), false);
  commitFile(child.folder, 'alternative.txt', 'new path');
  app.review(child.id);
  app.merge(child.id);
  assert.equal(fs.existsSync(path.join(repo, 'alternative.txt')), true);
  assert.equal(fs.existsSync(path.join(task.folder, 'alternative.txt')), false);
});

test('updating a parallel task preserves its commits and reviews only its contribution against the new base', (t) => {
  const { app, project, repo } = fixture(t);
  const task = app.createTask(project.id, 'second task');
  const tip = commitFile(task.folder, 'second.txt', 'second');
  app.review(task.id);
  const stale = app.integrationStatus(task.id);
  const target = commitFile(repo, 'first.txt', 'first');
  assert.throws(() => app.integrate(task.id, 'start', stale), /变化/);
  const preview = app.integrationStatus(task.id);
  fs.writeFileSync(path.join(task.folder, 'scratch.txt'), 'keep');
  assert.throws(() => app.integrate(task.id, 'start', preview), /未提交/);
  fs.unlinkSync(path.join(task.folder, 'scratch.txt'));
  app.integrate(task.id, 'start', preview);
  assert.equal(app.task(task.id).base, target);
  assert.equal(app.task(task.id).reviewed, null);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
  git(task.folder, 'merge-base', '--is-ancestor', tip, 'HEAD');
  assert.throws(() => app.merge(task.id), /审阅/);
  const plan = app.previewReview(task.id, 'staged');
  assert.deepEqual(plan.files, ['second.txt']);
  app.review(task.id, plan);
  app.merge(task.id);
  assert.equal(git(repo, 'show', 'HEAD:second.txt'), 'second');
});

test('task integration survives restart, aborts to the reviewed tip, and continues only after conflicts are resolved', (t) => {
  const { app, project, repo, data } = fixture(t);
  const task = app.createTask(project.id, 'conflict');
  const tip = commitFile(task.folder, 'base.txt', 'task\n');
  app.review(task.id);
  const target = commitFile(repo, 'base.txt', 'target\n');
  const start = () =>
    app.integrate(task.id, 'start', app.integrationStatus(task.id));
  const first = start();
  assert.deepEqual(first.conflicts, ['base.txt']);
  const reopened = new Workspace(data);
  try {
    const stopped = reopened.integrationStatus(task.id);
    assert.equal(stopped.operation, first.operation);
    assert.throws(() => reopened.previewReview(task.id, 'all'), /整合/);
    assert.throws(
      () => reopened.integrate(task.id, 'continue', stopped),
      /冲突/,
    );
    reopened.integrate(task.id, 'abort', stopped);
    assert.equal(reopened.task(task.id).reviewed, tip);
    assert.equal(git(task.folder, 'show', 'HEAD:base.txt'), 'task');
  } finally {
    reopened.close();
  }
  const second = start();
  assert.throws(() => app.integrate(task.id, 'abort', first), /变化/);
  fs.writeFileSync(path.join(task.folder, 'base.txt'), 'combined\n');
  const ready = app.integrate(task.id, 'resolve', second, 'base.txt', 'edited');
  assert.deepEqual(ready.conflicts, []);
  app.integrate(task.id, 'continue', ready);
  assert.equal(app.task(task.id).base, target);
  assert.equal(app.task(task.id).reviewed, null);
  assert.equal(git(task.folder, 'show', 'HEAD:base.txt'), 'combined');
});

test('integration recovers a fast-forward after a lost database receipt and leaves foreign merges alone', (t) => {
  const { app, project, repo, data } = fixture(t);
  const task = app.createTask(project.id, 'fast-forward');
  const target = commitFile(repo, 'first.txt', 'first');
  app.db.exec(
    "CREATE TEMP TRIGGER lost_base BEFORE UPDATE OF base ON tasks BEGIN SELECT RAISE(ABORT,'lost base'); END",
  );
  assert.throws(
    () => app.integrate(task.id, 'start', app.integrationStatus(task.id)),
    /lost base/,
  );
  assert.equal(git(task.folder, 'rev-parse', 'HEAD'), target);
  const reopened = new Workspace(data);
  try {
    assert.equal(reopened.task(task.id).base, target);
    assert.equal(reopened.integrating(task.id), false);
    commitFile(task.folder, 'base.txt', 'task');
    commitFile(repo, 'base.txt', 'project');
    assert.throws(() => git(task.folder, 'merge', 'main'));
    assert.throws(() => reopened.integrationStatus(task.id), /其他合并/);
    assert.equal(
      git(task.folder, 'rev-parse', 'MERGE_HEAD'),
      git(repo, 'rev-parse', 'HEAD'),
    );
  } finally {
    reopened.close();
  }
});

test('integration can accept a deletion and keep a task file while the target moves again', (t) => {
  const { app, project, repo } = fixture(t);
  commitFile(repo, '[second].txt', 'base');
  const task = app.createTask(project.id, 'delete/modify');
  commitFile(task.folder, 'base.txt', 'task');
  commitFile(task.folder, '[second].txt', 'keep task');
  git(repo, 'rm', '--', 'base.txt', ':(literal)[second].txt');
  git(repo, 'commit', '-m', 'delete both');
  const pinned = git(repo, 'rev-parse', 'HEAD');
  const conflict = app.integrate(
    task.id,
    'start',
    app.integrationStatus(task.id),
  );
  assert.deepEqual(conflict.conflicts.toSorted(), ['[second].txt', 'base.txt']);
  const advanced = commitFile(repo, 'later.txt', 'later');
  const partial = app.integrate(
    task.id,
    'resolve',
    conflict,
    '[second].txt',
    'task',
  );
  const ready = app.integrate(
    task.id,
    'resolve',
    partial,
    'base.txt',
    'target',
  );
  const finished = app.integrate(task.id, 'continue', ready);
  assert.equal(finished.base, pinned);
  assert.equal(finished.target, advanced);
  assert.equal(fs.existsSync(path.join(task.folder, 'base.txt')), false);
  assert.equal(git(task.folder, 'show', 'HEAD:[second].txt'), 'keep task');
});

test('review and merge reconcile their committed refs after a lost SQLite write, and only a clean archive can be released', (t) => {
  const { app, data, project, repo } = fixture(t);
  const task = app.createTask(project.id, 'recover published refs');
  fs.writeFileSync(path.join(task.folder, 'output.txt'), 'committed');
  const abort = (db, state) =>
    db.exec(
      "CREATE TEMP TRIGGER lose_receipt BEFORE UPDATE OF state ON tasks WHEN NEW.state='" +
        state +
        "' BEGIN SELECT RAISE(ABORT,'lost SQLite receipt'); END",
    );
  abort(app.db, 'review');
  assert.throws(() => app.review(task.id), /lost SQLite receipt/);
  const tip = git(task.folder, 'rev-parse', 'HEAD');
  const reopened = new Workspace(data);
  try {
    assert.equal(reopened.task(task.id).reviewed, tip);
    abort(reopened.db, 'merged');
    assert.throws(() => reopened.merge(task.id), /lost SQLite receipt/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), tip);
  } finally {
    reopened.close();
  }
  const checked = new Workspace(data);
  try {
    assert.equal(checked.task(task.id).state, 'merged');
    checked.setArchived(task.id, true);
    const saved = path.join(task.folder, 'private.tmp');
    fs.writeFileSync(saved, 'private');
    assert.throws(() => checked.releaseArchivedTree(task.id), /未提交/);
    assert.equal(fs.readFileSync(saved, 'utf8'), 'private');
    fs.unlinkSync(saved);
    checked.releaseArchivedTree(task.id);
    assert.equal(fs.existsSync(task.folder), false);
    checked.setArchived(task.id, false);
    assert.equal(git(task.folder, 'rev-parse', 'HEAD'), tip);
    assert.equal(
      fs.readFileSync(path.join(task.folder, 'output.txt'), 'utf8'),
      'committed',
    );
  } finally {
    checked.close();
  }
});

test('a preview can stage and unstage a single hunk without changing the working file or accepting stale previews', async (t) => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  const name = '[步骤] test.txt';
  const file = path.join(repo, name);
  const lines = Array.from({ length: 30 }, (_, i) => 'line ' + i).join('\n');
  fs.writeFileSync(file, lines);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'sample');
  const first = lines.replace('line 1\n', 'first\nextra\n');
  const both = first.replace('line 29', 'last');
  fs.writeFileSync(file, both);
  const preview = async (area) => {
    const { version } = await app.gitPanel(scope);
    const patch = await app.filePatch(scope, version, name, area);
    return {
      patch,
      apply: (n) => app.changeHunk(scope, version, name, area, patch.digest, n),
    };
  };
  let working = await preview('working');
  assert.equal(working.patch.hunks.length, 2);
  const lock = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(lock, 'another writer');
  try {
    await assert.rejects(async () => working.apply(0), /正在使用/);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'another writer');
  } finally {
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(file, both + ' edited');
  await assert.rejects(async () => working.apply(1), /变化/);
  assert.equal(git(repo, 'show', ':' + name), lines);
  fs.writeFileSync(file, both);
  await working.apply(1);
  assert.equal(git(repo, 'show', ':' + name), lines.replace('line 29', 'last'));
  await assert.rejects(async () => working.apply(1), /刷新/);
  working = await preview('working');
  await working.apply(0);
  const staged = await preview('staged');
  assert.equal(staged.patch.hunks.length, 2);
  await staged.apply(0);
  assert.equal(git(repo, 'show', ':' + name), lines.replace('line 29', 'last'));
  assert.equal(fs.readFileSync(file, 'utf8'), both);
});

test('file previews distinguish staged, working, untracked and binary content without changing the index', async (t) => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  fs.writeFileSync(path.join(repo, 'base.txt'), 'staged\n');
  git(repo, 'add', 'base.txt');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'working\n');
  fs.writeFileSync(path.join(repo, '[new].txt'), 'untracked text\n');
  fs.writeFileSync(path.join(repo, 'binary.dat'), Buffer.from([0, 1, 2, 0]));
  const { version } = await app.gitPanel(scope);
  const preview = (file, area) => app.filePatch(scope, version, file, area);
  assert.match((await preview('base.txt', 'staged')).text, /\+staged/);
  assert.match(
    (await preview('base.txt', 'working')).text,
    /-staged[\s\S]*\+working/,
  );
  assert.match(
    (await preview('[new].txt', 'working')).text,
    /\+untracked text/,
  );
  const binary = await preview('binary.dat', 'working');
  assert.match(binary.text, /binary/i);
  assert.deepEqual(binary.hunks, []);
  await assert.rejects(async () => preview('../outside', 'working'));
  assert.equal(git(repo, 'show', ':base.txt'), 'staged');
});

test('push publishes just the reviewed branch head to a local bare remote and refuses a stale head', async (t) => {
  const { app, project, repo, root } = fixture(t);
  const bare = path.join(root, 'remote.git');
  git(root, 'init', '--bare', bare);
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'switch', '-c', 'feature/test');
  const scope = { type: 'project', id: project.id };
  const { version } = await app.gitPanel(scope);
  const [remote] = await app.publishOptions(scope, version);
  await app.pushBranch(scope, version, remote);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/feature/test'), version.head);
  git(repo, 'commit', '--allow-empty', '-m', 'next');
  await assert.rejects(
    async () => app.pushBranch(scope, version, remote),
    /变化/,
  );
  assert.equal(git(bare, 'rev-parse', 'refs/heads/feature/test'), version.head);
});

test('fetch leaves the worktree untouched and pull only fast-forwards its displayed upstream', async t => {
  const { app, project, repo, root } = fixture(t);
  const scope = { type: 'project', id: project.id };
  const bare = path.join(root, 'upstream.git'), peer = path.join(root, 'peer');
  git(root, 'clone', '--bare', repo, bare);
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'fetch', 'origin');
  git(repo, 'branch', '--set-upstream-to=origin/main');
  git(root, 'clone', bare, peer);
  git(peer, '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-m', 'remote');
  git(peer, 'push', 'origin', 'main');
  const initial = await app.gitPanel(scope);
  const fetch = app.syncBranch(scope, initial.version, 'fetch');
  assert.throws(() => app.changeIndex(scope, initial.version, null, true), /Git 操作/);
  await fetch;
  const fetched = await app.gitPanel(scope);
  assert.equal(fetched.version.head, initial.version.head);
  assert.deepEqual([fetched.ahead, fetched.behind], [0, 1]);
  git(repo, 'branch', 'divergent');
  await app.syncBranch(scope, fetched.version, 'pull');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(peer, 'rev-parse', 'HEAD'));
  git(repo, 'switch', 'divergent');
  git(repo, 'branch', '--set-upstream-to=origin/main');
  git(repo, 'commit', '--allow-empty', '-m', 'local');
  const diverged = await app.gitPanel(scope);
  assert.deepEqual([diverged.ahead, diverged.behind], [1, 1]);
  await assert.rejects(app.syncBranch(scope, diverged.version, 'pull'));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), diverged.version.head);
});

test('a regular conversation works without Git, passes pasted images to Codex and resumes in the same chat', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-chat-'));
  const app = new Workspace(root);
  t.after(() => {
    app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const task = app.createChat('识别截图');
  assert.equal(task.project, null);
  assert.deepEqual(app.projects(), []);
  assert.equal(app.navigation().chats[0].id, task.id);
  assert.throws(() => app.gitContext({ type: 'task', id: task.id }));
  assert.throws(() => app.review(task.id));
  const cli = path.join(root, 'cli.cjs');
  fs.writeFileSync(
    cli,
    `const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{
    const args=process.argv.slice(2);
    const img=args.find(a=>a.startsWith('--image='));
    if(!args.includes('--skip-git-repo-check') || !args.includes('read-only') || !img || !fs.existsSync(img.slice(8))) process.exit(7);
    console.log(JSON.stringify({type:'thread.started',thread_id:'781ea086-83f1-4ad0-ac76-d269ec64117e'}));
    console.log(JSON.stringify({type:'item.completed',item:{id:'a',type:'agent_message',text:args.includes('resume')?'followup':'first'}}));
  });`,
  );
  const runner = new Runner(app, () => ({
    file: process.execPath,
    prefix: [cli],
  }));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    'base64',
  );
  for (const text of ['first', 'followup']) {
    const run = runner.start(task.id, '看图', [png]);
    await waitForRun(runner, task.id);
    assert.equal(runner.output(task.id, run).run.reply, text);
    assert.deepEqual(Buffer.from(runner.images(task.id, run)[0].bytes), png);
  }
  assert.throws(() => runner.start(task.id, 'bad', [Buffer.from('invalid')]));
  app.setArchived(task.id, true);
  assert.equal(app.navigation(true).chats[0].id, task.id);
  assert.deepEqual(app.navigation().chats, []);
});

test('the regular chat migration keeps old tasks, runs and replies linked', (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-migrate-'));
  const db = new DatabaseSync(path.join(root, 'studio.sqlite'));
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE projects(id TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project TEXT NOT NULL REFERENCES projects(id),title TEXT NOT NULL,folder TEXT NOT NULL,base TEXT NOT NULL,target TEXT NOT NULL,state TEXT NOT NULL,reviewed TEXT,created INTEGER NOT NULL);
    CREATE TABLE runs(id TEXT PRIMARY KEY,task TEXT REFERENCES tasks(id),prompt TEXT,state TEXT,pid INTEGER,detail TEXT,started INTEGER,reply TEXT);
    INSERT INTO projects VALUES('project','repo');
    INSERT INTO tasks VALUES('old','project','existing','worktree','head','main','open',NULL,1);
    INSERT INTO runs VALUES('r','old','question','done',NULL,NULL,1,'old reply');`);
  db.close();
  const app = new Workspace(root);
  t.after(() => {
    app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(app.navigation().projects[0].tasks[0].id, 'old');
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(
    new Runner(app, () => {}).output('old', 'r').run.reply,
    'old reply',
  );
  assert.equal(app.createChat('new').project, null);
});

test('GitHub PR creation uses the pushed commit, exact target and body, and reuses an existing PR', async (t) => {
  const { app, project, repo } = fixture(t);
  const publish = require('../src/git-publish.cjs');
  git(repo, 'remote', 'add', 'origin', 'git@github.com:example/project.git');
  git(repo, 'switch', '-c', 'feature/preview');
  const scope = { type: 'project', id: project.id };
  const { version } = await app.gitPanel(scope);
  const [remote] = await app.publishOptions(scope, version);
  const input = {
    remote,
    title: 'Review files',
    base: 'main',
    body: 'Line one\nLine two',
  };
  let pushed = 'old',
    created = 0;
  const url = 'https://github.com/example/project/pull/7';
  async function gh(folder, args, body) {
    assert.equal(folder, repo);
    if (args[0] === 'api') {
      assert.equal(
        args[1],
        'repos/example/project/git/ref/heads/feature/preview',
      );
      return pushed;
    }
    if (args[1] === 'list')
      return JSON.stringify(created ? [{ url, isCrossRepository: false }] : []);
    assert.deepEqual(args, [
      'pr',
      'create',
      '--repo',
      'github.com/example/project',
      '--base',
      'main',
      '--head',
      'feature/preview',
      '--title',
      'Review files',
      '--body-file',
      '-',
    ]);
    assert.equal(body, input.body);
    created++;
    return url;
  }
  await assert.rejects(publish.pullRequest(repo, version, input, gh), /推送/);
  pushed = version.head;
  assert.equal(await publish.pullRequest(repo, version, input, gh), url);
  assert.equal(await publish.pullRequest(repo, version, input, gh), url);
  assert.equal(created, 1);
  git(
    repo,
    'remote',
    'set-url',
    '--push',
    'origin',
    'git@github.com:other/repo.git',
  );
  await assert.rejects(publish.pullRequest(repo, version, input, gh), /变化/);
});

test('Git panel stages literal paths, commits only the index, and pages pinned history', async (t) => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  const file = '[设计] 说明.txt';
  fs.writeFileSync(path.join(repo, file), 'first');
  fs.appendFileSync(path.join(repo, 'base.txt'), 'later');
  let view = await app.gitPanel(scope);
  assert.deepEqual(
    view.files.map((f) => f.path).sort(),
    [file, 'base.txt'].sort(),
  );
  app.changeIndex(scope, view.version, file, true);
  fs.appendFileSync(path.join(repo, file), 'second');
  view = await app.gitPanel(scope);
  assert.equal(view.files.find((f) => f.path === file).xy, 'AM');
  app.changeIndex(scope, view.version, file, false);
  view = await app.gitPanel(scope);
  assert.equal(view.files.find((f) => f.path === file).xy, '??');
  app.changeIndex(scope, view.version, file, true);
  view = await app.gitPanel(scope);
  const previous = view.version.head;
  app.commitIndex(scope, view.version, '添加说明\n\n提交正文');
  assert.equal(git(repo, 'show', 'HEAD:base.txt'), 'hello');
  assert.throws(() => app.commitIndex(scope, view.version, '重复'), /刷新/);
  view = await app.gitPanel(scope);
  assert.equal(view.count, 2);
  assert.equal(view.files.length, 1);
  const history = await app.gitHistory(scope, view.version.head, 0);
  assert.deepEqual(
    history.map((c) => c.subject),
    ['添加说明', 'base'],
  );
  assert.deepEqual(
    (await app.gitHistory(scope, view.version.head, 1)).map((c) => c.subject),
    ['base'],
  );
  assert.deepEqual(
    (await app.gitHistory(scope, previous, 0)).map((c) => c.subject),
    ['base'],
  );
  const detail = await app.gitCommitDetail(scope, history[0].hash);
  assert.deepEqual(detail.paths, [file]);
  assert.match(detail.message, /提交正文/);
  assert.equal((await app.gitCommitPatch(scope, history[0].hash, 'base.txt')).text, '');
  assert.match((await app.gitCommitPatch(scope, history[0].hash, file)).text, /\+firstsecond/);
  assert.match(
    (await app.gitCommitPatch(scope, history[0].hash)).text,
    /\+firstsecond/,
  );
  app.changeIndex(scope, view.version, null, true);
  view = await app.gitPanel(scope);
  app.changeIndex(scope, view.version, null, false);
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
});

test('Git panel discards working changes, keeps the index, and deletes only listed untracked files', async (t) => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  const draft = '[设计] 草稿.txt';
  fs.writeFileSync(path.join(repo, 'base.txt'), 'staged');
  git(repo, 'add', 'base.txt');
  fs.appendFileSync(path.join(repo, 'base.txt'), ' working');
  fs.writeFileSync(path.join(repo, draft), 'scratch');
  fs.writeFileSync(path.join(repo, 'keep.txt'), 'other');
  let view = await app.gitPanel(scope);
  app.discardChanges(scope, view.version, 'base.txt', app.previewDiscard(scope, view.version, 'base.txt'));
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'staged');
  assert.equal(git(repo, 'show', ':base.txt'), 'staged');
  view = await app.gitPanel(scope);
  const stamp = app.previewDiscard(scope, view.version, draft);
  app.discardChanges(scope, view.version, draft, stamp);
  assert.equal(fs.existsSync(path.join(repo, draft)), false);
  assert.equal(fs.existsSync(path.join(repo, 'keep.txt')), true);
  assert.throws(() => app.discardChanges(scope, view.version, draft), /刷新/);
  git(repo, 'commit', '-m', 'staged');
  assert.throws(() => app.discardChanges(scope, view.version, null), /刷新/);
  fs.rmSync(path.join(repo, 'base.txt'));
  view = await app.gitPanel(scope);
  app.discardChanges(scope, view.version, null, app.previewDiscard(scope, view.version, null));
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'staged');
  assert.equal(fs.existsSync(path.join(repo, 'keep.txt')), false);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('a bulk discard cannot delete files added after the panel was shown', async t => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  fs.writeFileSync(path.join(repo, 'base.txt'), 'reviewed change');
  const view = await app.gitPanel(scope);
  const stamp = app.previewDiscard(scope, view.version, null);
  fs.writeFileSync(path.join(repo, 'new.txt'), 'another task created this');
  assert.throws(() => app.previewDiscard(scope, view.version, null), /刷新/);
  assert.throws(() => app.discardChanges(scope, view.version, null, stamp), /刷新/);
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'another task created this');
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'reviewed change');
});

test('discard requires a new confirmation if a selected file changes while the dialog is open', async t => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  fs.writeFileSync(path.join(repo, 'base.txt'), 'reviewed change');
  const { version } = await app.gitPanel(scope);
  const stamp = app.previewDiscard(scope, version, 'base.txt');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'new work');
  assert.throws(() => app.discardChanges(scope, version, 'base.txt', stamp), /刷新/);
  assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'new work');
});

test('Git panel unstages both sides of a rename and rejects an externally changed index', async (t) => {
  const { app, project, repo } = fixture(t);
  const scope = { type: 'project', id: project.id };
  git(repo, 'mv', 'base.txt', 'new name.txt');
  let view = await app.gitPanel(scope);
  assert.equal(view.files[0].original, 'base.txt');
  app.changeIndex(scope, view.version, 'new name.txt', false);
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
  assert.ok(fs.existsSync(path.join(repo, 'new name.txt')));
  view = await app.gitPanel(scope);
  app.changeIndex(scope, view.version, null, true);
  view = await app.gitPanel(scope);
  fs.writeFileSync(path.join(repo, 'extra.txt'), 'external');
  git(repo, 'add', 'extra.txt');
  assert.throws(() => app.commitIndex(scope, view.version, 'stale'), /刷新/);
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '1');
});

test('Git panel worktree commits invalidate review and respect archived tasks and stale branches', async (t) => {
  const { app, project, repo } = fixture(t);
  const task = app.createTask(project.id, '面板');
  const scope = { type: 'task', id: task.id };
  const original = git(repo, 'rev-parse', 'HEAD');
  app.review(task.id);
  fs.appendFileSync(path.join(task.folder, 'base.txt'), 'changed');
  let view = await app.gitPanel(scope);
  assert.equal(view.branch, 'tarscase/' + task.id);
  app.changeIndex(scope, view.version, null, true);
  view = await app.gitPanel(scope);
  app.commitIndex(scope, view.version, '工作树提交');
  assert.equal(app.task(task.id).reviewed, null);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
  app.setArchived(task.id, true);
  view = await app.gitPanel(scope);
  assert.equal(view.editable, false);
  assert.throws(() => app.changeIndex(scope, view.version, null, true), /归档/);
  const home = { type: 'project', id: project.id };
  view = await app.gitPanel(home);
  git(repo, 'switch', '-c', 'another');
  assert.throws(() => app.changeIndex(home, view.version, null, true), /刷新/);
});

test('task edits stay isolated until its reviewed commit is merged', (t) => {
  const { app, project, repo } = fixture(t);
  const task = app.createTask(project.id, 'Add greeting');
  fs.writeFileSync(path.join(task.folder, 'greeting.txt'), 'hello from task\n');
  assert.equal(fs.existsSync(path.join(repo, 'greeting.txt')), false);
  const review = app.review(task.id);
  assert.match(review.diff, /hello from task/);
  fs.appendFileSync(path.join(task.folder, 'greeting.txt'), 'another edit\n');
  assert.throws(() => app.merge(task.id));
  app.review(task.id);
  app.merge(task.id);
  assert.equal(app.task(task.id).state, 'merged');
  assert.match(
    fs.readFileSync(path.join(repo, 'greeting.txt'), 'utf8'),
    /another edit/,
  );
});

test('rejects a dirty base and leaves discarded work recoverable', (t) => {
  const { app, project, repo } = fixture(t);
  const task = app.createTask(project.id, 'Draft');
  fs.writeFileSync(path.join(task.folder, 'draft.txt'), 'keep this');
  app.review(task.id);
  fs.appendFileSync(path.join(repo, 'base.txt'), 'user edit');
  assert.throws(() => app.merge(task.id));
  app.discard(task.id);
  assert.equal(app.task(task.id).state, 'discarded');
  assert.equal(fs.existsSync(path.join(task.folder, 'draft.txt')), true);
  assert.equal(fs.existsSync(path.join(repo, 'draft.txt')), false);
});

test('rejects a switched branch and a task worktree replaced with a different checkout', (t) => {
  const { app, project, repo } = fixture(t);
  const task = app.createTask(project.id, 'Check identity');
  app.review(task.id);
  git(repo, 'switch', '-c', 'other');
  assert.throws(() => app.merge(task.id));
  git(repo, 'switch', 'main');
  git(task.folder, 'switch', '--detach');
  assert.throws(() => app.review(task.id));
});

test('task list survives a restart', (t) => {
  const { app, data, project } = fixture(t);
  const task = app.createTask(project.id, 'Persist me');
  const reopened = new Workspace(data);
  try {
    assert.equal(reopened.task(task.id).title, 'Persist me');
  } finally {
    reopened.close();
  }
});

test('creates a task at an explicitly chosen local branch without switching the project', (t) => {
  const { app, project, repo } = fixture(t);
  git(repo, 'switch', '-c', 'feature/资料');
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feature');
  const tip = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', 'main');
  assert.deepEqual(app.branches(project.id), {
    current: 'main',
    names: ['feature/资料', 'main'],
    mainWorktree: true,
  });
  assert.throws(() =>
    app.createTask(project.id, 'Missing branch', 'feature/资料~1'),
  );
  const task = app.createTask(project.id, 'Branch task', 'feature/资料');
  assert.equal(
    app.branches(app.openProject(task.folder).id).mainWorktree,
    false,
  );
  assert.equal(task.base, tip);
  assert.equal(task.target, 'feature/资料');
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.equal(
    fs.readFileSync(path.join(task.folder, 'feature.txt'), 'utf8'),
    'feature',
  );
});

test('renamed and archived tasks retain their worktree, review and state after restore', (t) => {
  const { app, data, project } = fixture(t);
  const task = app.createTask(project.id, 'Old title');
  fs.writeFileSync(path.join(task.folder, 'note.txt'), 'keep this');
  const review = app.review(task.id);
  app.renameTask(task.id, '  New title  ');
  assert.throws(() => app.renameTask(task.id, '  '));
  app.setArchived(task.id, true);
  app.setArchived(task.id, true);
  assert.deepEqual(app.tasks(project.id), []);
  assert.throws(() => app.editable(task.id), /归档/);
  const reopened = new Workspace(data);
  try {
    const [archived] = reopened.tasks(project.id, true);
    assert.equal(archived.title, 'New title');
    assert.equal(archived.reviewed, review.tip);
    assert.equal(reopened.navigation().projects[0].tasks.length, 0);
    const navigation = reopened.navigation(true);
    assert.equal(navigation.machineName, os.hostname());
    assert.equal(navigation.projects[0].tasks[0].id, task.id);
    assert.deepEqual(reopened.savedReview(task.id), review);
    reopened.setArchived(task.id, false);
    assert.equal(reopened.tasks(project.id)[0].state, 'review');
    assert.equal(reopened.editable(task.id).folder, task.folder);
    reopened.merge(task.id);
    reopened.setArchived(task.id, true);
    reopened.setArchived(task.id, false);
    assert.equal(reopened.task(task.id).state, 'merged');
  } finally {
    reopened.close();
  }
});

test('opening a pre-archive database shows existing tasks under their original project', (t) => {
  const { app, data, project } = fixture(t);
  const task = app.createTask(project.id, 'Existing task');
  app.db.exec(
    'DROP INDEX task_navigation; ALTER TABLE tasks DROP COLUMN archived; PRAGMA user_version=0',
  );
  const migrated = new Workspace(data);
  try {
    const [group] = migrated.navigation().projects;
    assert.equal(group.id, project.id);
    assert.deepEqual(
      group.tasks.map((entry) => entry.id),
      [task.id],
    );
    assert.equal(migrated.task(task.id).archived, 0);
  } finally {
    migrated.close();
  }
});

test('CLI receives the prompt on stdin in the task tree and exposes its exit and diff', async (t) => {
  const { app, project, repo, root } = fixture(t);
  const task = app.createTask(project.id, 'CLI integration');
  const fixtureCli = path.join(root, 'local-cli.cjs');
  fs.writeFileSync(
    fixtureCli,
    [
      "const fs = require('node:fs');",
      "const assert = require('node:assert/strict');",
      "assert.deepEqual(process.argv.slice(2), ['exec','--sandbox','workspace-write','--json','-']);",
      "const prompt = fs.readFileSync(0, 'utf8');",
      "fs.writeFileSync('from-cli.txt', prompt);",
      "console.log('finished in task tree');",
    ].join('\n'),
  );
  const runner = new Runner(app, () => ({
    file: process.execPath,
    prefix: [fixtureCli],
  }));
  runner.start(task.id, 'Quoted & safe | input');
  assert.throws(() => runner.ensureIdle(task.id));
  await waitForRun(runner, task.id);
  const output = runner.output(task.id);
  assert.equal(output.run.state, 'done');
  assert.match(output.log, /finished in task tree/);
  assert.equal(fs.existsSync(path.join(repo, 'from-cli.txt')), false);
  const review = app.review(task.id);
  assert.deepEqual(app.savedReview(task.id), review);
  app.merge(task.id);
  assert.equal(
    fs.readFileSync(path.join(repo, 'from-cli.txt'), 'utf8'),
    'Quoted & safe | input',
  );
});

async function waitForRun(runner, task) {
  const until = Date.now() + 15000;
  while (runner.status(task).state === 'running' && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.notEqual(runner.status(task).state, 'running');
}

test('turn changes keep dirty baselines, command edits, and frozen history across later edits', async (t) => {
  const { app, project, root } = fixture(t);
  const task = app.createTask(project.id, 'turn changes');
  const file = path.join(task.folder, 'draft.txt');
  fs.writeFileSync(file, 'before run\n');
  git(task.folder, 'add', 'draft.txt');
  fs.writeFileSync(file, 'my uncommitted text\n');
  const cli = path.join(root, 'activity.cjs');
  fs.writeFileSync(
    cli,
    `
    const fs = require('node:fs');
    const send = value => console.log(JSON.stringify(value));
    send({type:'item.started',item:{id:'cmd1',type:'command_execution',command:'build',status:'in_progress'}});
    fs.writeFileSync('draft.txt','one\\ntwo\\n');
    fs.writeFileSync('new file.txt','generated\\n');
    send({type:'item.completed',item:{id:'cmd1',type:'command_execution',command:'build',exit_code:0,status:'completed'}});
  `,
  );
  const runner = new Runner(app, () => ({
    file: process.execPath,
    prefix: [cli],
  }));
  const id = runner.submit(task.id, 'build');
  await waitForRun(runner, task.id);
  const [turn] = runner.timeline(task.id);
  assert.ok(turn.ended >= turn.started);
  assert.deepEqual(turn.changes.map(f => [f.added, f.removed]), [[2, 1], [1, 0]]);
  assert.deepEqual(
    turn.tools.map((x) => [x.title, x.status]),
    [['build', 'completed']],
  );
  assert.deepEqual(
    turn.changes.map((x) => x.path),
    ['draft.txt', 'new file.txt'],
  );
  fs.writeFileSync(file, 'later unrelated change\n');
  const oldPatch = runner.turnPatch(task.id, id, 'draft.txt');
  assert.match(oldPatch, /-my uncommitted text/);
  assert.match(oldPatch, /\+two/);
  assert.doesNotMatch(oldPatch, /before run|later unrelated/);
  assert.match(runner.turnPatch(task.id, id, 'new file.txt'), /\+generated/);
  assert.throws(() =>
    runner.turnPatch(app.createChat('other').id, id, 'draft.txt'),
  );
  assert.equal(git(task.folder, 'show', ':draft.txt'), 'before run');
});

test('captures committed edits before continuing the queue and keeps edits from a failed turn', async (t) => {
  const { app, project, root } = fixture(t);
  const task = app.createTask(project.id, 'queued diffs');
  const cli = path.join(root, 'commit.cjs');
  fs.writeFileSync(
    cli,
    `
    const fs = require('node:fs');
    const {execFileSync} = require('node:child_process');
    if (fs.readFileSync(0,'utf8') === 'first') {
      fs.writeFileSync('base.txt', 'first edit\\n');
      execFileSync('git', ['commit','-am','during the turn'], {stdio:'ignore'});
    } else {
      fs.unlinkSync('base.txt');
      process.exitCode = 1;
    }
  `,
  );
  const command = () => ({ file: process.execPath, prefix: [cli] });
  const runner = new Runner(app, command);
  const first = runner.submit(task.id, 'first');
  const second = runner.submit(task.id, 'second');
  const deadline = Date.now() + 15000;
  while (
    !(
      runner.latest(task.id).id === second &&
      runner.latest(task.id).state === 'failed'
    ) &&
    Date.now() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 25));
  const reader = new Runner(app, command);
  assert.deepEqual(
    reader.timeline(task.id).map((x) => [x.state, x.changeNote]),
    [
      ['failed', null],
      ['done', null],
    ],
  );
  assert.match(
    reader.turnPatch(task.id, first, 'base.txt'),
    /-hello\r?\n\+first edit/,
  );
  assert.match(reader.turnPatch(task.id, second, 'base.txt'), /-first edit/);
  assert.doesNotMatch(reader.turnPatch(task.id, second, 'base.txt'), /hello/);
});

test('tasks resume their own CLI thread after restart and expose each turn and its log', async (t) => {
  const { app, project, root, data } = fixture(t);
  const first = app.createTask(project.id, 'First task');
  const other = app.createTask(project.id, 'Other task');
  const fixtureCli = path.join(root, 'thread-cli.cjs');
  fs.writeFileSync(
    fixtureCli,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const prompt = fs.readFileSync(0, 'utf8');
    const thread = path.basename(process.cwd());
    const args = ['exec','--sandbox','workspace-write','--json'];
    if (prompt !== '开始') args.push('resume', thread);
    assert.deepEqual(process.argv.slice(2), [...args, '-']);
    const event = (value) => console.log(JSON.stringify(value));
    console.error(JSON.stringify({type:'thread.started', thread_id:'00000000-0000-4000-8000-000000000000'}));
    if (prompt === '失败') process.exit(1);
    event({type:'thread.started', thread_id:thread});
    const progress = {type:'item.completed', item:{type:'agent_message', id:'progress', text:'正在处理'}};
    event(progress);
    event(progress);
    event({type:'item.completed', item:{type:'agent_message', text:prompt + '回复'}});
    console.error('log for ' + prompt);
  `,
  );
  const command = () => ({ file: process.execPath, prefix: [fixtureCli] });
  const runner = new Runner(app, command);
  const initial = runner.start(first.id, '开始');
  const unrelated = runner.start(other.id, '开始');
  await Promise.all([
    waitForRun(runner, first.id),
    waitForRun(runner, other.id),
  ]);
  assert.equal(runner.output(first.id).run.reply, '正在处理\n\n开始回复');
  assert.equal(runner.output(other.id).run.thread, other.id);
  const reopened = new Workspace(data);
  try {
    const next = new Runner(reopened, command);
    const failed = next.start(first.id, '失败');
    await waitForRun(next, first.id);
    assert.equal(next.output(first.id).run.state, 'failed');
    const latest = next.start(first.id, '继续');
    const duringRun = next.output(first.id, initial);
    assert.equal(duringRun.running, true);
    assert.equal(duringRun.run.state, 'done');
    await waitForRun(next, first.id);
    assert.equal(next.output(first.id).run.reply, '正在处理\n\n继续回复');
    assert.equal(next.output(first.id, initial).run.prompt, '开始');
    assert.equal(
      next.output(first.id, initial).run.reply,
      '正在处理\n\n开始回复',
    );
    assert.match(next.output(first.id, initial).log, /log for 开始/);
    assert.deepEqual(
      next.history(first.id).map((run) => run.id),
      [latest, failed, initial],
    );
    assert.deepEqual(
      next.history(other.id).map((run) => run.id),
      [unrelated],
    );
    assert.throws(() => next.output(first.id, unrelated));
  } finally {
    reopened.close();
  }
});

test('pre-conversation runs keep their history and plain text logs', (t) => {
  const { app, project, data } = fixture(t);
  const task = app.createTask(project.id, 'Existing task');
  app.db
    .exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id),
    prompt TEXT NOT NULL, state TEXT NOT NULL, pid INTEGER, detail TEXT, started INTEGER NOT NULL)`);
  app.db
    .prepare(
      "INSERT INTO runs VALUES ('old', ?, 'previous prompt', 'done', NULL, NULL, 1)",
    )
    .run(task.id);
  fs.mkdirSync(path.join(data, 'logs'));
  fs.writeFileSync(path.join(data, 'logs', 'old.log'), 'previous output');
  const runner = new Runner(app, () => ({}));
  assert.equal(runner.history(task.id)[0].id, 'old');
  const { run, log } = runner.output(task.id, 'old');
  assert.equal(run.prompt, 'previous prompt');
  assert.equal(run.reply, null);
  assert.equal(log, 'previous output');
  app.db
    .prepare('UPDATE runs SET reply=? WHERE id=?')
    .run('旧版保存的回复', 'old');
  assert.equal(runner.output(task.id, 'old').run.reply, '旧版保存的回复');
});

test('task branch names must be valid refs before they reach git', (t) => {
  const { app, project } = fixture(t);
  for (const branch of ['--force', 'a..b', 'a b', 'feat/*', 'x~1', 'x^', '-', 'a/'])
    assert.throws(
      () => app.createTask(project.id, 'invalid ' + branch, branch),
      /分支名称无效/,
      branch,
    );
  const task = app.createTask(project.id, 'valid ref', 'main');
  assert.equal(task.target, 'main');
});
