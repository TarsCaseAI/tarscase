const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

function git(folder, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', folder, ...args], {
    windowsHide: true,
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function digest(file) {
  const hash = createHash('sha256'),
    buf = Buffer.alloc(128 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const n = fs.readSync(fd, buf);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}
function walk(
  root,
  visit,
  relative = '',
  excludeGit = false,
  skipLinks = false,
) {
  for (const entry of fs.readdirSync(path.join(root, relative), {
    withFileTypes: true,
  })) {
    if (excludeGit && entry.name.toLowerCase() === '.git') {
      if (relative) throw Error('请单独备份嵌套 Git 仓库。');
      continue;
    }
    const name = path.join(relative, entry.name);
    if (entry.isSymbolicLink()) {
      if (skipLinks) continue;
      throw Error('此快照不支持符号链接或目录联接。');
    }
    if (entry.isDirectory()) {
      visit(name, true);
      walk(root, visit, name, excludeGit, skipLinks);
    } else if (entry.isFile()) visit(name, false);
    else throw Error('无法读取特殊文件。');
  }
}
function files(root, excludeGit = false) {
  const result = [];
  walk(
    root,
    (name, dir) =>
      result.push([name, dir ? null : digest(path.join(root, name))]),
    '',
    excludeGit,
  );
  return JSON.stringify(
    result.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}
function copy(from, to, excludeGit = false) {
  fs.mkdirSync(to, { recursive: true });
  walk(
    from,
    (name, dir) =>
      dir
        ? fs.mkdirSync(path.join(to, name), { recursive: true })
        : fs.copyFileSync(
            path.join(from, name),
            path.join(to, name),
            fs.constants.COPYFILE_EXCL,
          ),
    '',
    excludeGit,
  );
}
function inside(root, file) {
  const rel = path.relative(root, file);
  return (
    rel === '' ||
    (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
  );
}
function newLocation(source, target) {
  const dest = path.join(
    fs.realpathSync(path.dirname(path.resolve(target))),
    path.basename(path.resolve(target)),
  );
  if (inside(fs.realpathSync(source), dest))
    throw Error('请选择数据目录之外的新目录。');
  fs.mkdirSync(dest);
  return dest;
}
function has(db, table) {
  return !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(table);
}
function check(db) {
  if (
    db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw Error('数据库完整性检查失败。');
}
function uuid(s) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(s))
    throw Error('无效的工作区编号。');
  return s;
}
const patchArgs = [
  'diff',
  '--cached',
  '--binary',
  '--full-index',
  '--no-ext-diff',
  '--no-textconv',
  'HEAD',
  '--',
];
function gitState(folder) {
  if (git(folder, 'ls-files', '-u').length)
    throw Error('请先处理未合并的暂存项。');
  return {
    branch: git(folder, 'branch', '--show-current').toString().trimEnd(),
    head: git(folder, 'rev-parse', 'HEAD').toString().trim(),
    index: createHash('sha256')
      .update(git(folder, ...patchArgs))
      .digest('hex'),
    refs: git(folder, 'show-ref').toString(),
  };
}
function backup(root, target) {
  root = fs.realpathSync(root);
  const db = new DatabaseSync(path.join(root, 'studio.sqlite'), {
    readOnly: true,
  });
  let lock;
  try {
    lock = new DatabaseSync(path.join(root, 'studio.sqlite'));
    lock.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    check(db);
    if (
      has(db, 'runs') &&
      db.prepare("SELECT 1 FROM runs WHERE state='running'").get()
    )
      throw Error('请等待活动轮次结束。');
    for (const table of ['worktree_creations', 'git_intents'])
      if (has(db, table) && db.prepare('SELECT 1 FROM ' + table).get())
        throw Error('请先核对未完成的 Git 操作。');
    const projects = db.prepare('SELECT id,folder FROM projects').all();
    const dest = newLocation(root, target),
      trees = [];
    for (const p of projects)
      if (inside(fs.realpathSync(p.folder), dest))
        throw Error('备份位置位于项目目录内。');
    db.prepare('VACUUM INTO ?').run(path.join(dest, 'studio.sqlite'));
    for (const name of ['logs', 'images', 'chats'])
      if (fs.existsSync(path.join(root, name)))
        copy(path.join(root, name), path.join(dest, name));
    function save(id, project, folder) {
      uuid(id);
      const state = gitState(folder),
        dir = path.join(dest, 'snapshots', id);
      copy(folder, path.join(dir, 'files'), true);
      fs.writeFileSync(
        path.join(dir, 'index.patch'),
        git(folder, ...patchArgs),
      );
      if (id === project)
        git(folder, 'bundle', 'create', path.join(dir, 'refs.bundle'), '--all');
      trees.push({ id, project, state, folder });
    }
    for (const p of projects) {
      save(p.id, p.id, p.folder);
      for (const t of db
        .prepare('SELECT id,folder FROM tasks WHERE project=?')
        .all(p.id)) {
        if (
          !fs.existsSync(t.folder) &&
          db.prepare('SELECT 1 FROM archived_trees WHERE task=?').get(t.id)
        )
          continue;
        save(t.id, p.id, t.folder);
      }
    }
    for (const t of trees) {
      if (
        JSON.stringify(gitState(t.folder)) !== JSON.stringify(t.state) ||
        files(t.folder, true) !==
          files(path.join(dest, 'snapshots', t.id, 'files'))
      )
        throw Error('工作树在备份期间变化，请重新备份。');
      delete t.folder;
    }
    fs.writeFileSync(path.join(dest, 'trees.json'), JSON.stringify(trees));
    fs.writeFileSync(path.join(dest, 'complete.json'), files(dest), {
      flag: 'wx',
    });
    return dest;
  } finally {
    lock?.close();
    db.close();
  }
}
function restore(source, target) {
  source = fs.realpathSync(source);
  const entries = JSON.parse(
    fs.readFileSync(path.join(source, 'complete.json'), 'utf8'),
  );
  const actual = JSON.parse(files(source)).filter(
    ([name]) => name !== 'complete.json',
  );
  if (JSON.stringify(actual) !== JSON.stringify(entries))
    throw Error('备份内容或校验值已变化。');
  const dest = newLocation(source, target);
  const file = path.join(dest, 'restoring.sqlite');
  fs.copyFileSync(
    path.join(source, 'studio.sqlite'),
    file,
    fs.constants.COPYFILE_EXCL,
  );
  const db = new DatabaseSync(file);
  try {
    check(db);
    for (const name of ['logs', 'images', 'chats'])
      if (fs.existsSync(path.join(source, name)))
        copy(path.join(source, name), path.join(dest, name));
    for (const t of JSON.parse(
      fs.readFileSync(path.join(source, 'trees.json'), 'utf8'),
    )) {
      const snap = path.join(source, 'snapshots', uuid(t.id)),
        repo = path.join(dest, 'repositories', uuid(t.project) + '.git');
      const main = t.id === t.project,
        folder = path.join(dest, main ? 'projects' : 'trees', t.id);
      if (main)
        git(
          dest,
          'clone',
          '--mirror',
          '--',
          path.join(snap, 'refs.bundle'),
          repo,
        );
      git(
        repo,
        'worktree',
        'add',
        '--no-checkout',
        ...(t.state.branch ? [] : ['--detach']),
        '--',
        folder,
        t.state.branch || t.state.head,
      );
      if (git(folder, 'rev-parse', 'HEAD').toString().trim() !== t.state.head)
        throw Error('恢复后的 Git 引用不一致。');
      git(folder, 'read-tree', t.state.head);
      const patch = path.join(snap, 'index.patch');
      if (fs.statSync(patch).size)
        git(folder, 'apply', '--cached', '--binary', '--', patch);
      copy(path.join(snap, 'files'), folder);
      if (gitState(folder).index !== t.state.index)
        throw Error('恢复后的暂存区不一致。');
      db.prepare(
        'UPDATE ' + (main ? 'projects' : 'tasks') + ' SET folder=? WHERE id=?',
      ).run(folder, t.id);
    }
    if (has(db, 'archived_trees'))
      for (const t of db.prepare('SELECT task FROM archived_trees').all())
        db.prepare('UPDATE tasks SET folder=? WHERE id=?').run(
          path.join(dest, 'trees', uuid(t.task)),
          t.task,
        );
    for (const t of db
      .prepare('SELECT id FROM tasks WHERE project IS NULL')
      .all())
      db.prepare('UPDATE tasks SET folder=? WHERE id=?').run(
        path.join(dest, 'chats', uuid(t.id)),
        t.id,
      );
    // A rehearsal must not impersonate the source device or resend its outbox.
    const setting = db.prepare(
      'INSERT OR REPLACE INTO settings(name,value) VALUES(?,?)',
    );
    const owner = db
      .prepare("SELECT value FROM settings WHERE name='workspace.owner'")
      .get()?.value;
    if (owner && /^(github|google):[A-Za-z0-9_-]+$/.test(owner))
      setting.run('workspace.legacyOwner', owner);
    setting.run('machine.url', '');
    setting.run('machine.customUrl', '');
    setting.run('machine.restoreOffline', 'yes');
    setting.run('machine.accept', 'no');
    setting.run('machine.live', 'no');
    db.exec(
      "DELETE FROM settings WHERE name='machine.key' OR name GLOB 'machine.key.*' OR name GLOB 'machine.destination.*'",
    );
    check(db);
  } finally {
    db.close();
  }
  fs.renameSync(file, path.join(dest, 'studio.sqlite'));
  return dest;
}
function usage(root, db) {
  const sizes = {};
  for (const dir of ['logs', 'images', 'trees']) {
    sizes[dir] = 0;
    if (fs.existsSync(path.join(root, dir)))
      walk(
        path.join(root, dir),
        (name, isDir) => {
          if (!isDir)
            sizes[dir] += fs.statSync(path.join(root, dir, name)).size;
        },
        '',
        false,
        true,
      );
  }
  if (has(db, 'submission_images'))
    sizes.images += db
      .prepare(
        'SELECT coalesce(sum(length(bytes)),0) AS n FROM submission_images',
      )
      .get().n;
  sizes.diffs = has(db, 'run_changes')
    ? db
        .prepare(
          'SELECT coalesce(sum(length(CAST(patch AS BLOB))),0) AS n FROM run_changes',
        )
        .get().n
    : 0;
  return sizes;
}
function diagnose(db, id) {
  uuid(id);
  const stages = [];
  function stage(table, sql, label) {
    if (has(db, table))
      for (const r of db.prepare(sql).all(id))
        stages.push({ stage: label, ...r });
  }
  stage(
    'outgoing_jobs',
    'SELECT created,state FROM outgoing_jobs WHERE id=?',
    'sender',
  );
  stage('jobs', 'SELECT created,state FROM jobs WHERE id=?', 'directory');
  stage(
    'submissions',
    'SELECT draft IS NULL AS admitted FROM submissions WHERE id=?',
    'saved',
  );
  stage(
    'pending_inputs',
    'SELECT 1 AS queued FROM pending_inputs WHERE id=?',
    'queue',
  );
  stage('runs', 'SELECT state,started FROM runs WHERE id=?', 'engine');
  stage(
    'run_tools',
    "SELECT count(*) AS waiting FROM run_tools WHERE run=? AND approval='waiting' HAVING count(*)>0",
    'approval',
  );
  stage(
    'synced_turns',
    'SELECT count(*) AS destinations FROM synced_turns WHERE run=? HAVING count(*)>0',
    'sync',
  );
  return { request: id, stages };
}
function runCommand([cmd, root, target]) {
  try {
    if (cmd === 'backup' || cmd === 'restore')
      console.log((cmd === 'backup' ? backup : restore)(root, target));
    else {
      const db = new DatabaseSync(
        cmd === 'diagnose' ? root : path.join(root, 'studio.sqlite'),
        { readOnly: true },
      );
      try {
        if (!['usage', 'diagnose'].includes(cmd))
          throw Error('usage | diagnose | backup | restore');
        console.log(
          JSON.stringify(
            cmd === 'usage' ? usage(root, db) : diagnose(db, target),
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
const {
  Worker,
  isMainThread,
  workerData,
  parentPort,
} = require('node:worker_threads');
function backgroundUsage(root) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { root } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(Error('存储统计已中断。')));
  });
}
if (!isMainThread && workerData?.root) {
  const db = new DatabaseSync(path.join(workerData.root, 'studio.sqlite'), {
    readOnly: true,
  });
  try {
    parentPort.postMessage(usage(workerData.root, db));
  } finally {
    db.close();
  }
} else if (require.main === module) runCommand(process.argv.slice(2));
module.exports = {
  backup,
  restore,
  usage,
  diagnose,
  runCommand,
  backgroundUsage,
};
