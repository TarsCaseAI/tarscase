const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

function git(folder, ...args) {
  try {
    return execFileSync('git', ['--no-pager', '-C', folder, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 24 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (error) {
    throw new Error(
      String(error.stderr || error.message)
        .trim()
        .slice(-3000),
    );
  }
}
function field(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw new Error('请输入有效内容，最多 ' + max + ' 个字符。');
  return value.trim();
}
function at(folder) {
  return fs.realpathSync.native(folder);
}

class Workspace {
  constructor(data) {
    this.data = data;
    fs.mkdirSync(data, { recursive: true });
    this.db = new DatabaseSync(path.join(data, 'studio.sqlite'));
    this.db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL, folder TEXT NOT NULL, base TEXT NOT NULL, target TEXT NOT NULL,
        state TEXT NOT NULL, reviewed TEXT, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }
  close() {
    this.db.close();
  }
  getSetting(name) {
    return this.db.prepare('SELECT value FROM settings WHERE name=?').get(name)
      ?.value;
  }
  setSetting(name, value) {
    this.db
      .prepare('INSERT OR REPLACE INTO settings VALUES (?,?)')
      .run(name, value);
  }
  projects() {
    return this.db.prepare('SELECT * FROM projects ORDER BY rowid DESC').all();
  }
  tasks(project) {
    return this.db
      .prepare(
        'SELECT * FROM tasks WHERE project=? ORDER BY created DESC, rowid DESC',
      )
      .all(project);
  }
  project(id) {
    const p = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    if (!p) throw new Error('项目不存在。');
    return p;
  }
  task(id) {
    const t = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!t) throw new Error('任务不存在。');
    return t;
  }
  openProject(folder) {
    const root = at(git(field(folder, 32767), 'rev-parse', '--show-toplevel'));
    git(root, 'rev-parse', '--verify', 'HEAD');
    this.db
      .prepare('INSERT OR IGNORE INTO projects VALUES (?,?)')
      .run(randomUUID(), root);
    return this.db.prepare('SELECT * FROM projects WHERE folder=?').get(root);
  }
  createTask(projectId, title) {
    const project = this.project(projectId);
    title = field(title, 180);
    const target = git(project.folder, 'symbolic-ref', '--short', 'HEAD');
    const base = git(project.folder, 'rev-parse', 'HEAD');
    const id = randomUUID();
    const folder = path.join(this.data, 'trees', id);
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    git(
      project.folder,
      'worktree',
      'add',
      '-b',
      'tarscase/' + id,
      folder,
      base,
    );
    try {
      this.db
        .prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,'open',NULL,?)")
        .run(id, projectId, title, folder, base, target, Date.now());
    } catch (error) {
      git(project.folder, 'worktree', 'remove', folder);
      git(project.folder, 'branch', '-d', 'tarscase/' + id);
      throw error;
    }
    return this.task(id);
  }
  checkTree(task) {
    const project = this.project(task.project);
    const common = (folder) =>
      at(
        git(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      );
    if (
      at(git(task.folder, 'rev-parse', '--show-toplevel')) !==
        at(task.folder) ||
      common(task.folder) !== common(project.folder) ||
      git(task.folder, 'branch', '--show-current') !== 'tarscase/' + task.id
    )
      throw new Error('任务工作树或分支已经变化，请检查工作树。');
  }
  editable(id) {
    const t = this.task(id);
    if (!['open', 'review'].includes(t.state)) throw new Error('任务已结束。');
    this.checkTree(t);
    return t;
  }
  reopen(id) {
    this.editable(id);
    this.db
      .prepare("UPDATE tasks SET state='open', reviewed=NULL WHERE id=?")
      .run(id);
  }
  review(id) {
    const t = this.editable(id);
    git(t.folder, 'merge-base', '--is-ancestor', t.base, 'HEAD');
    if (git(t.folder, 'status', '--porcelain', '--untracked-files=all')) {
      git(t.folder, 'add', '--all', '--', '.');
      if (git(t.folder, 'diff', '--cached', '--name-only'))
        git(t.folder, 'commit', '-m', 'Review: ' + t.title);
    }
    const tip = git(t.folder, 'rev-parse', 'HEAD');
    const diff = git(
      t.folder,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      t.base,
      tip,
      '--',
    );
    this.db
      .prepare("UPDATE tasks SET state='review', reviewed=? WHERE id=?")
      .run(tip, id);
    return { tip, diff };
  }
  savedReview(id) {
    const t = this.task(id);
    if (!t.reviewed) return null;
    const project = this.project(t.project);
    return {
      tip: t.reviewed,
      diff: git(
        project.folder,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        t.base,
        t.reviewed,
        '--',
      ),
    };
  }
  merge(id) {
    const t = this.editable(id);
    const project = this.project(t.project);
    if (
      t.state !== 'review' ||
      git(t.folder, 'rev-parse', 'HEAD') !== t.reviewed ||
      git(t.folder, 'status', '--porcelain', '--untracked-files=all')
    )
      throw new Error('工作树有新改动，请重新生成审阅版本。');
    if (
      git(project.folder, 'branch', '--show-current') !== t.target ||
      git(project.folder, 'status', '--porcelain', '--untracked-files=all')
    )
      throw new Error('请在原项目切回目标分支，并先处理已有改动。');
    const current = git(project.folder, 'rev-parse', 'HEAD');
    if (current !== t.reviewed) {
      if (current !== t.base)
        throw new Error('目标分支已前进，请在 Git 中手动整合并复核。');
      git(project.folder, 'merge', '--ff-only', t.reviewed);
    }
    this.db.prepare("UPDATE tasks SET state='merged' WHERE id=?").run(id);
  }
  discard(id) {
    this.editable(id);
    this.db.prepare("UPDATE tasks SET state='discarded' WHERE id=?").run(id);
  }
}
module.exports = { Workspace, field };
