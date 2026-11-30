const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const panel = require('./git-panel.cjs');
const publish = require('./git-publish.cjs');
const reviewIndex = require('./review.cjs');
const { engineId } = require('./engines.cjs');
const taskColumns = `id TEXT PRIMARY KEY, project TEXT REFERENCES projects(id),
  title TEXT NOT NULL, folder TEXT NOT NULL, base TEXT, target TEXT,
  state TEXT NOT NULL, reviewed TEXT, created INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0`;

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
function worktreeFolder(data, id) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw Error('任务编号无效。');
  return path.join(data, 'trees', id);
}

class Workspace {
  constructor(data, { recover = true } = {}) {
    this.busyGit = new Set();
    this.data = data;
    fs.mkdirSync(data, { recursive: true });
    this.db = new DatabaseSync(path.join(data, 'studio.sqlite'));
    try {
      this.db.exec('PRAGMA busy_timeout=3000');
      if (this.db.prepare('PRAGMA user_version').get().user_version > 2)
        throw Error('此工作区来自更新版本，请升级应用。');
      this.db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
      this.migrate();
      this.db.exec('PRAGMA user_version=2; COMMIT; PRAGMA foreign_keys=ON');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
    if (recover) {
      this.recoverWorktrees();
      this.recoverGit();
    }
  }
  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS tasks(${taskColumns});
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const columns = this.db.prepare('PRAGMA table_info(tasks)').all();
    if (!columns.some((column) => column.name === 'archived'))
      this.db.exec(
        'ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0',
      );
    const hasEngine = columns.some((c) => c.name === 'engine');
    if (columns.find((c) => c.name === 'project').notnull) {
      this.db
        .exec(`CREATE TABLE tasks_new(${taskColumns}${hasEngine ? ",engine TEXT NOT NULL DEFAULT 'codex'" : ''});
          INSERT INTO tasks_new SELECT id,project,title,folder,base,target,state,reviewed,created,archived${hasEngine ? ',engine' : ''} FROM tasks;
          DROP TABLE tasks;
          ALTER TABLE tasks_new RENAME TO tasks;`);
      if (this.db.prepare('PRAGMA foreign_key_check').get())
        throw Error('升级前的数据存在无效关联，已保留原数据库。');
    }
    if (!columns.some((c) => c.name === 'engine'))
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN engine TEXT NOT NULL DEFAULT 'codex'",
      );
    this.db.exec(`CREATE TABLE IF NOT EXISTS worktree_creations(
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL, base TEXT NOT NULL, target TEXT NOT NULL,
      engine TEXT NOT NULL, created INTEGER NOT NULL)`);
    if (!columns.some((c) => c.name === 'codex_profile'))
      this.db.exec('ALTER TABLE tasks ADD COLUMN codex_profile TEXT');
    this.db
      .exec(`CREATE TRIGGER IF NOT EXISTS bind_codex_profile AFTER INSERT ON tasks
      WHEN NEW.engine='codex' AND NEW.codex_profile IS NULL BEGIN
      UPDATE tasks SET codex_profile=(SELECT value FROM settings WHERE name='codex.activeProfile') WHERE id=NEW.id;
      END`);
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS git_intents(task TEXT PRIMARY KEY,kind TEXT NOT NULL,plan TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS publications(scope TEXT,kind TEXT,request TEXT,result TEXT,PRIMARY KEY(scope,kind));
      CREATE TABLE IF NOT EXISTS archived_trees(task TEXT PRIMARY KEY,tip TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog_clock(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO catalog_clock VALUES(1,0);
      CREATE INDEX IF NOT EXISTS task_navigation ON tasks(archived,created DESC)`);
    for (const table of ['tasks', 'projects'])
      for (const event of ['INSERT', 'UPDATE', 'DELETE'])
        this.db.exec(
          `CREATE TRIGGER IF NOT EXISTS catalog_${table}_${event} AFTER ${event} ON ${table} BEGIN UPDATE catalog_clock SET revision=revision+1 WHERE id=1; END`,
        );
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
  navigation(archived = false) {
    const projects = this.projects().map((project) => ({
      ...project,
      tasks: [],
    }));
    const byId = new Map(projects.map((project) => [project.id, project]));
    const tasks = this.db
      .prepare(
        `SELECT id, project, title, state, target, reviewed, archived, created, engine
      FROM tasks WHERE archived=? ORDER BY created DESC, rowid DESC`,
      )
      .all(Number(archived));
    const chats = [];
    for (const task of tasks) {
      if (task.project === null) chats.push(task);
      else byId.get(task.project).tasks.push(task);
    }
    return {
      machineName: this.getSetting('machine.name') || os.hostname(),
      recoveryNotice: this.db
        .prepare('SELECT title,id FROM worktree_creations ORDER BY created')
        .all()
        .map(
          (row) =>
            '任务「' +
            row.title +
            '」的工作树尚待核对：' +
            path.join(this.data, 'trees', row.id),
        )
        .concat(
          this.db
            .prepare('SELECT task,kind FROM git_intents')
            .all()
            .map(
              (r) =>
                '任务 ' +
                r.task +
                ' 的 ' +
                (r.kind === 'review' ? '审阅提交' : '合并') +
                ' 仍待核对。',
            ),
        )
        .join('\n'),
      projects,
      chats,
    };
  }
  tasks(project, archived = false) {
    return this.db
      .prepare(
        'SELECT * FROM tasks WHERE project=? AND archived=? ORDER BY created DESC, rowid DESC',
      )
      .all(project, Number(archived));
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
    const project = this.db
      .prepare('SELECT * FROM projects WHERE folder=?')
      .get(root);
    this.recoverWorktrees(project.id);
    return project;
  }
  branches(projectId) {
    const { folder } = this.project(projectId);
    const [worktreeGitDir, commonGitDir] = git(
      folder,
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir',
    ).split(/\r?\n/);
    const refs = git(
      folder,
      'for-each-ref',
      '--sort=refname',
      '--format=%(refname:lstrip=2)',
      'refs/heads/',
    );
    return {
      names: refs.split(/\r?\n/).filter(Boolean),
      current: git(folder, 'branch', '--show-current'),
      mainWorktree: worktreeGitDir === commonGitDir,
    };
  }
  createTask(projectId, title, branch, engine = 'codex', id = randomUUID()) {
    engineId(engine);
    const project = this.project(projectId);
    title = field(title, 180);
    const folder = worktreeFolder(this.data, id);
    if (this.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id))
      throw Error('该任务已存在。');
    const pending = this.db
      .prepare('SELECT * FROM worktree_creations WHERE id=?')
      .get(id);
    if (pending) {
      if (
        pending.project !== projectId ||
        pending.engine !== engine ||
        pending.title !== title ||
        (branch != null && pending.target !== branch)
      )
        throw Error('任务编号已被占用。');
      return this.finishWorktree(pending, true);
    }
    const target =
      branch == null
        ? git(project.folder, 'branch', '--show-current')
        : field(branch, 32767);
    if (!target) throw new Error('请选择作为任务起点的本地分支。');
    const base = git(
      project.folder,
      'show-ref',
      '--verify',
      '--hash',
      'refs/heads/' + target,
    );
    if (
      fs.existsSync(folder) ||
      git(
        project.folder,
        'for-each-ref',
        '--format=%(refname)',
        'refs/heads/tarscase/' + id,
      )
    )
      throw Error('同名工作树或分支已经存在，请核对。');
    const created = Date.now();
    this.db
      .prepare(
        'INSERT INTO worktree_creations(id,project,title,base,target,engine,created) VALUES(?,?,?,?,?,?,?)',
      )
      .run(id, projectId, title, base, target, engine, created);
    return this.finishWorktree(
      { id, project: projectId, title, base, target, engine, created },
      false,
    );
  }
  recoverWorktrees(project = null) {
    for (const intent of this.db
      .prepare(
        'SELECT * FROM worktree_creations WHERE (? IS NULL OR project=?) ORDER BY created',
      )
      .all(project, project)) {
      try {
        this.finishWorktree(intent, true);
      } catch {
        /* The intent stays visible until Git and the stored identity agree. */
      }
    }
  }
  finishWorktree(intent, recovering) {
    const { id, project, title, base, target, engine, created } = intent;
    const root = this.project(project).folder,
      folder = worktreeFolder(this.data, id);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))
      throw Error('工作树起点提交无效。');
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    if (path.relative(at(this.data), at(path.dirname(folder))) !== 'trees')
      throw Error('工作树目录已变化。');
    if (recovering && fs.existsSync(folder)) {
      const registered = git(root, 'worktree', 'list', '--porcelain', '-z')
        .split('\0\0')
        .map((record) => record.split('\0'))
        .find(
          ([line]) =>
            line.startsWith('worktree ') &&
            fs.existsSync(line.slice(9)) &&
            path.relative(at(folder), at(line.slice(9))) === '',
        );
      if (
        !registered ||
        registered.some((field) => /^(locked|prunable)( |$)/.test(field)) ||
        !registered.includes('branch refs/heads/tarscase/' + id) ||
        !registered.includes('HEAD ' + base) ||
        path.relative(at(path.dirname(folder)), at(folder)) !== id ||
        fs.existsSync(
          git(
            folder,
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'index.lock',
          ),
        )
      )
        throw Error('工作树与创建记录不一致，请核对。');
      this.checkTree({ id, project, folder });
    } else {
      git(root, 'worktree', 'add', '-b', 'tarscase/' + id, folder, base);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          "INSERT INTO tasks(id,project,title,folder,base,target,state,created,engine) VALUES (?,?,?,?,?,?,'open',?,?)",
        )
        .run(id, project, title, folder, base, target, created, engine);
      this.db.prepare('DELETE FROM worktree_creations WHERE id=?').run(id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.task(id);
  }
  createChat(title, engine = 'codex', id = randomUUID()) {
    engineId(engine);
    const folder = path.join(this.data, 'chats', id);
    const name = field(title, 180);
    fs.mkdirSync(folder, { recursive: true });
    this.db
      .prepare(
        "INSERT INTO tasks(id,title,folder,state,created,engine) VALUES(?,?,?,'open',?,?)",
      )
      .run(id, name, folder, Date.now(), engine);
    return this.task(id);
  }
  checkTree(task) {
    if (task.project === null) throw Error('普通对话没有 Git 工作树。');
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
    if (this.busyGit.has(id)) throw Error('任务正在处理 Git 操作。');
    const t = this.task(id);
    if (t.archived) throw new Error('请先从归档恢复任务。');
    if (!['open', 'review'].includes(t.state)) throw new Error('任务已结束。');
    if (t.project !== null) this.checkTree(t);
    return t;
  }
  renameTask(id, title) {
    this.task(id);
    this.db
      .prepare('UPDATE tasks SET title=? WHERE id=?')
      .run(field(title, 180), id);
  }
  gitContext(scope, write = false) {
    if (scope?.type === 'task') {
      const task = write ? this.editable(scope.id) : this.task(scope.id);
      if (task.project === null) throw Error('普通对话没有 Git 工作树。');
      if (!write) this.checkTree(task);
      return {
        folder: task.folder,
        target: task.target,
        editable: !task.archived && ['open', 'review'].includes(task.state),
      };
    }
    if (scope?.type !== 'project') throw new Error('请选择 Git 项目或任务。');
    const { folder } = this.project(scope.id);
    if (at(git(folder, 'rev-parse', '--show-toplevel')) !== at(folder))
      throw new Error('项目工作树已变化。');
    return { folder, target: null, editable: true };
  }
  async gitPanel(scope) {
    const { folder, target, editable } = this.gitContext(scope);
    const status = panel.parseStatus(
      await panel.readGit(folder, ...panel.statusArgs),
    );
    const count = Number(
      await panel.readGit(
        folder,
        'rev-list',
        '--count',
        status.version.head,
        '--',
      ),
    );
    return { ...status, target, editable, count };
  }
  gitHistory(scope, head, skip) {
    return panel.history(this.gitContext(scope).folder, head, skip);
  }
  gitCommitDetail(scope, hash) {
    return panel.detail(this.gitContext(scope).folder, hash);
  }
  gitCommitPatch(scope, hash) {
    return panel.patch(this.gitContext(scope).folder, hash);
  }
  async filePatch(scope, version, file, area) {
    const { folder } = this.gitContext(scope);
    const status = panel.parseStatus(
      await panel.readGit(folder, ...panel.statusArgs),
    );
    const entry = status.files.find((f) => f.path === file);
    if (
      !['working', 'staged'].includes(area) ||
      !entry?.[area] ||
      status.version.head !== version?.head ||
      status.version.branch !== version.branch ||
      status.version.index !== version.index
    )
      throw Error('文件状态已变化，请刷新后重试。');
    return panel.filePatch(folder, entry, area);
  }
  publishOptions(scope, version) {
    const { folder } = this.gitWriteContext(scope, version);
    return publish.options(folder);
  }
  pushBranch(scope, version, remote) {
    return this.publish(scope, version, remote, null);
  }
  createPullRequest(scope, version, request) {
    return this.publish(scope, version, request.remote, request);
  }
  async publish(scope, version, remote, request) {
    const { folder } = this.gitWriteContext(scope, version);
    const key = scope.type + '/' + scope.id,
      kind = request ? 'pr' : 'push';
    const data = JSON.stringify({
      version: { head: version.head, branch: version.branch },
      remote: { name: remote.name, key: remote.key },
      base: request?.base ?? null,
    });
    this.db
      .prepare('INSERT OR REPLACE INTO publications VALUES(?,?,?,NULL)')
      .run(key, kind, data);
    let result;
    try {
      result = request
        ? await publish.pullRequest(folder, version, request)
        : (await publish.push(folder, version, remote), version.head);
    } catch (e) {
      result = await publish
        .confirmed(folder, version, remote, request?.base ?? null)
        .catch(() => null);
      if (!result) throw e;
    }
    this.db
      .prepare(
        'UPDATE publications SET result=? WHERE scope=? AND kind=? AND request=?',
      )
      .run(result, key, kind, data);
    return result;
  }
  async lastPublication(scope, kind) {
    const key = scope.type + '/' + scope.id;
    const row = this.db
      .prepare(
        'SELECT request,result FROM publications WHERE scope=? AND kind=?',
      )
      .get(key, kind);
    if (!row) return null;
    const { folder } = this.gitContext(scope),
      { version, remote, base } = JSON.parse(row.request);
    const result =
      row.result || (await publish.confirmed(folder, version, remote, base));
    if (result && !row.result)
      this.db
        .prepare(
          'UPDATE publications SET result=? WHERE scope=? AND kind=? AND request=?',
        )
        .run(result, key, kind, row.request);
    return result || '尚未能从远端确认';
  }
  gitWriteContext(scope, expected) {
    const { folder } = this.gitContext(scope, true);
    const { version, files } = panel.parseStatus(
      git(folder, ...panel.statusArgs),
    );
    if (
      version.head !== expected?.head ||
      version.branch !== expected.branch ||
      version.index !== expected.index
    )
      throw new Error('分支、提交或暂存区已变化，请刷新后重试。');
    return { folder, files };
  }
  changeIndex(scope, version, file, stage) {
    if (typeof stage !== 'boolean') throw new Error('无效的暂存操作。');
    const { folder, files } = this.gitWriteContext(scope, version);
    const paths = [];
    if (file === null) paths.push('.');
    else {
      const entry = files.find(
        (f) => f.path === file && (stage ? f.working : f.staged),
      );
      if (!entry) throw new Error('文件状态已变化，请刷新后重试。');
      paths.push(entry.path);
      if (entry.original && entry.xy[stage ? 1 : 0] === 'R')
        paths.push(entry.original);
    }
    git(
      folder,
      '--literal-pathspecs',
      ...(stage ? ['add', '-A'] : ['restore', '--staged']),
      '--',
      ...paths,
    );
  }
  changeHunk(scope, version, file, area, digest, ordinal) {
    const { folder, files } = this.gitWriteContext(scope, version);
    const entry = files.find((f) => f.path === file);
    if (!['working', 'staged'].includes(area) || !entry?.[area])
      throw Error('文件状态已变化，请刷新后重试。');
    panel.changeHunk(folder, entry, area, digest, ordinal);
  }
  commitIndex(scope, version, message) {
    const text = field(message, 16000);
    const { folder, files } = this.gitWriteContext(scope, version);
    if (!files.some((f) => f.staged)) throw new Error('请先暂存要提交的文件。');
    git(folder, 'commit', '-m', text);
    if (scope.type === 'task')
      this.db
        .prepare("UPDATE tasks SET state='open', reviewed=NULL WHERE id=?")
        .run(scope.id);
  }
  releaseArchivedTree(id) {
    const task = this.task(id);
    if (!task.archived || !task.project)
      throw Error('只能回收已归档的项目工作树。');
    const folder = worktreeFolder(this.data, id);
    if (
      path.relative(at(folder), at(task.folder)) ||
      path.relative(at(this.data), at(folder)) !== path.join('trees', id)
    )
      throw Error('工作树路径已变化。');
    this.checkTree(task);
    if (
      git(folder, 'status', '--porcelain', '--untracked-files=all', '--ignored')
    )
      throw Error('工作树含有本机文件或未提交改动。');
    const tip = git(folder, 'rev-parse', 'HEAD'),
      repo = this.project(task.project).folder;
    if (git(repo, 'rev-parse', 'refs/heads/tarscase/' + id) !== tip)
      throw Error('恢复分支已变化。');
    this.db
      .prepare('INSERT OR REPLACE INTO archived_trees VALUES(?,?)')
      .run(id, tip);
    git(repo, 'worktree', 'remove', '--', folder);
    return tip;
  }
  setArchived(id, archived) {
    const task = this.task(id);
    const saved = this.db
      .prepare('SELECT tip FROM archived_trees WHERE task=?')
      .get(id);
    if (archived === false && saved) {
      const repo = this.project(task.project).folder,
        folder = worktreeFolder(this.data, id);
      if (
        path.relative(task.folder, folder) ||
        git(repo, 'rev-parse', 'refs/heads/tarscase/' + id) !== saved.tip
      )
        throw Error('归档分支已变化，请核对恢复位置。');
      if (!fs.existsSync(folder))
        git(repo, 'worktree', 'add', '--', folder, 'tarscase/' + id);
      this.checkTree(task);
      this.db.prepare('DELETE FROM archived_trees WHERE task=?').run(id);
    }
    if (typeof archived !== 'boolean') throw new Error('无效的归档状态。');
    this.db
      .prepare('UPDATE tasks SET archived=? WHERE id=?')
      .run(Number(archived), id);
  }
  reopen(id) {
    this.editable(id);
    this.db
      .prepare("UPDATE tasks SET state='open', reviewed=NULL WHERE id=?")
      .run(id);
  }
  previewReview(id, mode) {
    const t = this.editable(id);
    if (t.project === null) throw Error('普通对话没有 Git 工作树。');
    return reviewIndex.snapshot(t, mode);
  }
  review(id, plan = this.previewReview(id, 'all')) {
    const t = this.editable(id);
    if (t.project === null) throw Error('普通对话没有 Git 工作树。');
    const intent = { head: plan.head, tree: plan.tree, mode: plan.mode };
    const save = this.db.prepare(
      "INSERT OR REPLACE INTO git_intents VALUES(?,'review',?)",
    );
    save.run(id, JSON.stringify(intent));
    const tip = reviewIndex.snapshot(t, plan.mode, plan, (files) =>
      save.run(id, JSON.stringify({ ...intent, files })),
    );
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
    this.db.exec('BEGIN');
    try {
      this.setSetting('review.staged.' + id, plan.mode === 'staged' ? tip : '');
      this.db
        .prepare("UPDATE tasks SET state='review', reviewed=? WHERE id=?")
        .run(tip, id);
      this.db.prepare('DELETE FROM git_intents WHERE task=?').run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { tip, diff };
  }
  recoverGit() {
    for (const row of this.db.prepare('SELECT * FROM git_intents').all()) {
      try {
        const plan = JSON.parse(row.plan),
          task = this.task(row.task);
        this.checkTree(task);
        if (row.kind === 'review') {
          const tip = git(task.folder, 'rev-parse', 'HEAD');
          const index = git(
            task.folder,
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'index',
          );
          const lock = index + '.lock';
          if (fs.existsSync(lock)) {
            if (
              !plan.files ||
              reviewIndex.identity(lock) !== plan.files.lock ||
              reviewIndex.identity(index) !== plan.files.original
            )
              continue;
            if (tip === plan.head) {
              fs.unlinkSync(lock);
              this.db
                .prepare('DELETE FROM git_intents WHERE task=?')
                .run(task.id);
              continue;
            }
            if (
              git(task.folder, 'rev-parse', tip + '^') !== plan.head ||
              git(task.folder, 'rev-parse', tip + '^{tree}') !== plan.tree
            )
              continue;
            fs.renameSync(lock, index);
          }
          if (
            (tip !== plan.head &&
              git(task.folder, 'rev-parse', tip + '^') !== plan.head) ||
            git(task.folder, 'rev-parse', tip + '^{tree}') !== plan.tree ||
            git(task.folder, 'write-tree') !== plan.tree
          )
            continue;
          this.db.exec('BEGIN IMMEDIATE');
          try {
            this.setSetting(
              'review.staged.' + task.id,
              plan.mode === 'staged' ? tip : '',
            );
            this.db
              .prepare("UPDATE tasks SET state='review',reviewed=? WHERE id=?")
              .run(tip, task.id);
            this.db
              .prepare('DELETE FROM git_intents WHERE task=?')
              .run(task.id);
            this.db.exec('COMMIT');
          } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
          }
        } else if (
          row.kind === 'merge' &&
          task.state === 'review' &&
          task.reviewed === plan.tip &&
          git(
            this.project(task.project).folder,
            'rev-parse',
            'refs/heads/' + task.target,
          ) === plan.tip
        )
          this.merge(task.id);
      } catch {
        /* Keep the original intent when Git cannot prove the result. */
      }
    }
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
    const remaining = !!git(
      t.folder,
      'status',
      '--porcelain',
      '--untracked-files=all',
    );
    const partial =
      remaining && this.getSetting('review.staged.' + id) === t.reviewed;
    if (
      t.state !== 'review' ||
      git(t.folder, 'rev-parse', 'HEAD') !== t.reviewed ||
      (remaining && !partial)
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
      this.db
        .prepare("INSERT OR REPLACE INTO git_intents VALUES(?,'merge',?)")
        .run(id, JSON.stringify({ tip: t.reviewed }));
      git(project.folder, 'merge', '--ff-only', t.reviewed);
    }
    if (partial)
      this.db
        .prepare(
          "UPDATE tasks SET base=?,state='open',reviewed=NULL WHERE id=?",
        )
        .run(t.reviewed, id);
    else this.db.prepare("UPDATE tasks SET state='merged' WHERE id=?").run(id);
    this.db.prepare('DELETE FROM git_intents WHERE task=?').run(id);
  }
  discard(id) {
    this.editable(id);
    this.db.prepare("UPDATE tasks SET state='discarded' WHERE id=?").run(id);
  }
}
module.exports = { Workspace, field };
