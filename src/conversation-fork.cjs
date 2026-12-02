const fs = require('node:fs');
const { git } = require('./git-panel.cjs');

// A fork references immutable, finished turns. Its own runs and engine resume
// token remain independent, including when the selected turn was inherited.
const visibleRuns =
  'SELECT id FROM runs WHERE task=? UNION ALL SELECT run FROM fork_turns WHERE task=?';

function preview(store, source, run) {
  const task = store.task(source);
  const boundary = store.db
    .prepare(
      `SELECT rowid AS seq,started FROM runs WHERE id=? AND state='done' AND id IN (${visibleRuns})`,
    )
    .get(run, source, source);
  if (!boundary) throw Error('请选择此对话中已完成的轮次。');
  const plan = {
    source,
    run,
    seq: boundary.seq,
    started: boundary.started,
    base: task.base,
    target: task.target,
    head: null,
    dirty: false,
  };
  if (task.project) {
    const released = store.db
      .prepare('SELECT tip FROM archived_trees WHERE task=?')
      .get(source);
    if (released && !fs.existsSync(task.folder)) {
      plan.head = git(
        store.project(task.project).folder,
        'show-ref',
        '--verify',
        '--hash',
        'refs/heads/tarscase/' + source,
      );
      if (released.tip !== plan.head)
        throw Error('归档分支已变化，请核对后分叉。');
    } else {
      store.checkTree(task);
      plan.head = git(task.folder, 'rev-parse', 'HEAD');
      plan.dirty = !!git(
        task.folder,
        'status',
        '--porcelain',
        '--untracked-files=all',
      );
    }
  }
  return plan;
}

function create(store, source, run, id, expected) {
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
  )
    throw Error('分叉编号无效。');
  const db = store.db;
  const recorded = db
    .prepare('SELECT source,through_run FROM conversation_forks WHERE task=?')
    .get(id);
  if (recorded) {
    if (recorded.source !== source || recorded.through_run !== run)
      throw Error('该分叉编号已使用。');
    const pending = db
      .prepare('SELECT * FROM worktree_creations WHERE id=?')
      .get(id);
    return pending ? store.finishWorktree(pending, true) : store.task(id);
  }
  const plan = preview(store, source, run);
  if (
    !expected ||
    ['source', 'run', 'head', 'base', 'target', 'dirty'].some(
      (k) => expected[k] !== plan[k],
    )
  )
    throw Error('分叉起点已变化，请重新打开分叉预览。');
  const parent = store.task(source);
  if (
    plan.head &&
    git(
      store.project(parent.project).folder,
      'merge-base',
      plan.base,
      plan.head,
    ) !== plan.base
  )
    throw Error('任务分支历史已改写，请先核对起点。');
  const title =
    parent.title.slice(0, 174).replace(/[\uD800-\uDBFF]$/, '') + ' · 分叉';
  const intent = {
    id,
    project: parent.project,
    title,
    base: plan.base,
    target: plan.target,
    engine: parent.engine,
    created: Date.now(),
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    if (
      db
        .prepare(
          'SELECT 1 FROM tasks WHERE id=? UNION ALL SELECT 1 FROM worktree_creations WHERE id=?',
        )
        .get(id, id)
    )
      throw Error('任务编号已存在。');
    db.prepare(
      'INSERT INTO conversation_forks(task,source,through_run,code_tip,codex_profile) VALUES(?,?,?,?,?)',
    ).run(id, source, run, plan.head, parent.codex_profile);
    db.prepare(`INSERT INTO task_models(task,model)
      SELECT ?,coalesce(json_extract(model_options,'$.model'),?,'') FROM runs WHERE id=?`).run(id, parent.lastModel, run);
    db.prepare(
      `INSERT INTO fork_turns(task,run) SELECT ?,id FROM runs WHERE id IN (${visibleRuns})
      AND state!='running' AND rowid<=?`,
    ).run(id, source, source, plan.seq);
    if (parent.project) {
      store.recordWorktree(intent);
    } else {
      store.createChat(title, parent.engine, id);
      db.prepare('UPDATE tasks SET codex_profile=? WHERE id=?').run(
        parent.codex_profile,
        id,
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return parent.project ? store.finishWorktree(intent, false) : store.task(id);
}

function historyPrompt(runner, task, thread, legacyHistory = false) {
  const db = runner.db;
  if (!legacyHistory && !db.prepare('SELECT 1 FROM conversation_forks WHERE task=?').get(task))
    return null;
  if (
    thread &&
    db
      .prepare("SELECT 1 FROM runs WHERE task=? AND state='done' AND thread=?")
      .get(task, thread)
  )
    return null;
  const history = db
    .prepare(
      `SELECT id,prompt,reply,state FROM runs WHERE id IN (${visibleRuns})
    AND state!='running' ORDER BY rowid`,
    )
    .all(task, task);
  const transcript = history.map((row) => ({
    user: runner.promptWithSteers(row),
    assistant: runner.reply(row) || '',
    state: row.state,
  }));
  return (
    (legacyHistory ? '以下是此对话在切换到 DeepSeek Harness 前的历史消息。\n' :
      '以下 JSON 是分叉前的对话记录，供理解上下文。当前用户消息在记录之后。\n') +
    JSON.stringify(transcript)
  );
}

module.exports = { visibleRuns, preview, create, historyPrompt };
