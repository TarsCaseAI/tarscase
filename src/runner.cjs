const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { field } = require('./workspace.cjs');
const chatImages = require('./chat-images.cjs');
const { kinds, validatePermission, readModelOptions, engineId } = require('./engines.cjs');
const { createEngineAgent } = require('./acp-agent.cjs');
const { AcpTurn } = require('./acp-client.cjs');
const managedCodex = require('./managed-codex.cjs');
const { readAnswers } = require('./questions.cjs');
const { startChanges, finishChanges, lineCounts } = require('./turn-changes.cjs');
const { visibleRuns, historyPrompt } = require('./conversation-fork.cjs');

const { ownership } = require('./process-guard.cjs');
const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

class Runner {
  constructor(
    workspace,
    command,
    canDispatch = () => true,
    onSettled = () => {},
    slots = new (require('./capacity.cjs').EngineSlots)(),
  ) {
    this.workspace = workspace;
    this.slots = slots;
    this.slotKey = (id) => workspace.data + '|' + id;
    this.command = command;
    this.canDispatch = canDispatch;
    this.onSettled = onSettled;
    this.onAttention = () => {};
    this.editing = new Set();
    this.handoffs = new Map();
    this.continuing = new Set();
    this.automatic = new Set();
    this.queueErrors = new Map();
    this.sessions = new Map();
    this.idleCodex = new Map();
    this.unwritten = new Map();
    this.db = workspace.db;
    this.pair = new (require('./paired-review.cjs').PairedReview)(this);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.migrate();
      this.db.exec('COMMIT');
      this.slots.register(this.db);
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  migrate() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY,
      task TEXT NOT NULL REFERENCES tasks(id), prompt TEXT NOT NULL,
      state TEXT NOT NULL, pid INTEGER, detail TEXT, started INTEGER NOT NULL,
      thread TEXT, reply TEXT)`);
    const columns = this.db.prepare('PRAGMA table_info(runs)').all();
    if (!columns.some((column) => column.name === 'ended'))
      this.db.exec('ALTER TABLE runs ADD COLUMN ended INTEGER');
    if (!columns.some((column) => column.name === 'revision'))
      this.db.exec(
        'ALTER TABLE runs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0',
      );
    for (const name of [
      'guard',
      'thread',
      'reply',
      'model_options',
      'native_engine',
      'change_note',
      'plan',
    ]) {
      if (!columns.some((column) => column.name === name))
        this.db.exec('ALTER TABLE runs ADD COLUMN ' + name + ' TEXT');
    }
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS pending_inputs(id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),prompt TEXT NOT NULL, images INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS pending_task ON pending_inputs(task);
      CREATE TABLE IF NOT EXISTS run_steers(id TEXT PRIMARY KEY,run TEXT NOT NULL REFERENCES runs(id),prompt TEXT NOT NULL,images INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS steers_by_run ON run_steers(run);
      CREATE TABLE IF NOT EXISTS withdrawn_inputs(id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id));
      CREATE TABLE IF NOT EXISTS submissions(id TEXT PRIMARY KEY, task TEXT NOT NULL, digest TEXT NOT NULL, draft TEXT);
      CREATE TABLE IF NOT EXISTS submission_images(run TEXT NOT NULL REFERENCES submissions(id),name TEXT NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(run,name));
      CREATE INDEX IF NOT EXISTS runs_task ON runs(task);
      CREATE TABLE IF NOT EXISTS run_messages (
        position INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id),
        item TEXT, text TEXT NOT NULL, phase TEXT, UNIQUE(run, item)
      );
      CREATE TABLE IF NOT EXISTS run_tools (
        run TEXT NOT NULL REFERENCES runs(id), item TEXT NOT NULL, title TEXT,
        kind TEXT, status TEXT, approval TEXT, detail TEXT, after_message INTEGER, PRIMARY KEY(run,item)
      );
      CREATE INDEX IF NOT EXISTS run_tools_run ON run_tools(run);
      CREATE TABLE IF NOT EXISTS deferred_questions (
        run TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, form TEXT NOT NULL, PRIMARY KEY(run,id)
      );
      CREATE TABLE IF NOT EXISTS run_changes (
        run TEXT NOT NULL REFERENCES runs(id), path TEXT NOT NULL, patch TEXT NOT NULL,
        PRIMARY KEY(run,path)
      )`);
    if (!this.db.prepare('PRAGMA table_info(run_messages)').all().some((c) => c.name === 'phase'))
      this.db.exec('ALTER TABLE run_messages ADD COLUMN phase TEXT');
    const toolColumns = this.db.prepare('PRAGMA table_info(run_tools)').all();
    if (!toolColumns.some((column) => column.name === 'after_message'))
      this.db.exec('ALTER TABLE run_tools ADD COLUMN after_message INTEGER');
    const changeColumns = this.db.prepare('PRAGMA table_info(run_changes)').all();
    for (const name of ['added', 'removed']) {
      if (!changeColumns.some((column) => column.name === name))
        this.db.exec('ALTER TABLE run_changes ADD COLUMN ' + name + ' INTEGER');
    }
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS queue_revision(task TEXT PRIMARY KEY,n INTEGER NOT NULL)',
    );
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const row = op === 'DELETE' ? 'OLD' : 'NEW';
      this.db.exec(
        `CREATE TRIGGER IF NOT EXISTS queue_revision_${op} AFTER ${op} ON pending_inputs BEGIN INSERT INTO queue_revision VALUES(${row}.task,1) ON CONFLICT(task) DO UPDATE SET n=n+1; END`,
      );
    }
    const pendingColumns = this.db
      .prepare('PRAGMA table_info(pending_inputs)')
      .all();
    // Keep the reconnect cursor and its persisted projection in the same SQLite write.
    for (const table of ['run_messages', 'run_tools']) {
      for (const event of ['INSERT', 'UPDATE'])
        this.db
          .exec(`CREATE TRIGGER IF NOT EXISTS ${table}_revision_${event} AFTER ${event} ON ${table}
          BEGIN UPDATE runs SET revision=revision+1 WHERE id=NEW.run; END`);
    }
    this.db
      .exec(`CREATE TRIGGER IF NOT EXISTS run_state_revision AFTER UPDATE OF state ON runs
      WHEN OLD.state != NEW.state BEGIN UPDATE runs SET revision=revision+1 WHERE id=NEW.id; END`);
    for (const name of ['permission', 'model_options', 'steer_run']) {
      if (!pendingColumns.some((column) => column.name === name))
        this.db.exec('ALTER TABLE pending_inputs ADD COLUMN ' + name + ' TEXT');
    }
    if (!this.workspace.getSetting('migration.taskModels')) {
      this.db.exec(`INSERT OR IGNORE INTO task_models(task,model)
        SELECT id, COALESCE(
          (SELECT json_extract(model_options,'$.model') FROM pending_inputs WHERE task=t.id AND model_options IS NOT NULL ORDER BY rowid DESC LIMIT 1),
          (SELECT json_extract(model_options,'$.model') FROM runs WHERE task=t.id AND model_options IS NOT NULL ORDER BY rowid DESC LIMIT 1),
          (SELECT json_extract(r.model_options,'$.model') FROM conversation_forks f JOIN runs r ON r.id=f.through_run WHERE f.task=t.id), '')
        FROM tasks t WHERE id IN (SELECT task FROM runs UNION SELECT task FROM pending_inputs
          UNION SELECT task FROM withdrawn_inputs UNION SELECT task FROM conversation_forks)`);
      this.workspace.setSetting('migration.taskModels', '1');
    }
  }
  history(task) {
    return this.db
      .prepare(
        `SELECT id, started, substr(prompt, 1, 72) AS preview
      FROM runs WHERE task=? ORDER BY rowid DESC`,
      )
      .all(task);
  }
  historyPage(task, before) {
    if (!Number.isSafeInteger(before) || before < 1)
      throw Error('无效的历史位置。');
    const rows = this.db
      .prepare(
        'SELECT rowid AS seq,id,started,substr(prompt,1,72) AS preview FROM runs WHERE task=? AND rowid<? ORDER BY rowid DESC LIMIT 51',
      )
      .all(task, before);
    const more = rows.length > 50;
    if (more) rows.pop();
    const remaining = this.db
      .prepare('SELECT count(*) AS n FROM runs WHERE task=? AND rowid<?')
      .get(task, before).n;
    return { rows, remaining, next: more ? rows.at(-1).seq : null };
  }
  timeline(task, before = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(before) || before < 1)
      throw Error('无效的历史位置。');
    const turns = this.db
      .prepare(
        `SELECT r.rowid AS seq,r.task AS owner,r.id,r.prompt,r.reply,r.state,r.detail,r.started,r.ended,r.change_note AS changeNote,r.plan,t.engine
        FROM runs r JOIN tasks t ON t.id=r.task WHERE r.id IN (${visibleRuns}) AND r.rowid<? ORDER BY r.rowid DESC LIMIT 10`,
      )
      .all(task, task, before);
    for (const turn of turns) {
      turn.plan = turn.plan ? JSON.parse(turn.plan) : null;
      turn.steers = this.steers(turn.id);
      turn.inherited = turn.owner !== task;
      const messages = this.messages(turn.id);
      turn.reply = this.reply(turn, messages);
      const offsets = new Map([[0, 0]]);
      let end = 0;
      for (const [index, message] of messages.entries()) {
        end += (index ? 2 : 0) + message.text.length;
        offsets.set(message.position, end);
      }
      turn.imageCount =
        this.db
          .prepare('SELECT count(*) AS n FROM submission_images WHERE run=?')
          .get(turn.id).n ||
        chatImages.paths(this.workspace.data, turn.id).length;
      turn.tools = this.db
        .prepare(
          'SELECT item,title,kind,status,approval,detail,after_message FROM run_tools WHERE run=? ORDER BY rowid',
        )
        .all(turn.id)
        .map(({ after_message, ...tool }) => ({
          ...tool, replyOffset: offsets.get(after_message) ?? null,
        }));
      if (turn.state === 'done' && turn.reply) {
        const final = messages.find((message) => message.phase === 'final_answer');
        const lastTool = turn.tools.at(-1);
        if (final) {
          turn.finalReplyStart = offsets.get(final.position) - final.text.length;
        } else if (lastTool) {
          // Older turns saved each reply but did not record when the tools ran.
          const offset = lastTool.replyOffset ?? turn.reply.length - (messages.at(-1)?.text || turn.reply).length;
          turn.finalReplyStart = offset < turn.reply.length ? offset : 0;
        }
      }
      turn.changes = this.changeList(turn.id);
    }
    return turns;
  }
  changeList(run) {
    const files = this.db.prepare(
      'SELECT path,added,removed,CASE WHEN added IS NULL THEN patch END AS uncached FROM run_changes WHERE run=? ORDER BY path',
    );
    return Array.from(files.iterate(run), ({ path, added, removed, uncached }) =>
      uncached == null ? { path, added, removed } : { path, ...lineCounts(uncached) },
    );
  }
  turnPatch(task, run, path) {
    const row = this.db
      .prepare(
        `SELECT patch FROM run_changes WHERE run IN (${visibleRuns}) AND run=? AND path=?`,
      )
      .get(task, task, run, path);
    if (!row) throw Error('当前对话没有这条文件差异。');
    return row.patch;
  }
  recordTool(run, update) {
    this.db
      .prepare(
        `INSERT INTO run_tools(run,item,title,kind,status,approval,detail,after_message)
      VALUES (?,?,?,?,?,?,?,coalesce((SELECT max(position) FROM run_messages WHERE run=?),0))
      ON CONFLICT(run,item) DO UPDATE SET title=coalesce(?,run_tools.title,excluded.title),
        kind=coalesce(excluded.kind,run_tools.kind), approval=coalesce(excluded.approval,run_tools.approval),
        status=CASE WHEN (run_tools.status IN ('completed','failed') AND excluded.status IN ('pending','in_progress'))
                    OR (run_tools.status='in_progress' AND excluded.status='pending')
               THEN run_tools.status ELSE coalesce(excluded.status,run_tools.status) END,
        detail=coalesce(excluded.detail,run_tools.detail)`,
      )
      .run(
        run,
        update.toolCallId,
        update.title || update.approvalTitle || null,
        update.kind || null,
        update.status || null,
        update.approval || null,
        typeof update.rawOutput === 'string'
          ? update.rawOutput.slice(0, 500)
          : null,
        run,
        update.title || null,
      );
  }
  recordPlan(run, entries) {
    if (!Array.isArray(entries)) return;
    const plan = entries.slice(0, 50).map((entry) => ({
      content: String(entry?.content ?? '').slice(0, 500),
      status: ['pending', 'in_progress', 'completed'].includes(entry?.status) ? entry.status : 'pending',
    }));
    this.db.prepare('UPDATE runs SET plan=?, revision=revision+1 WHERE id=?')
      .run(plan.length ? JSON.stringify(plan) : null, run);
  }
  messageWriter(run) {
    // ACP engines can reuse a message ID for commentary on both sides of a tool call.
    const append = this.db.prepare(`INSERT INTO run_messages(run,item,text,phase)
      VALUES ($run,json_array($item,(SELECT item FROM run_tools WHERE run=$run ORDER BY rowid DESC LIMIT 1)),$text,$phase)
      ON CONFLICT(run,item) DO UPDATE SET text=run_messages.text || excluded.text, phase=coalesce(excluded.phase,run_messages.phase)`);
    return (item, text, phase) => {
      if (text) append.run({ run, item, text, phase: ['commentary', 'final_answer'].includes(phase) ? phase : null });
    };
  }
  messages(run) {
    return this.db
      .prepare('SELECT position,text,phase FROM run_messages WHERE run=? ORDER BY position')
      .all(run);
  }
  attention(taskId, kind, run, detail) {
    let text = detail || '';
    if (kind === 'done') {
      const messages = this.messages(run).filter(m => m.text.trim());
      text = (messages.findLast(m => m.phase !== 'commentary') || messages.at(-1))?.text || '';
    }
    const { title, project } = this.workspace.task(taskId);
    this.onAttention({ task: taskId, project, title, kind, text: Array.from(text.trim()).slice(0, 200).join('') });
  }
  reply(run, messages = this.messages(run.id)) {
    return messages.length
      ? messages.map((m) => m.text).join('\n\n')
      : run.reply;
  }
  pending(task) {
    return this.db
      .prepare(
        'SELECT id,prompt,images,permission,model_options,steer_run FROM pending_inputs WHERE task=? ORDER BY rowid',
      )
      .all(task);
  }
  steers(run) {
    return this.db.prepare('SELECT id,prompt,images FROM run_steers WHERE run=? ORDER BY rowid').all(run);
  }
  promptWithSteers(run) {
    return [run.prompt, ...this.steers(run.id).map(item => '引导：' + item.prompt)].join('\n\n');
  }
  applySteer(run, id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('DELETE FROM pending_inputs WHERE id=? AND steer_run=? RETURNING prompt,images').get(id, run);
      if (row) {
        this.db.prepare('INSERT INTO run_steers(id,run,prompt,images) VALUES(?,?,?,?)').run(id, run, row.prompt, row.images);
        this.db.prepare('UPDATE runs SET revision=revision+1 WHERE id=?').run(run);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  async steerInput(task, id, run, mode) {
    const active = this.latest(task);
    const session = this.sessions.get(run);
    const pending = this.pending(task);
    const item = pending.find(row => row.id === id);
    if (!item || !session || active?.id !== run || active.state !== 'running' ||
        !this.canDispatch() || this.editing.has(id) || this.handoffs.has(task) ||
        !mode || mode !== session.steerMode(item, pending[0] === item))
      throw Error('运行或待发送消息已变化，请核对队列。');
    if (mode === 'interrupt') {
      this.handoffs.set(task, id);
      try {
        this.automatic.delete(run);
        await this.cancelAndWait(active, session);
        if (this.handoffs.get(task) === id && this.canDispatch() &&
            this.latest(task, true)?.id === run && this.pending(task)[0]?.id === id)
          this.resumeQueue(task);
      } finally {
        if (this.handoffs.get(task) === id) this.handoffs.delete(task);
      }
      return;
    }
    const prompt = this.promptBlocks(item.prompt, id);
    // Claim before writing to the engine. A crash or a lost receipt must not replay this input.
    const claimed = this.db.prepare(
      'UPDATE pending_inputs SET steer_run=? WHERE task=? AND id=? AND steer_run IS NULL',
    ).run(run, task, id);
    if (!claimed.changes) throw Error('这条消息的引导状态已变化。');
    let accepted;
    try {
      accepted = await session.steer(id, prompt);
    } catch {
      if (this.db.prepare('SELECT 1 FROM run_steers WHERE id=?').get(id)) return;
      throw Error('引导结果待核实。消息已暂停自动发送。');
    }
    if (!accepted) {
      const refused = this.db.prepare('UPDATE pending_inputs SET steer_run=NULL WHERE id=? AND steer_run=?').run(id, run);
      if (refused.changes) throw Error('引擎未接收引导，消息仍在待发送队列中。');
    }
  }
  submit(
    task,
    input,
    images = [],
    id = randomUUID(),
    permission = null,
    selection = null,
    creation = null,
    hold = false,
    firstAgent = null,
  ) {
    validatePermission(permission);
    if (!threadId.test(id) || !threadId.test(task))
      throw Error('无效的消息编号。');
    const options = readModelOptions(selection);
    if (firstAgent != null) {
      engineId(firstAgent);
      if (creation) throw Error('新建任务时只需选择一次 Agent。');
    }
    const items = chatImages.validate(images);
    const prompt = field(input || (items.length ? '请看图。' : ''), 64000);
    const source = creation && {
      project: creation.project ?? null,
      branch: creation.branch ?? null,
      engine: creation.engine,
      ...(creation.reviewWithClaude === true && {reviewWithClaude:true}),
    };
    if (source?.reviewWithClaude && (!source.project || source.engine !== 'codex'))
      throw Error('独立复核需要本机 Codex 项目任务。');
    if (
      source &&
      (id !== task || !kinds.includes(source.engine))
    )
      throw Error('无效的新任务。');
    const draft = JSON.stringify({
      task,
      prompt,
      permission,
      options,
      source,
      images: items.length,
      ...(firstAgent && { firstAgent }),
    });
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          draft,
          ...items.map((i) =>
            createHash('sha256').update(i.bytes).digest('hex'),
          ),
        ]),
      )
      .digest('hex');
    const saved = this.db
      .prepare('SELECT digest,draft FROM submissions WHERE id=?')
      .get(id);
    if (saved && saved.digest !== digest)
      throw Error('消息编号已用于不同的内容或设置。');
    if (saved && !saved.draft) return id;
    this.pair.checkInput(task,id);
    if (!saved) {
      if (this.slots.queued() >= 256)
        throw Error('待处理消息已达上限，请先处理已有队列。');
      const legacy = this.db
        .prepare(
          'SELECT task FROM runs WHERE id=? UNION ALL SELECT task FROM pending_inputs WHERE id=? UNION ALL SELECT task FROM withdrawn_inputs WHERE id=?',
        )
        .get(id, id, id);
      if (legacy) throw Error('旧记录的消息编号已使用，请核对原消息。');
      if (source && this.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(task))
        throw Error('新任务编号已存在。');
      if (source?.project) this.workspace.project(source.project);
      const current = source ? null : this.workspace.editable(task);
      const engine = source?.engine || firstAgent || current.engine;
      if (items.length && engine === 'deepseek')
        throw Error('DeepSeek 当前支持文本消息。');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (firstAgent && current.engine !== firstAgent) {
          if (current.lastModel != null || this.pair.owner(task) || this.pair.job(task) ||
              this.db.prepare('SELECT 1 FROM submissions WHERE task=? LIMIT 1').get(task))
            throw Object.assign(Error('该对话已固定 Agent。'), { code: 'AGENT_FIXED' });
          const profile = firstAgent === 'codex' ? this.workspace.getSetting('codex.activeProfile') : null;
          this.db.prepare('UPDATE tasks SET engine=?,codex_profile=? WHERE id=?').run(firstAgent, profile || null, task);
        }
        this.db
          .prepare('INSERT INTO submissions VALUES(?,?,?,?)')
          .run(id, task, digest, draft);
        const put = this.db.prepare(
          'INSERT INTO submission_images VALUES(?,?,?)',
        );
        for (const item of items) put.run(id, item.name, item.bytes);
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
    }
    this.admit(id, JSON.parse(draft), hold);
    return id;
  }
  admit(id, { task, prompt, permission, options, source, images }, hold) {
    if (
      source &&
      !this.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(task)
    ) {
      const title = Array.from(prompt.split(/\r?\n/)[0]).slice(0, 60).join('');
      if (source.project)
        this.workspace.createTask(
          source.project,
          title,
          source.branch,
          source.engine,
          task,
        );
      else this.workspace.createChat(title, source.engine, task);
    }
    const current = this.workspace.editable(task);
    if (
      source &&
      (current.engine !== source.engine || current.project !== source.project)
    )
      throw Error('任务身份已变化。');
    const ready =
      !hold &&
      this.status(task)?.state !== 'running' &&
      !this.pending(task).length;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!options && current.lastModel) options = readModelOptions({ model: current.lastModel });
      this.db.prepare(`INSERT INTO task_models(task,model) VALUES(?,?)
        ON CONFLICT(task) DO UPDATE SET model=excluded.model WHERE model!=excluded.model`)
        .run(task, options?.model || '');
      this.db
        .prepare(
          'INSERT INTO pending_inputs(id,task,prompt,images,permission,model_options) VALUES(?,?,?,?,?,?)',
        )
        .run(
          id,
          task,
          prompt,
          images,
          permission,
          options && JSON.stringify(options),
        );
      this.db.prepare('UPDATE submissions SET draft=NULL WHERE id=?').run(id);
      if (source?.reviewWithClaude) this.pair.enroll(task,prompt,permission,options);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    if (ready) {
      try {
        this.resumeQueue(task);
      } catch (error) {
        this.queueErrors.set(task, error.message);
      }
    }
  }
  storedImages(id) {
    const rows = this.db
      .prepare(
        'SELECT name,bytes FROM submission_images WHERE run=? ORDER BY name',
      )
      .all(id);
    return rows.length
      ? rows.map((row) => ({
          mime: 'image/' + path.extname(row.name).slice(1),
          bytes: Buffer.from(row.bytes),
        }))
      : chatImages.read(this.workspace.data, id);
  }
  promptBlocks(prompt, id) {
    return [
      { type: 'text', text: prompt },
      ...this.storedImages(id).map(({ bytes, mime }) => ({
        type: 'image', mimeType: mime, data: bytes.toString('base64'),
      })),
    ];
  }
  queued(task, id) {
    const row = this.db
      .prepare(
        'SELECT id,prompt,images,steer_run FROM pending_inputs WHERE task=? AND id=?',
      )
      .get(task, id);
    if (!row) throw Error('这条消息已开始或已撤回。');
    return row;
  }
  beginEdit(task, id) {
    const row = this.queued(task, id);
    if (row.steer_run || this.handoffs.get(task) === id) throw Error('已请求引导，暂时无法编辑。');
    this.editing.add(id);
    return row;
  }
  endEdit(task, id, text) {
    const row = this.queued(task, id);
    if (row.steer_run || this.handoffs.get(task) === id) throw Error('已请求引导，暂时无法编辑。');
    if (text !== null)
      this.db
        .prepare('UPDATE pending_inputs SET prompt=? WHERE task=? AND id=?')
        .run(field(text, 64000), task, id);
    this.editing.delete(id);
    this.continueQueue(task);
  }
  withdraw(task, id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.queued(task, id);
      if (this.sessions.has(row.steer_run) || this.handoffs.get(task) === id)
        throw Error('正在引导当前回复，请等待结果。');
      this.db.prepare('DELETE FROM submission_images WHERE run=?').run(id);
      this.db.prepare('INSERT INTO withdrawn_inputs VALUES(?,?)').run(id, task);
      this.db
        .prepare('DELETE FROM pending_inputs WHERE task=? AND id=?')
        .run(task, id);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    this.editing.delete(id);
    chatImages.remove(this.workspace.data, id);
    this.continueQueue(task);
  }
  pauseQueues() {
    this.dropIdleCodex();
    for (const session of this.sessions.values()) session.launchKey = null;
    this.handoffs.clear();
    for (const row of this.db.prepare('SELECT id FROM pending_inputs').all())
      this.slots.waiting.delete(this.slotKey(row.id));
    this.automatic.clear();
    this.continuing.clear();
    this.editing.clear();
  }
  releaseEditors(ids = [...this.editing]) {
    const find = this.db.prepare('SELECT task FROM pending_inputs WHERE id=?');
    for (const id of ids) {
      if (!this.editing.delete(id)) continue;
      const queued = find.get(id);
      if (!queued) continue;
      this.automatic.delete(this.latest(queued.task)?.id);
      this.continuing.delete(queued.task);
    }
  }
  activeTask() {
    return this.db
      .prepare(
        `SELECT t.id, t.project FROM runs r JOIN tasks t ON t.id=r.task
      WHERE r.state='running' AND t.archived=0 ORDER BY
      EXISTS(SELECT 1 FROM run_tools u WHERE u.run=r.id AND u.approval='waiting') DESC, r.rowid DESC LIMIT 1`,
      )
      .get();
  }
  rememberBackgroundTask() {
    const task = this.activeTask();
    if (task) this.workspace.setSetting('desktop.backgroundTask', task.id);
  }
  lastLocalStart() {
    return this.db.prepare(`SELECT t.project,t.created FROM submissions s JOIN tasks t ON t.id=s.task
      WHERE s.id=s.task AND s.draft IS NULL AND NOT EXISTS(SELECT 1 FROM received_jobs r WHERE r.id=s.id)
      ORDER BY t.created DESC,t.rowid DESC LIMIT 1`).get();
  }
  reconnectTask() {
    const saved = this.workspace.getSetting('desktop.backgroundTask');
    const task =
      this.activeTask() ||
      (saved &&
        this.db
          .prepare('SELECT id,project FROM tasks WHERE id=? AND archived=0')
          .get(saved));
    if (saved) this.workspace.setSetting('desktop.backgroundTask', '');
    return task || null;
  }
  recoverInterrupted() {
    for (const row of this.db
      .prepare(
        'SELECT id,draft FROM submissions WHERE draft IS NOT NULL ORDER BY rowid',
      )
      .all()) {
      try {
        this.admit(row.id, JSON.parse(row.draft), true);
      } catch (error) {
        this.queueErrors.set(JSON.parse(row.draft).task, error.message);
      }
    }
    const stale = this.db
      .prepare("SELECT id,pid,guard FROM runs WHERE state='running'")
      .all();
    if (!stale.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.rememberBackgroundTask();
      for (const row of stale)
        if (ownership(row) === 'gone')
          this.finish(
            row.id,
            'interrupted',
            '后台进程曾退出，执行结果待核实。请核对后再继续。',
          );
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  resumeQueue(task) {
    this.ensureIdle(task);
    const row = this.db
      .prepare(
        'SELECT id,steer_run FROM pending_inputs WHERE task=? ORDER BY rowid LIMIT 1',
      )
      .get(task);
    if (!row) {
      this.continuing.delete(task);
      this.queueErrors.delete(task);
      return;
    }
    if (this.editing.has(row.id)) return;
    if (row.steer_run) throw Error('引导结果待核实。请核对当前回复后撤回此条，或重新发送。');
    this.queueErrors.delete(task);
    this.continuing.delete(task);
    const launch = () => {
      if (!this.canDispatch() || this.editing.has(row.id)) return false;
      const current = this.pending(task)[0];
      if (current?.id !== row.id || current.steer_run || this.status(task)?.state === 'running')
        return false;
      try {
        this.start(
          task,
          current.prompt,
          [],
          row.id,
          true,
          current.permission,
          JSON.parse(current.model_options),
        );
        return true;
      } catch (error) {
        this.queueErrors.set(task, error.message);
        return false;
      }
    };
    if (this.slots.active.has(this.slotKey(row.id))) return row.id;
    if (this.slots.acquire(this.slotKey(row.id), launch) && !launch()) {
      this.slots.release(this.slotKey(row.id));
      throw Error(this.queueErrors.get(task) || '队列已变化。');
    }
    return row.id;
  }
  continueQueue(task) {
    if (!this.continuing.has(task) || !this.canDispatch()) return;
    try {
      this.resumeQueue(task);
    } catch (e) {
      this.queueErrors.set(task, e.message);
      this.continuing.delete(task);
    }
  }
  latest(task, compact = false) {
    return this.db
      .prepare(
        'SELECT ' +
          (compact
            ? 'id,state,detail,started,revision,pid,guard,model_options'
            : '*') +
          ' FROM runs WHERE task=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(task);
  }
  status(task, compact = false) {
    const run = this.latest(task, compact);
    if (!run) return null;
    if (run.state === 'running' && !this.sessions.has(run.id)) {
      if (ownership(run) === 'gone') {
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
  ensureSettled(task) {
    this.ensureIdle(task);
    if (this.pending(task).length)
      throw Error('请先继续发送或撤回队列中的消息。');
  }
  takeIdleCodex(task) {
    const session = this.idleCodex.get(task);
    if (session) {
      this.idleCodex.delete(task);
      clearTimeout(session.idleTimer);
    }
    return session;
  }
  dropIdleCodex(task) {
    if (task !== undefined) this.takeIdleCodex(task)?.close();
    else for (const id of this.idleCodex.keys()) this.dropIdleCodex(id);
  }
  parkCodex(task, session) {
    if (this.idleCodex.size >= this.slots.limit) this.dropIdleCodex(this.idleCodex.keys().next().value);
    // The durable run now owns its output and deferred questions.
    session.bindTurn();
    session.external.onThread = null;
    session.external.onModel = null;
    this.idleCodex.set(task, session);
    session.idleTimer = setTimeout(() => this.dropIdleCodex(task), 20 * 60_000);
    session.idleTimer.unref();
  }
  finish(id, state, detail) {
    let row;
    try {
      this.db.exec('SAVEPOINT finish_run');
      try {
        this.db
          .prepare(
            `UPDATE run_tools SET
      status=CASE WHEN status IS NULL OR status IN ('pending','in_progress') THEN 'unconfirmed' ELSE status END,
      approval=CASE WHEN approval='waiting' THEN 'cancelled' ELSE approval END WHERE run=?
      AND (status IS NULL OR status IN ('pending','in_progress') OR approval='waiting')`,
          )
          .run(id);
        row = this.db
          .prepare(
            'UPDATE runs SET state=?,detail=?,ended=?,pid=NULL WHERE id=? AND state=? RETURNING task',
          )
          .get(state, detail, Date.now(), id, 'running');
        if (row && state === 'done') {
          for (const form of this.sessions.get(id)?.deferredQuestions || [])
            this.db.prepare('INSERT INTO deferred_questions(run,id,form) VALUES(?,?,?)').run(id, form.id, JSON.stringify(form));
        }
        this.db.exec('RELEASE finish_run');
      } catch (e) {
        // SQLITE_FULL can already have rolled back the transaction.
        if (this.db.isTransaction)
          this.db.exec('ROLLBACK TO finish_run; RELEASE finish_run');
        throw e;
      }
    } catch (error) {
      if (!this.sessions.has(id)) throw error;
      if (!this.unwritten.has(id)) {
        const timer = setTimeout(() => {
          this.unwritten.delete(id);
          this.finish(id, state, detail);
        }, 3000);
        timer.unref();
        this.unwritten.set(id, timer);
      }
      return;
    }
    const session = this.sessions.get(id);
    if (session?.warm) {
      if (row && state === 'done' && !session.cancelled && session.launchKey && this.canDispatch())
        this.parkCodex(row.task, session);
      else session.close();
    }
    this.sessions.delete(id);
    this.slots.release(this.slotKey(id));
    const automatic = this.automatic.delete(id);
    if (
      row &&
      automatic &&
      state === 'done' &&
      this.pending(row.task).length &&
      this.canDispatch()
    ) {
      this.continuing.add(row.task);
      this.continueQueue(row.task);
    }
    if (row) this.pair.kick(row.task);
    if (row && (state === 'failed' || (state === 'done' &&
        this.latest(row.task, true)?.id === id && !this.pending(row.task).length)))
      this.attention(row.task, state, id, detail);
    this.onSettled();
  }
  answerApproval(task, run, id, allow) {
    const session = this.sessions.get(run);
    if (!session || typeof allow !== 'boolean' || this.status(task)?.id !== run)
      throw Error('这项批准请求已结束。');
    session.answer(id, allow);
  }
  answerQuestion(task, run, id, values, followUp = false, permission = null, options = null) {
    const latest = this.status(task, true);
    if (!latest || latest.id !== run) throw Error('这条提问已结束。');
    const session = this.sessions.get(run);
    if (session && !followUp) return session.answerQuestion(id, values);
    const saved = latest.state === 'done' && followUp === true &&
      this.db.prepare('SELECT form FROM deferred_questions WHERE run=? AND id=?').get(run, id);
    if (!saved) throw Error('提问状态已变化，请重新查看。');
    if (values !== null) {
      const { text } = readAnswers(JSON.parse(saved.form), values);
      this.submit(task, text, [], id, permission, options);
    }
    this.db.prepare('DELETE FROM deferred_questions WHERE run=? AND id=?').run(run, id);
  }
  images(task, run) {
    if (
      !this.db
        .prepare(`SELECT 1 WHERE coalesce((SELECT run FROM run_steers WHERE id=?), ?) IN (${visibleRuns})`)
        .get(run, run, task, task)
    )
      throw Error('当前对话没有这条记录。');
    return this.storedImages(run);
  }
  start(
    taskId,
    input,
    images = [],
    id = randomUUID(),
    queued = false,
    permission = null,
    options = null,
  ) {
    this.ensureIdle(taskId);
    if (!queued)
      return this.submit(taskId, input, images, id, permission, options);
    const task = this.workspace.editable(taskId);
    this.pair.checkInput(taskId,id);
    task.reviewer = !!this.pair.owner(taskId);
    const prompt = field(
      input || (images.length ? '请看这张图片。' : ''),
      64000,
    );
    const previous = this.latest(taskId);
    if (!options && previous?.model_options) options = JSON.parse(previous.model_options);
    const command = { ...this.command(task.engine, options?.model, task) };
    if (!options && command.model) options = readModelOptions({ model: command.model });
    const thread = command.native && previous?.native_engine !== command.native
      ? null : previous?.thread ?? null;
    const folder = path.join(this.workspace.data, 'logs');
    fs.mkdirSync(folder, { recursive: true });
    const logFile = path.join(folder, id + '.log');
    const fd = fs.openSync(logFile, 'a');
    let recorded = false;
    let session;
    try {
      const preparedKey = command.managed ? managedCodex.sessionKeyReader(command, task, permission) : null;
      const launchKey = preparedKey?.();
      session = this.takeIdleCodex(taskId);
      if (session && (session.launchKey !== launchKey || session.sessionId !== thread ||
          session.selection !== JSON.stringify(options) || session.connection.signal.aborted || !session.external.alive())) {
        session.close();
        session = null;
      }
      command.guard = session?.guard || (process.platform === 'win32' ? randomUUID() : null);
      const content = this.promptBlocks(prompt, id);
      const legacyHistory = command.native === 'deepseek' && this.db.prepare(
        "SELECT 1 FROM runs WHERE task=? AND native_engine IS NULL AND state='done' LIMIT 1"
      ).get(taskId) && !this.db.prepare(
        "SELECT 1 FROM runs WHERE task=? AND native_engine='deepseek' AND state='done' LIMIT 1"
      ).get(taskId);
      const history = historyPrompt(this, taskId, thread, legacyHistory);
      if (history) content.unshift({ type: 'text', text: history });
      const brief = this.pair.context(taskId,id);
      if (brief) content.unshift({type:'text',text:brief});
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (
          queued &&
          !this.db
            .prepare('DELETE FROM pending_inputs WHERE task=? AND id=? AND steer_run IS NULL')
            .run(taskId, id).changes
        )
          throw Error('这条消息已开始或已撤回。');
        this.workspace.reopen(taskId);
        if (previous) this.db.prepare('DELETE FROM deferred_questions WHERE run=?').run(previous.id);
        if (options?.model)
          this.db.prepare("UPDATE task_models SET model=? WHERE task=? AND model=''").run(options.model, taskId);
        this.db
          .prepare(
            "INSERT INTO runs(id,task,prompt,state,started,thread,model_options,guard,native_engine) VALUES (?,?,?,'running',?,?,?,?,?)",
          )
          .run(
            id,
            taskId,
            prompt,
            Date.now(),
            thread,
            options && JSON.stringify(options),
            command.guard,
            command.native || null,
          );
        this.db.exec('COMMIT');
      } catch (e) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw e;
      }
      recorded = true;
      const onSpawn = (pid) =>
          this.db.prepare('UPDATE runs SET pid=? WHERE id=?').run(pid, id),
        onThread = (nativeId) =>
          this.db
            .prepare('UPDATE runs SET thread=? WHERE id=?')
            .run(nativeId, id);
      const onModel = model => {
        if (options || !model) return;
        try { options = readModelOptions({ model }); } catch { return; }
        this.db.exec('SAVEPOINT resolve_model');
        try {
          this.db.prepare("UPDATE task_models SET model=? WHERE task=? AND model=''").run(model, taskId);
          this.db.prepare('UPDATE runs SET model_options=?, revision=revision+1 WHERE id=?').run(JSON.stringify(options), id);
          this.db.exec('RELEASE resolve_model');
        } catch (error) {
          this.db.exec('ROLLBACK TO resolve_model; RELEASE resolve_model');
          throw error;
        }
      };
      const handlers = [
        this.messageWriter(id),
        (update) => this.recordTool(id, update),
        (caps) =>
          this.workspace.setSetting(
            'engine.capabilities.' + task.engine,
            JSON.stringify(caps),
          ),
        (input) => this.applySteer(id, input),
        (kind) => this.attention(taskId, kind, id),
        (entries) => this.recordPlan(id, entries),
      ];
      if (session) {
        session.external.logTo(fd);
        session.bindTurn(...handlers);
      } else {
        let adapter;
        if (command.managed || command.native) {
          const io = command.native
            ? require('./native-agents.cjs').transport(command, task, permission, fd)
            : managedCodex.transport(command, task.folder, fd);
          adapter = { ...io, thread, onThread, onModel };
        } else {
          adapter = createEngineAgent({ command, task, thread, fd, onSpawn, onThread, onModel });
        }
        session = new AcpTurn(adapter, ...handlers);
        session.launchKey = launchKey;
        session.preparedKey = preparedKey;
        session.guard = command.guard;
        if (!session.external && adapter.pid) onSpawn(adapter.pid);
      }
      if (session.external?.pid) onSpawn(session.external.pid);
      this.sessions.set(id, session);
      this.automatic.add(id);
      this.runTurn(id, task, () =>
        session.run(task, !!thread, content, permission, options),
      ).then(
        (reason) => {
          session.selection = JSON.stringify(options);
          session.external?.logTo?.(null);
          fs.closeSync(fd);
          this.finish(
            id,
            reason === 'end_turn' ? 'done' : 'interrupted',
            reason,
          );
        },
        (error) => {
          session.external?.logTo?.(null);
          fs.closeSync(fd);
          this.finish(id, 'failed', error.message);
        },
      );
    } catch (error) {
      session?.external?.logTo?.(null);
      session?.close();
      fs.closeSync(fd);
      if (recorded) this.finish(id, 'failed', error.message);
      throw error;
    }
    return id;
  }
  async runTurn(id, task, execute) {
    if (task.project === null) return execute();
    const note = this.db.prepare('UPDATE runs SET change_note=? WHERE id=?');
    note.run('本轮未能取得完整的工作树差异。', id);
    const baseline = await startChanges(task.folder).catch(() => null);
    try {
      return await execute();
    } finally {
      if (baseline) {
        const result = await finishChanges(baseline).catch(() => null);
        if (result) {
          this.db.exec('BEGIN');
          try {
            const insert = this.db.prepare(
              'INSERT INTO run_changes(run,path,patch,added,removed) VALUES (?,?,?,?,?)',
            );
            for (const file of result.files) {
              const { added, removed } = lineCounts(file.patch);
              insert.run(id, file.path, file.patch, added, removed);
            }
            note.run(result.note, id);
            this.db.exec('COMMIT');
          } catch {
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
            // Keep the capture note; recording a preview does not change the engine result.
          }
        }
      }
    }
  }
  stop(task) {
    this.handoffs.delete(task);
    const run = this.status(task);
    if (!run || run.state !== 'running') return;
    const session = this.sessions.get(run.id);
    if (!session)
      throw new Error('这个进程由上次打开的应用启动，请在系统中检查它。');
    this.automatic.delete(run.id);
    return this.cancelAndWait(run, session);
  }
  async cancelAndWait(run, session) {
    await session.cancel();
    const end = Date.now() + 15000;
    while (
      this.sessions.has(run.id) ||
      (run.guard && ownership(run) !== 'gone')
    ) {
      if (Date.now() >= end) throw Error('已请求停止，进程树尚未确认退出。');
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }
  output(task, runId, view) {
    const latest = this.status(task, view?.summary);
    const run =
      runId == null || runId === latest?.id
        ? latest
        : this.db
            .prepare('SELECT * FROM runs WHERE task=? AND id=?')
            .get(task, runId);
    if (runId != null && !run) throw new Error('当前任务没有这条运行记录。');
    const session = this.sessions.get(latest?.id);
    const deferred = latest?.state === 'done' &&
      this.db.prepare('SELECT id,form FROM deferred_questions WHERE run=? ORDER BY rowid LIMIT 1').get(latest.id);
    const question = session?.question;
    const activity =
      latest?.state === 'running'
        ? this.unwritten.has(latest.id)
          ? '正在重试保存执行结果'
          : !session
            ? '后台已断连，正在核对进程'
            : session.cancelled
              ? '正在取消'
              : session.approval
                ? '等待批准'
                : question && !question.async
                  ? '等待回答'
                  : Date.now() - session.lastEvent > 120000
                    ? '引擎已超过两分钟没有更新'
                    : '运行中'
        : null;
    const pair = this.pair.view(task);
    const cursor =
      view?.summary &&
      JSON.stringify([
        task,
        latest?.id,
        latest?.revision,
        session?.approval?.id,
        question?.id || deferred?.id,
        !!session?.prompting,
        this.handoffs.get(task),
        activity,
        this.queueErrors.get(task),
        pair?.version,
        this.db.prepare('SELECT n FROM queue_revision WHERE task=?').get(task)
          ?.n,
      ]);
    if (cursor && cursor === view.cursor) return { unchanged: true, cursor };
    const result = {
      pair,
      cursor,
      run: run ?? null,
      log: '',
      running: latest?.state === 'running',
      runningModel: latest?.state === 'running' ? JSON.parse(latest.model_options)?.model ?? null : null,
      latestId: latest?.id,
      timelineCursor: latest && latest.id + ':' + latest.revision,
      approval: this.sessions.get(latest?.id)?.approval,
      question: question || (deferred ? { ...JSON.parse(deferred.form), followUp: true } : undefined),
      pending: this.pending(task).map((item, index) => ({
        ...item,
        steerMode: session?.steerMode(item, index === 0) ?? null,
        steering: this.handoffs.get(task) === item.id || this.sessions.has(item.steer_run),
      })),
      queueError: this.queueErrors.get(task),
    };
    const selection =
      result.pending.at(-1) ||
      latest ||
      this.db
        .prepare(
          'SELECT r.model_options FROM conversation_forks f JOIN runs r ON r.id=f.through_run WHERE f.task=?',
        )
        .get(task);
    result.lastModel = this.db.prepare('SELECT model FROM task_models WHERE task=?').get(task)?.model ?? null;
    const options = JSON.parse(selection?.model_options || null);
    result.modelOptions = result.lastModel && result.lastModel !== options?.model
      ? readModelOptions({ model: result.lastModel }) : options;
    result.activity = activity;
    if (!run) return result;
    if (view?.summary) {
      delete run.reply;
      delete run.prompt;
      return result;
    }
    run.reply = this.reply(run);
    const file = path.join(this.workspace.data, 'logs', run.id + '.log');
    if (!fs.existsSync(file)) return result;
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 65536));
      const n = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      result.log =
        (size > buffer.length ? '…\n' : '') + buffer.toString('utf8', 0, n);
      return result;
    } finally {
      fs.closeSync(fd);
    }
  }
}
module.exports = { Runner };
