const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const panel = require('./git-panel.cjs');
const { git } = panel;
const integration = require('./task-integration.cjs');
const conversationFork = require('./conversation-fork.cjs');
const publish = require('./git-publish.cjs');
const reviewIndex = require('./review.cjs');
const { RemoteOutbox } = require('./remote-outbox.cjs');
const { engineId } = require('./engines.cjs');
const taskColumns = `id TEXT PRIMARY KEY, project TEXT REFERENCES projects(id),
  title TEXT NOT NULL, folder TEXT NOT NULL, base TEXT, target TEXT,
  state TEXT NOT NULL, reviewed TEXT, created INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0`;
const projectQuery = `SELECT p.*, prefs.name, prefs.default_branch AS defaultBranch, COALESCE(prefs.removed,0) AS removed
  FROM projects p LEFT JOIN project_preferences prefs ON prefs.project=p.id`;

function field(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw new Error('请输入有效内容，最多 ' + max + ' 个字符。');
  return value.trim();
}
// Reject branch names that git itself refuses or that would act as options or
// ref patterns inside later `git show-ref refs/heads/<name>` arguments.
function refName(value) {
  const name = field(value, 32767);
  if (
    name.startsWith('-') ||
    name.endsWith('.') ||
    name.endsWith('/') ||
    name.includes('..') ||
    name.includes('//') ||
    name.includes('@{') ||
    /[ ~^:?*[\\\u0000-\u001f\u007f]/.test(name)
  )
    throw new Error('分支名称无效，请选择现有本地分支。');
  return name;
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
      this.remoteOutbox = new RemoteOutbox(this.db);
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
      CREATE TABLE IF NOT EXISTS conversation_forks(task TEXT PRIMARY KEY,source TEXT NOT NULL,through_run TEXT NOT NULL,code_tip TEXT,codex_profile TEXT);
      CREATE TABLE IF NOT EXISTS fork_turns(task TEXT NOT NULL,run TEXT NOT NULL,PRIMARY KEY(task,run));
      CREATE TABLE IF NOT EXISTS task_models(task TEXT PRIMARY KEY, model TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paired_tasks(task TEXT PRIMARY KEY,requirement TEXT NOT NULL,phase TEXT NOT NULL,
        implementation TEXT NOT NULL,message TEXT NOT NULL,permission TEXT,options TEXT,review TEXT,issue TEXT);
      CREATE TABLE IF NOT EXISTS paired_reviews(id TEXT PRIMARY KEY,task TEXT NOT NULL,base TEXT NOT NULL,
        tip TEXT NOT NULL,report TEXT);
      CREATE INDEX IF NOT EXISTS paired_reviews_task ON paired_reviews(task);
      CREATE TABLE IF NOT EXISTS catalog_clock(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO catalog_clock VALUES(1,0);
      CREATE INDEX IF NOT EXISTS task_navigation ON tasks(archived,created DESC)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS project_preferences(
      project TEXT PRIMARY KEY REFERENCES projects(id), name TEXT, default_branch TEXT, removed INTEGER NOT NULL DEFAULT 0)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS received_jobs(destination TEXT,id TEXT,digest TEXT,permission TEXT,PRIMARY KEY(destination,id));
      CREATE INDEX IF NOT EXISTS received_jobs_id ON received_jobs(id)`);
    for (const flag of ['pinned', 'unread'])
      if (!columns.some(c => c.name === flag))
        this.db.exec(`ALTER TABLE tasks ADD COLUMN ${flag} INTEGER NOT NULL DEFAULT 0`);
    for (const table of ['tasks', 'projects', 'project_preferences'])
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
    return this.db.prepare(projectQuery + ' WHERE COALESCE(prefs.removed,0)=0 ORDER BY p.rowid DESC').all();
  }
  navigation(archived = false) {
    const projects = this.projects().map((project) => ({
      ...project,
      tasks: [],
    }));
    const byId = new Map(projects.map((project) => [project.id, project]));
    const tasks = this.db
      .prepare(
        `SELECT id, project, title, state, target, reviewed, archived, created, engine, pinned, unread,
        (SELECT model FROM task_models WHERE task=tasks.id) AS lastModel,
        EXISTS(SELECT 1 FROM git_intents WHERE task=tasks.id AND kind='integrate') AS integrating,
        (SELECT parent.title FROM conversation_forks f JOIN tasks parent ON parent.id=f.source WHERE f.task=tasks.id) AS forkSource
      FROM tasks WHERE archived=? ORDER BY pinned DESC, created DESC, rowid DESC`,
      )
      .all(Number(archived));
    const chats = [];
    for (const task of tasks) {
      if (task.project === null) chats.push(task);
      else byId.get(task.project)?.tasks.push(task);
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
            .prepare(
              "SELECT task,kind FROM git_intents WHERE kind!='integrate'",
            )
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
    const p = this.db.prepare(projectQuery + ' WHERE p.id=?').get(id);
    if (!p) throw new Error('项目不存在。');
    return p;
  }
  task(id) {
    const t = this.db.prepare('SELECT *, (SELECT model FROM task_models WHERE task=tasks.id) AS lastModel FROM tasks WHERE id=?').get(id);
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
    this.db.prepare('UPDATE project_preferences SET removed=0 WHERE project=? AND removed=1').run(project.id);
    this.recoverWorktrees(project.id);
    return this.project(project.id);
  }
  updateProject(id, changes) {
    const p = this.project(id);
    const name = changes.name === undefined ? p.name : field(changes.name, 180);
    const branch = changes.defaultBranch === undefined ? p.defaultBranch : changes.defaultBranch;
    if (changes.defaultBranch && !this.branches(id).names.includes(branch))
      throw Error('请选择现有的本地分支。');
    this.db.prepare(`INSERT INTO project_preferences(project,name,default_branch) VALUES(?,?,?)
      ON CONFLICT(project) DO UPDATE SET name=excluded.name,default_branch=excluded.default_branch`)
      .run(id, name, branch || null);
  }
  removeProject(id) {
    this.project(id);
    this.db.prepare(`INSERT INTO project_preferences(project,removed) VALUES(?,1)
      ON CONFLICT(project) DO UPDATE SET removed=1`).run(id);
  }
  archiveProject(id, ensureSettled) {
    this.project(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of this.tasks(id)) {
        ensureSettled(t.id);
        this.setArchived(t.id, true);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  setTaskFlag(id, flag, value) {
    if (!['pinned', 'unread'].includes(flag) || typeof value !== 'boolean') throw Error('无效的对话状态。');
    this.task(id);
    this.db.prepare(`UPDATE tasks SET ${flag}=? WHERE id=? AND ${flag}!=?`).run(Number(value), id, Number(value));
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
        ? (project.defaultBranch && this.branches(projectId).names.includes(project.defaultBranch)
          ? project.defaultBranch : git(project.folder, 'branch', '--show-current'))
        : refName(branch);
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
    const intent = { id, project: projectId, title, base, target, engine, created: Date.now() };
    this.recordWorktree(intent);
    return this.finishWorktree(intent, false);
  }
  recordWorktree({ id, project, title, base, target, engine, created }) {
    this.db
      .prepare(
        'INSERT INTO worktree_creations(id,project,title,base,target,engine,created) VALUES(?,?,?,?,?,?,?)',
      )
      .run(id, project, title, base, target, engine, created);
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
    const fork = this.db
      .prepare(
        'SELECT code_tip,codex_profile FROM conversation_forks WHERE task=?',
      )
      .get(id);
    const tip = fork?.code_tip ?? base;
    const root = this.project(project).folder,
      folder = worktreeFolder(this.data, id);
    if (
      ![base, tip].every((hash) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash))
    )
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
        !registered.includes('HEAD ' + tip) ||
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
      git(root, 'worktree', 'add', '-b', 'tarscase/' + id, folder, tip);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          "INSERT INTO tasks(id,project,title,folder,base,target,state,created,engine) VALUES (?,?,?,?,?,?,'open',?,?)",
        )
        .run(id, project, title, folder, base, target, created, engine);
      if (fork)
        this.db
          .prepare('UPDATE tasks SET codex_profile=? WHERE id=?')
          .run(fork.codex_profile, id);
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
  integrating(id) {
    return !!this.db
      .prepare("SELECT 1 FROM git_intents WHERE task=? AND kind='integrate'")
      .get(id);
  }
  editable(id, allowIntegration = false) {
    if (this.busyGit.has(id)) throw Error('任务正在处理 Git 操作。');
    const t = this.task(id);
    if (t.archived) throw new Error('请先从归档恢复任务。');
    if (!['open', 'review'].includes(t.state)) throw new Error('任务已结束。');
    if (!allowIntegration && this.integrating(id))
      throw Error('请先完成或中止任务整合。');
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
    if (write && this.busyGit.has(scope?.id)) throw Error('已有 Git 操作正在进行。');
    if (scope?.type === 'task') {
      const task = write ? this.editable(scope.id) : this.task(scope.id);
      if (task.project === null) throw Error('普通对话没有 Git 工作树。');
      if (!write) this.checkTree(task);
      return {
        folder: task.folder,
        target: task.target,
        editable:
          !task.archived &&
          ['open', 'review'].includes(task.state) &&
          !this.integrating(task.id),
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
  gitCommitPatch(scope, hash, file) {
    return panel.patch(this.gitContext(scope).folder, hash, file);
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
  async syncBranch(scope, expected, operation) {
    if (!['fetch', 'pull'].includes(operation)) throw Error('无效的同步操作。');
    const { folder } = this.gitWriteContext(scope, expected);
    const pull = operation === 'pull';
    const upstream = () => git(folder, 'rev-parse', '--symbolic-full-name', '@{upstream}');
    const ref = pull ? upstream() : null;
    if (!git(folder, 'remote')) throw Error('此仓库尚未配置远端。');
    this.busyGit.add(scope.id);
    try {
      await panel.readGit(folder, 'fetch');
      if (!pull) return;
      const current = panel.parseStatus(git(folder, ...panel.statusArgs));
      if (this.gitContext(scope).folder !== folder || current.version.head !== expected.head ||
          current.version.branch !== expected.branch || upstream() !== ref)
        throw Error('分支或上游已变化，请刷新后重试。');
      if (current.files.some(file => file.xy !== '??'))
        throw Error('请先提交或保存工作树中的改动。');
      git(folder, 'merge', '--ff-only', '--no-autostash', '--', ref);
      if (scope.type === 'task' && git(folder, 'rev-parse', 'HEAD') !== expected.head)
        this.db.prepare("UPDATE tasks SET state='open',reviewed=NULL WHERE id=?").run(scope.id);
    } finally {
      this.busyGit.delete(scope.id);
    }
  }
  pushBranch(scope, version, remote) {
    return this.publish(scope, version, remote, null);
  }
  createPullRequest(scope, version, request) {
    return this.publish(scope, version, request.remote, request);
  }
  async publish(scope, version, remote, request) {
    const { folder } = this.gitWriteContext(scope, version);
    this.busyGit.add(scope.id);
    try {
      return await this.publishVersion(scope, folder, version, remote, request);
    } finally {
      this.busyGit.delete(scope.id);
    }
  }
  async publishVersion(scope, folder, version, remote, request) {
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
    return { folder, files, version };
  }
  changeIndex(scope, version, file, stage) {
    if (typeof stage !== 'boolean') throw new Error('无效的暂存操作。');
    const { folder, files } = this.gitWriteContext(scope, version);
    const paths = [];
    if (file === null) {
      if (files.some(entry => entry.conflict)) throw Error('请先单独处理冲突文件。');
      paths.push('.');
    }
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
  discardSelection(scope, expected, file) {
    const { folder, files, version } = this.gitWriteContext(scope, expected);
    if (file === null && expected.working !== version.working)
      throw Error('待放弃的文件已变化，请刷新后重试。');
    const entries = files.filter((f) => f.working && !f.conflict && (file === null || f.path === file));
    if (!entries.length) throw new Error('文件状态已变化，请刷新后重试。');
    const hash = createHash('sha256');
    for (const entry of entries) {
      const stat = fs.lstatSync(path.join(folder, entry.path), { bigint: true, throwIfNoEntry: false });
      if (stat?.isDirectory()) throw Error('请在对应仓库中处理目录的改动。');
      hash.update(JSON.stringify([entry.path, entry.xy, stat && [
        stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs,
      ].map(String)]));
    }
    return { folder, entries, stamp: hash.digest('hex') };
  }
  previewDiscard(scope, version, file) {
    return this.discardSelection(scope, version, file).stamp;
  }
  discardChanges(scope, version, file, stamp) {
    const { folder, entries, stamp: current } = this.discardSelection(scope, version, file);
    if (current !== stamp) throw Error('待放弃的文件已变化，请刷新后重试。');
    for (const [untracked, command] of [[false, ['restore', '--worktree']], [true, ['clean', '-f']]]) {
      let batch = [], size = 0;
      const flush = () => {
        if (batch.length) git(folder, '--literal-pathspecs', ...command, '--', ...batch);
        batch = [];
        size = 0;
      };
      for (const f of entries) {
        if ((f.xy === '??') !== untracked) continue;
        // Keep each command line well below the Windows limit.
        if (size + f.path.length > 24000) flush();
        batch.push(f.path);
        size += f.path.length + 3;
      }
      flush();
    }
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
    return panel.parseStatus(git(folder, ...panel.statusArgs)).version;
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
    if (this.busyGit.has(id) || this.integrating(id))
      throw Error('请先完成当前 Git 操作。');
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
        if (row.kind === 'integrate') {
          integration.reconcile(this, task, plan);
        } else if (row.kind === 'review') {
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
  integrationStatus(id) {
    return integration.status(this, this.editable(id, true));
  }
  preparePairedReview(id, reviewId) {
    const task = this.editable(id);
    const job = this.db.prepare("SELECT 1 FROM paired_tasks WHERE task=? AND review=? AND phase='preparing'").get(id,reviewId);
    if (!job) throw Error('协作阶段已变化。');
    let receipt = this.db.prepare('SELECT * FROM paired_reviews WHERE id=? AND task=?').get(reviewId,id);
    if (!receipt) {
      const { tip } = this.review(id);
      receipt = {id:reviewId,task:id,tip,base:task.base};
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT INTO paired_reviews(id,task,base,tip) VALUES(?,?,?,?)').run(reviewId,id,task.base,tip);
        this.recordWorktree({id:reviewId,project:task.project,title:'Claude 复核 · '+task.title,
          base:tip,target:task.target,engine:'claude',created:Date.now()});
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    const pending = this.db.prepare('SELECT * FROM worktree_creations WHERE id=?').get(reviewId);
    if (pending) this.finishWorktree(pending,true);
    this.checkPairedReview(id,reviewId);
    return receipt;
  }
  checkPairedReview(id, reviewId) {
    const receipt = this.db.prepare('SELECT base,tip FROM paired_reviews WHERE id=? AND task=?').get(reviewId,id);
    const parent = this.task(id), child = this.task(reviewId);
    this.checkTree(parent);
    this.checkTree(child);
    if (!receipt || parent.base !== receipt.base || parent.reviewed !== receipt.tip ||
      git(parent.folder,'rev-parse','HEAD') !== receipt.tip || git(child.folder,'rev-parse','HEAD') !== receipt.tip ||
      git(parent.folder,'status','--porcelain','--untracked-files=all') ||
      git(child.folder,'status','--porcelain','--untracked-files=no'))
      throw Error('实现或复核工作树已变化，请重新复核当前版本。');
  }
  previewFork(source, run) {
    return conversationFork.preview(this, source, run);
  }
  forkConversation(source, run, id, expected) {
    return conversationFork.create(this, source, run, id, expected);
  }
  integrate(id, action, expected, file, choice) {
    return integration.apply(
      this,
      this.editable(id, true),
      action,
      expected,
      file,
      choice,
    );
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
    if (this.db.prepare('SELECT 1 FROM paired_reviews WHERE id=?').get(id))
      throw Error('请从 Codex 实现任务合入已复核的版本。');
    const pair = this.db.prepare('SELECT p.phase,r.tip,r.base FROM paired_tasks p LEFT JOIN paired_reviews r ON r.id=p.review WHERE p.task=?').get(id);
    if (pair && pair.phase !== 'stopped' &&
      (pair.phase !== 'approved' || pair.tip !== t.reviewed || pair.base !== t.base))
      throw Error('该版本尚未通过 Claude 独立复核。');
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
        throw new Error(
          '目标分支已前进，请点击「更新任务分支」，完成后重新审阅。',
        );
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
