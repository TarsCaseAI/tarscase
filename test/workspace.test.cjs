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

test('CLI receives the prompt on stdin in the task tree and exposes its exit and diff', async (t) => {
  const { app, project, repo, root } = fixture(t);
  const task = app.createTask(project.id, 'CLI integration');
  const fixtureCli = path.join(root, 'local-cli.cjs');
  fs.writeFileSync(
    fixtureCli,
    [
      "const fs = require('node:fs');",
      "const assert = require('node:assert/strict');",
      "assert.deepEqual(process.argv.slice(2), ['exec','--sandbox','workspace-write','-']);",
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
  const until = Date.now() + 15000;
  while (runner.status(task.id).state === 'running' && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 25));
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
