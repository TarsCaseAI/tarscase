const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { field } = require('./workspace.cjs');

class Runner {
  constructor(workspace, command) {
    this.workspace = workspace;
    this.command = command;
    this.children = new Map();
    this.db = workspace.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY,
      task TEXT NOT NULL REFERENCES tasks(id), prompt TEXT NOT NULL,
      state TEXT NOT NULL, pid INTEGER, detail TEXT, started INTEGER NOT NULL)`);
  }
  latest(task) {
    return this.db
      .prepare('SELECT * FROM runs WHERE task=? ORDER BY rowid DESC LIMIT 1')
      .get(task);
  }
  status(task) {
    const run = this.latest(task);
    if (!run) return null;
    if (run.state === 'running' && !this.children.has(run.id)) {
      let alive = false;
      if (run.pid) {
        try {
          process.kill(run.pid, 0);
          alive = true;
        } catch (error) {
          alive = error.code === 'EPERM';
        }
      }
      if (!alive) {
        this.finish(
          run.id,
          'interrupted',
          '应用曾退出，未取得进程的退出状态。',
        );
        return this.latest(task);
      }
    }
    return run;
  }
  ensureIdle(task) {
    if (this.status(task)?.state === 'running')
      throw new Error('请等当前运行结束。');
  }
  finish(id, state, detail) {
    this.children.delete(id);
    this.db
      .prepare(
        'UPDATE runs SET state=?,detail=?,pid=NULL WHERE id=? AND state=?',
      )
      .run(state, detail, id, 'running');
  }
  start(taskId, input) {
    this.ensureIdle(taskId);
    const task = this.workspace.editable(taskId);
    const prompt = field(input, 64000);
    const command = this.command();
    const id = randomUUID();
    const folder = path.join(this.workspace.data, 'logs');
    fs.mkdirSync(folder, { recursive: true });
    const fd = fs.openSync(path.join(folder, id + '.log'), 'wx');
    try {
      this.workspace.reopen(taskId);
      this.db
        .prepare("INSERT INTO runs VALUES (?,?,?,'running',NULL,NULL,?)")
        .run(id, taskId, prompt, Date.now());
      const child = spawn(
        command.file,
        [
          ...(command.prefix || []),
          'exec',
          '--sandbox',
          'workspace-write',
          '-',
        ],
        {
          cwd: task.folder,
          windowsHide: true,
          stdio: ['pipe', fd, fd],
          shell: false,
        },
      );
      this.children.set(id, child);
      this.db
        .prepare('UPDATE runs SET pid=? WHERE id=?')
        .run(child.pid ?? null, id);
      child.once('error', (error) => this.finish(id, 'failed', error.message));
      child.once('close', (code, signal) =>
        this.finish(
          id,
          code === 0 ? 'done' : 'failed',
          signal || 'exit ' + code,
        ),
      );
      child.stdin.on('error', () => {}); // Early exit is reported by the child.
      child.stdin.end(prompt, 'utf8');
    } catch (error) {
      this.finish(id, 'failed', error.message);
      throw error;
    } finally {
      fs.closeSync(fd);
    }
    return id;
  }
  stop(task) {
    const run = this.status(task);
    if (!run || run.state !== 'running') return;
    const child = this.children.get(run.id);
    if (!child || !child.pid)
      throw new Error('这个进程由上次打开的应用启动，请在系统中检查它。');
    if (process.platform === 'win32') {
      const killer = path.join(
        process.env.SystemRoot,
        'System32',
        'taskkill.exe',
      );
      execFileSync(killer, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 15000,
      });
    } else {
      child.kill('SIGTERM');
    }
  }
  output(task) {
    const run = this.status(task);
    if (!run) return { run: null, log: '' };
    const file = path.join(this.workspace.data, 'logs', run.id + '.log');
    if (!fs.existsSync(file)) return { run, log: '' };
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 65536));
      const n = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const log =
        (size > buffer.length ? '…\n' : '') + buffer.toString('utf8', 0, n);
      return { run, log };
    } finally {
      fs.closeSync(fd);
    }
  }
}
module.exports = { Runner };
