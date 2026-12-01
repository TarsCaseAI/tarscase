const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { git, parseStatus, statusArgs } = require('./git-panel.cjs');

function targetTip(task) {
  return git(
    task.folder,
    'show-ref',
    '--verify',
    '--hash',
    'refs/heads/' + task.target,
  );
}

function mergeHead(folder) {
  const dir = git(folder, 'rev-parse', '--absolute-git-dir');
  for (const marker of [
    'rebase-merge',
    'rebase-apply',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'sequencer',
    'BISECT_START',
  ]) {
    if (fs.existsSync(path.join(dir, marker)))
      throw Error('工作树有其他 Git 操作，请先完成或中止。');
  }
  try {
    return fs.readFileSync(path.join(dir, 'MERGE_HEAD'), 'utf8').trim();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return null;
  }
}

function storedPlan(store, task) {
  const row = store.db
    .prepare('SELECT kind,plan FROM git_intents WHERE task=?')
    .get(task.id);
  if (row && row.kind !== 'integrate') throw Error('上一次 Git 操作仍待核对。');
  return row ? JSON.parse(row.plan) : null;
}

// Git owns the worktree. Record a result only when its branch and parents
// prove which operation finished, including after a lost database write.
function reconcile(store, task, plan) {
  const marker = mergeHead(task.folder);
  const [head, ...parents] = git(
    task.folder,
    'show',
    '-s',
    '--no-show-signature',
    '--no-notes',
    '--format=%H %P',
    'HEAD',
  ).split(' ');
  if (marker) {
    if (marker !== plan.target || head !== plan.head)
      throw Error('工作树中的合并与本次整合不一致，请核对 Git 状态。');
    return 'paused';
  }
  const merged =
    parents.length === 2 &&
    parents[0] === plan.head &&
    parents[1] === plan.target;
  const sameHead = head === plan.head;
  // A merge can fast-forward, or find the target already in task history.
  const fastForward =
    head === plan.target &&
    git(task.folder, 'merge-base', plan.head, head) === plan.head;
  const completed =
    merged ||
    fastForward ||
    (sameHead &&
      git(task.folder, 'merge-base', plan.target, head) === plan.target);
  if (!sameHead && !completed)
    throw Error('整合期间任务分支已变化，请核对 Git 历史。');
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const receipt = store.db
      .prepare(
        "DELETE FROM git_intents WHERE task=? AND kind='integrate' AND plan=?",
      )
      .run(task.id, JSON.stringify(plan));
    if (!receipt.changes) throw Error('整合记录已变化，请刷新后重试。');
    if (completed) {
      store.db
        .prepare(
          "UPDATE tasks SET base=?,state='open',reviewed=NULL WHERE id=?",
        )
        .run(plan.target, task.id);
    }
    store.db.exec('COMMIT');
  } catch (e) {
    store.db.exec('ROLLBACK');
    throw e;
  }
  return completed ? 'updated' : 'aborted';
}

function status(store, task) {
  if (!task.project) throw Error('普通对话没有 Git 工作树。');
  let plan = storedPlan(store, task);
  if (plan && reconcile(store, task, plan) !== 'paused') {
    task = store.task(task.id);
    plan = null;
  }
  if (!plan && mergeHead(task.folder))
    throw Error('工作树已有其他合并，请先处理。');
  const { version, files } = parseStatus(git(task.folder, ...statusArgs));
  return {
    operation: plan?.operation ?? null,
    base: task.base,
    head: version.head,
    target: plan?.target ?? targetTip(task),
    index: version.index,
    branch: version.branch,
    dirty: files.length > 0,
    conflicts: files.filter((f) => f.conflict).map((f) => f.path),
  };
}

function start(store, task, current) {
  if (current.operation || current.target === current.base)
    throw Error('任务已在此起点，或已有整合正在进行。');
  if (current.dirty)
    throw Error('工作树有未提交改动，请先提交或自行保存后再更新。');
  if (
    [current.head, current.target].some(
      (tip) => git(task.folder, 'merge-base', task.base, tip) !== task.base,
    )
  )
    throw Error('分支历史已改写，请先核对任务起点。');
  const plan = {
    head: current.head,
    target: current.target,
    operation: randomUUID(),
  };
  store.db
    .prepare("INSERT INTO git_intents VALUES(?,'integrate',?)")
    .run(task.id, JSON.stringify(plan));
  try {
    git(
      task.folder,
      'merge',
      '--ff',
      '--no-squash',
      '--no-edit',
      '--no-autostash',
      '--no-overwrite-ignore',
      '-m',
      'Merge ' + task.target + ' into task',
      plan.target,
    );
  } catch (error) {
    const outcome = reconcile(store, task, plan);
    if (outcome === 'aborted') throw error;
    // A commit hook can fail with MERGE_HEAD set but no conflicted files.
    const after = status(store, store.task(task.id));
    if (outcome === 'paused' && !after.conflicts.length) throw error;
    return after;
  }
  return status(store, task);
}

function resolveFile(task, current, file, choice) {
  if (!current.conflicts.includes(file))
    throw Error('冲突文件已变化，请刷新后重试。');
  if (choice === 'edited') {
    git(task.folder, '--literal-pathspecs', 'add', '-A', '--', file);
    return;
  }
  if (choice !== 'task' && choice !== 'target')
    throw Error('请选择冲突解决方式。');
  // The unmerged index carries the actual sides, including rename conflicts
  // where the displayed path does not exist in either original commit.
  const stages = git(
    task.folder,
    '--literal-pathspecs',
    'ls-files',
    '--unmerged',
    '-z',
    '--',
    file,
  );
  if (!stages) throw Error('冲突文件已变化，请刷新后重试。');
  const stage = choice === 'task' ? '2' : '3';
  const entry = stages
    .split('\0')
    .map((record) => record.split('\t', 1)[0].split(' '))
    .find(([, , number]) => number === stage);
  if (!entry) {
    git(task.folder, '--literal-pathspecs', 'rm', '--', file);
    return;
  }
  if (entry[0] === '160000')
    throw Error('请在工作树中选择子模块提交，再标记手动解决。');
  git(
    task.folder,
    '--literal-pathspecs',
    'checkout',
    choice === 'task' ? '--ours' : '--theirs',
    '--',
    file,
  );
  git(task.folder, '--literal-pathspecs', 'add', '-A', '--', file);
}

function apply(store, task, action, expected, file, choice) {
  const current = status(store, task);
  if (
    !expected ||
    ['operation', 'branch', 'head', 'target', 'base', 'index'].some(
      (k) => current[k] !== expected[k],
    )
  )
    throw Error('任务、目标分支或暂存区已变化，请刷新后重试。');
  if (action === 'start') return start(store, task, current);
  if (!current.operation) throw Error('没有进行中的任务整合。');
  switch (action) {
    case 'resolve':
      resolveFile(task, current, file, choice);
      break;
    case 'continue':
      if (current.conflicts.length) throw Error('请先解决列出的冲突文件。');
      git(task.folder, 'commit', '--no-edit');
      break;
    case 'abort':
      git(task.folder, 'merge', '--abort');
      break;
    default:
      throw Error('未知的任务整合操作。');
  }
  return status(store, task);
}

module.exports = { status, apply, reconcile };
