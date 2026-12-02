const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const deviceId = /^[0-9a-f]{64}$/;
const engineNames = ['codex', 'claude', 'deepseek', 'kimi'];
const presenceTtlMs = 70000;
function engine(value) {
  if (!engineNames.includes(value)) reject(400, '无效的引擎。');
  return value;
}
function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}
function string(value, max) {
  if (typeof value !== 'string' || value.length > max)
    reject(400, '无效的文本字段。');
  return value;
}
function id(value) {
  if (!uuid.test(string(value, 36))) reject(400, '无效编号。');
  return value;
}
function number(value) {
  if (!Number.isSafeInteger(value) || value < 0) reject(400, '无效的数字。');
  return value;
}
function list(value, max) {
  if (!Array.isArray(value) || value.length > max)
    reject(400, '无效的进展批次。');
  return value;
}
function parseLive(input) {
  if (input == null) return null;
  const rows = new Map();
  for (const turn of list(input, 32)) {
    if (!turn || typeof turn !== 'object') reject(400, '无效的运行进展。');
    const task = id(turn.task);
    const approval = turn.approval && {
      id: turn.approval.id === null ? null : id(turn.approval.id),
      title: string(turn.approval.title, 500),
      detail: string(turn.approval.detail, 16384),
    };
    rows.set(task, {
      task,
      run: id(turn.run),
      revision: number(turn.revision),
      prompt: string(turn.prompt, 300),
      reply: string(turn.reply, 2048),
      tools: list(turn.tools, 8).map((tool) => ({
        title: string(tool?.title, 160),
        kind: string(tool?.kind, 24),
        status: string(tool?.status, 24),
      })),
      approval: approval || null,
    });
  }
  return rows;
}
function catalog(input) {
  if (!Array.isArray(input)) reject(400, '无效项目列表。');
  return input.map((p) => {
    if (!Array.isArray(p.tasks)) reject(400, '无效对话列表。');
    return {
      id: id(p.id),
      name: string(p.name, 512),
      tasks: p.tasks.map((t) => ({
        id: id(t.id),
        title: string(t.title, 180),
        state: string(t.state, 24),
        archived: t.archived === true,
        created: number(t.created),
        engine: engine(t.engine || 'codex'),
      })),
    };
  });
}
function gitQuery(data, machine) {
  const scope = { type: data?.scope?.type, id: id(data?.scope?.id) };
  const projects = JSON.parse(machine.catalog).filter(p => p.id !== '00000000-0000-4000-8000-000000000000');
  const found = projects.some(project => scope.type === 'project' && project.id === scope.id ||
    scope.type === 'task' && project.tasks.some(task => task.id === scope.id));
  if (!found) reject(404, '找不到远端 Git 工作树。');
  if (data.op === 'status') return { scope, op: 'status' };
  if (data.op === 'branches' && scope.type === 'project') return { scope, op: 'branches' };
  if (data.op !== 'patch') reject(400, '不支持的 Git 查询。');
  if (!['working', 'staged'].includes(data.area)) reject(400, '无效的差异范围。');
  return {
    scope, op: 'patch', file: string(data.file, 32768), area: data.area,
    version: {
      head: string(data.version?.head, 64),
      index: string(data.version?.index, 64),
      branch: string(data.version?.branch, 1024),
    },
  };
}
async function body(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) reject(413, '同步数据过大。');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    reject(400, '无效的 JSON。');
  }
}
function providerVerifier(env) {
  let google;
  return async (provider, credential) => {
    if (
      provider === 'github' &&
      env.GITHUB_CLIENT_ID &&
      env.GITHUB_CLIENT_SECRET
    ) {
      const auth = Buffer.from(
        env.GITHUB_CLIENT_ID + ':' + env.GITHUB_CLIENT_SECRET,
      ).toString('base64');
      const response = await fetch(
        'https://api.github.com/applications/' +
          encodeURIComponent(env.GITHUB_CLIENT_ID) +
          '/token',
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: {
            Authorization: 'Basic ' + auth,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'tarscase-machine-directory',
          },
          body: JSON.stringify({ access_token: credential }),
        },
      );
      if (!response.ok) throw Error('GitHub 授权无效');
      const result = await response.json();
      if (
        !Number.isSafeInteger(result.user?.id) ||
        result.app?.client_id !== env.GITHUB_CLIENT_ID
      )
        throw Error('身份无效');
      return {
        owner: 'github:' + result.user.id,
        expires: result.expires_at ? Date.parse(result.expires_at) : Infinity,
      };
    }
    if (provider === 'google' && env.GOOGLE_CLIENT_ID) {
      google ??= new (require('google-auth-library').OAuth2Client)();
      const ticket = await google.verifyIdToken({
        idToken: credential,
        audience: env.GOOGLE_CLIENT_ID,
      });
      const p = ticket.getPayload();
      if (!p?.sub) throw Error('身份无效');
      return { owner: 'google:' + p.sub, expires: p.exp * 1000 };
    }
    throw Error('此登录方式未启用');
  };
}
function createDirectory({
  file,
  verify = providerVerifier(process.env),
  now = Date.now,
}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=3000');
  if (db.prepare('PRAGMA user_version').get().user_version > 2) {
    db.close();
    throw Error('目录数据库需要更新版本。');
  }
  db.exec(`PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS machines(owner TEXT,id TEXT,name TEXT,seen INTEGER,active INTEGER,catalog TEXT,PRIMARY KEY(owner,id));
    CREATE TABLE IF NOT EXISTS turns(owner TEXT,device TEXT,task TEXT,seq INTEGER,content TEXT,PRIMARY KEY(owner,device,task,seq));
    CREATE TABLE IF NOT EXISTS jobs(owner TEXT,id TEXT,issuer TEXT,target TEXT,task TEXT,payload TEXT,digest TEXT,state TEXT,detail TEXT,created INTEGER,PRIMARY KEY(owner,id));
    CREATE TABLE IF NOT EXISTS approval_receipts(owner TEXT,target TEXT,issuer TEXT,task TEXT,run TEXT,id TEXT,allow INTEGER,state TEXT,created INTEGER,PRIMARY KEY(owner,target,id));
    CREATE INDEX IF NOT EXISTS waiting_approvals ON approval_receipts(owner,target,state);
    CREATE TABLE IF NOT EXISTS job_stages(owner TEXT,id TEXT,stage TEXT,seen INTEGER,PRIMARY KEY(owner,id,stage));
    CREATE TABLE IF NOT EXISTS revoked_devices(owner TEXT,id TEXT,PRIMARY KEY(owner,id));
    UPDATE approval_receipts SET state='expired' WHERE state='waiting';
    CREATE INDEX IF NOT EXISTS pending_jobs ON jobs(owner,target,state,created);
    UPDATE machines SET active=0;`);
  if (
    !db
      .prepare('PRAGMA table_info(machines)')
      .all()
      .some((c) => c.name === 'engines')
  )
    db.exec(
      "ALTER TABLE machines ADD COLUMN engines TEXT NOT NULL DEFAULT '[]'",
    );
  if (!db.prepare('PRAGMA table_info(machines)').all().some(c => c.name === 'display_name'))
    db.exec('ALTER TABLE machines ADD COLUMN display_name TEXT');
  db.prepare("INSERT OR IGNORE INTO metadata VALUES('registry',?)").run(
    randomUUID(),
  );
  db.exec('PRAGMA user_version=2; COMMIT');
  const registry = db
    .prepare("SELECT value FROM metadata WHERE key='registry'")
    .get().value;
  db.exec(
    'CREATE TEMP TABLE delivery_grants(owner TEXT,id TEXT,PRIMARY KEY(owner,id))',
  );
  const grant = db.prepare('INSERT OR IGNORE INTO delivery_grants VALUES(?,?)');
  const sessions = new Map();
  // Git reads live only for the duration of the request from the viewing device.
  const gitReads = new Map();
  const receiptFor = db.prepare(
    'SELECT * FROM approval_receipts WHERE owner=? AND target=? AND id=?',
  );
  const revoked = db.prepare(
    'SELECT 1 FROM revoked_devices WHERE owner=? AND id=?',
  );
  const fresh = (live) => live && now() - live.seen < 15000;
  function prune() {
    for (const [key, s] of sessions) {
      if (s.expires <= now()) sessions.delete(key);
      else if (!fresh(s.live)) s.live = null;
    }
    db.prepare(
      "UPDATE approval_receipts SET state='expired' WHERE state='waiting' AND created<=?",
    ).run(now() - 15000);
  }
  const sweep = setInterval(prune, 15000);
  sweep.unref();
  function offer(session, rows, acknowledgements) {
    prune();
    session.live = rows && { seen: now(), rows };
    const settle = db.prepare(
      "UPDATE approval_receipts SET state=? WHERE owner=? AND target=? AND task=? AND run=? AND id=? AND allow=? AND state!='applied'",
    );
    for (const ack of acknowledgements)
      settle.run(
        ack.state,
        session.owner,
        session.id,
        ack.task,
        ack.run,
        ack.id,
        Number(ack.allow),
      );
    const decisions = [];
    for (const r of db
      .prepare(
        "SELECT * FROM approval_receipts WHERE owner=? AND target=? AND state='waiting'",
      )
      .all(session.owner, session.id)) {
      const turn = rows?.get(r.task);
      if (turn?.run === r.run && turn.approval?.id === r.id)
        decisions.push({
          task: r.task,
          run: r.run,
          id: r.id,
          allow: !!r.allow,
        });
      else
        settle.run('expired', r.owner, r.target, r.task, r.run, r.id, r.allow);
    }
    return decisions;
  }
  function machine(owner, id) {
    const m = db
      .prepare('SELECT * FROM machines WHERE owner=? AND id=?')
      .get(owner, id);
    if (!m) reject(404, '找不到这台机器。');
    return m;
  }
  function onlineSession(owner, target) {
    return [...sessions.values()].find(s => s.owner === owner && s.id === target && s.expires > now());
  }
  async function route(req) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/v1/info')
      return { service: 'tarscase-machine-directory', protocol: 1 };
    if (req.method === 'POST' && url.pathname === '/v1/session') {
      const data = await body(req);
      if (!deviceId.test(string(data.key, 64))) reject(400, '无效的设备密钥。');
      const credential = string(data.credential, 16384);
      let user;
      try {
        user = await verify(data.provider, credential);
      } catch {
        reject(401, '同步服务未能验证账号，请检查服务配置或重新登录。');
      }
      const expires = Math.min(user.expires, now() + 30 * 60000);
      if (!(expires > now())) reject(401, '账号授权已过期。');
      const id = hash(data.key),
        token = randomBytes(32).toString('base64url');
      if (revoked.get(user.owner, id)) reject(403, '这台设备的授权已撤销。');
      let live = null;
      for (const [k, s] of sessions) {
        if (
          s.owner === user.owner &&
          s.id === id &&
          s.expires > now() &&
          fresh(s.live)
        )
          live = s.live;
        if (s.expires <= now() || (s.owner === user.owner && s.id === id))
          sessions.delete(k);
      }
      sessions.set(hash(token), { owner: user.owner, id, expires, live });
      return {
        token,
        owner: user.owner,
        id,
        registry,
        liveVersion: 1,
        capabilities: [
          'history-check',
          'approval-receipts',
          'device-revoke',
          'device-rename',
          'delivery-grants',
          'diagnostics',
          'history-paging',
          'remote-git',
          'project-branches',
        ],
      };
    }
    const bearer = req.headers.authorization || '';
    const k = hash(bearer.startsWith('Bearer ') ? bearer.slice(7) : '');
    const session = sessions.get(k);
    if (!session || session.expires <= now()) {
      sessions.delete(k);
      reject(401, '同步会话已结束。');
    }
    const { owner, id: local } = session;
    const checkSession = () => {
      if (sessions.get(k) !== session || session.expires <= now())
        reject(401, '同步会话已结束。');
    };
    const revoke = url.pathname.match(/^\/v1\/machines\/([0-9a-f]{64})$/);
    const gitTarget = url.pathname.match(/^\/v1\/machines\/([0-9a-f]{64})\/git$/);
    if (req.method === 'POST' && gitTarget) {
      const data = await body(req, 256 * 1024);
      checkSession();
      const target = gitTarget[1];
      const m = machine(owner, target);
      if (!m.active || now() - m.seen >= presenceTtlMs) reject(409, '执行机器已离线。');
      const peer = onlineSession(owner, target);
      if (!peer?.gitReads) reject(409, '请更新执行机器以查看 Git。');
      const query = gitQuery(data, m);
      if (query.op === 'branches' && !peer.projectBranches) reject(409, '请更新执行机器以选择起始分支。');
      if (gitReads.size >= 256 || [...gitReads.values()].filter(r => r.owner === owner && r.target === target).length >= 4)
        reject(409, '执行机器正在处理其他 Git 查询，请稍后刷新。');
      const ticket = randomUUID();
      let timer;
      try {
        const reply = await new Promise(resolve => {
          gitReads.set(ticket, { owner, target, query, resolve, offered: false });
          timer = setTimeout(() => resolve({ error: '执行机器未及时响应，请刷新重试。' }), 10000);
        });
        checkSession();
        if (reply.error) reject(409, string(reply.error, 512));
        return reply.result;
      } finally {
        clearTimeout(timer);
        gitReads.delete(ticket);
      }
    }
    const gitReply = url.pathname.match(/^\/v1\/git-results\/([a-f0-9-]{36})$/);
    if (req.method === 'POST' && gitReply) {
      const data = await body(req, 2 * 1024 * 1024);
      checkSession();
      const read = gitReads.get(gitReply[1]);
      if (!read || read.owner !== owner || read.target !== local || !read.offered)
        reject(404, 'Git 查询已结束。');
      read.resolve(data);
      return {};
    }
    if (req.method === 'PATCH' && revoke) {
      const name = string((await body(req)).name, 100).trim();
      checkSession();
      if (!name) reject(400, '请填写设备名称。');
      machine(owner, revoke[1]);
      db.prepare('UPDATE machines SET display_name=? WHERE owner=? AND id=?').run(name, owner, revoke[1]);
      return { name };
    }
    if (req.method === 'DELETE' && revoke) {
      const target = revoke[1];
      if (target === local) reject(400, '请从另一台设备撤销授权。');
      machine(owner, target);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT OR IGNORE INTO revoked_devices VALUES(?,?)').run(
          owner,
          target,
        );
        db.prepare(
          "UPDATE machines SET active=0,engines='[]' WHERE owner=? AND id=?",
        ).run(owner, target);
        db.prepare(
          "UPDATE jobs SET state='failed',detail='设备授权已撤销。',payload=NULL WHERE owner=? AND (target=? OR issuer=?) AND state='waiting'",
        ).run(owner, target, target);
        db.prepare(
          "UPDATE approval_receipts SET state='expired' WHERE owner=? AND (target=? OR issuer=?) AND state='waiting'",
        ).run(owner, target, target);
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
      for (const [token, s] of sessions)
        if (s.owner === owner && s.id === target) sessions.delete(token);
      return {};
    }
    if (req.method === 'POST' && url.pathname === '/v1/history/check') {
      const batch = await body(req);
      checkSession();
      const has = db.prepare(
        'SELECT 1 FROM turns WHERE owner=? AND device=? AND task=? AND seq=?',
      );
      return {
        missing: list(batch.turns, 512)
          .filter(
            (row) => !has.get(owner, local, id(row.task), number(row.seq)),
          )
          .map((row) => row.seq),
      };
    }
    const trace = url.pathname.match(/^\/v1\/diagnostics\/([0-9a-f-]{36})$/i);
    if (req.method === 'GET' && trace) {
      const job = db
        .prepare(
          'SELECT state,created FROM jobs WHERE owner=? AND id=? AND (issuer=? OR target=?)',
        )
        .get(owner, trace[1], local, local);
      if (!job) reject(404, '未找到请求。');
      return [
        { stage: 'directory', ...job },
        ...db
          .prepare(
            'SELECT stage,seen FROM job_stages WHERE owner=? AND id=? ORDER BY seen',
          )
          .all(owner, trace[1]),
      ];
    }
    const activityRoute = url.pathname.match(
      /^\/v1\/machines\/([a-f0-9]{64})\/tasks\/([a-f0-9-]{36})\/activity$/i,
    );
    if (activityRoute && ['GET', 'POST'].includes(req.method)) {
      const [, target, task] = activityRoute;
      const data = req.method === 'POST' ? await body(req) : null;
      if (
        req.method === 'POST' &&
        (!data || typeof data !== 'object' || Array.isArray(data))
      )
        reject(400, '无效的远程批准决定。');
      checkSession();
      const device = machine(owner, target);
      if (
        !JSON.parse(device.catalog).some((p) =>
          p.tasks.some((t) => t.id === task),
        )
      )
        reject(404, '找不到这个对话。');
      prune();
      const publisher = [...sessions.values()].find(
        (s) => s.owner === owner && s.id === target,
      );
      const live = publisher?.live?.rows.get(task) || null;
      const request = data ? id(data.id) : url.searchParams.get('request');
      const receipt = request && receiptFor.get(owner, target, id(request));
      if (data) {
        const run = id(data.run),
          allow = data.allow;
        if (typeof allow !== 'boolean' || local === target)
          reject(400, '无效的远程批准决定。');
        if (receipt) {
          if (
            receipt.task !== task ||
            receipt.run !== run ||
            !!receipt.allow !== allow
          )
            reject(409, '已有其他决定。');
          return { state: receipt.state };
        }
        if (!live || live.run !== run || live.approval?.id !== request)
          reject(409, '请求已结束或执行机器尚未同步。');
        db.prepare(
          "INSERT INTO approval_receipts VALUES(?,?,?,?,?,?,?,'waiting',?)",
        ).run(owner, target, local, task, run, request, Number(allow), now());
        return { state: 'waiting' };
      }
      const queued =
        live?.approval?.id && receiptFor.get(owner, target, live.approval.id);
      return {
        live,
        decision: queued?.state || null,
        receipt:
          receipt?.task === task
            ? {
                state: receipt.state,
                allow: !!receipt.allow,
                issuer: receipt.issuer,
              }
            : null,
      };
    }
    const jobRoute = url.pathname.match(/^\/v1\/jobs\/([\da-f-]{36})$/i);
    if (req.method === 'POST' && url.pathname === '/v1/jobs') {
      const data = await body(req);
      checkSession();
      const requestId = id(data.id),
        target = string(data.target, 64);
      const job = {
        id: requestId,
        project: data.project == null ? null : id(data.project),
        task: data.task == null ? null : id(data.task),
        engine: engine(data.engine),
        prompt: string(data.prompt, 64000).trim(),
      };
      if (data.branch != null) {
        job.branch = string(data.branch, 32767);
        if (!job.project || job.task || !job.branch.trim()) reject(400, '只有新建项目任务可以选择起始分支。');
      }
      if (!job.prompt || !deviceId.test(target) || target === local)
        reject(400, '请选择另一台设备并填写消息。');
      const payload = JSON.stringify(job),
        fingerprint = hash(payload);
      const existing = db
        .prepare(
          'SELECT issuer,target,digest,state FROM jobs WHERE owner=? AND id=?',
        )
        .get(owner, requestId);
      if (existing) {
        if (
          existing.issuer !== local ||
          existing.target !== target ||
          existing.digest !== fingerprint
        )
          reject(409, '请求编号已使用。');
        return {
          id: requestId,
          task: job.task || requestId,
          state: existing.state,
        };
      }
      const m = machine(owner, target);
      if (job.branch && !onlineSession(owner, target)?.projectBranches)
        reject(409, '执行机器未就绪或需要更新才能选择起始分支。');
      if (
        !m.active ||
        now() - m.seen >= presenceTtlMs ||
        !JSON.parse(m.engines).includes(job.engine)
      )
        reject(409, '目标设备离线或尚未启用该引擎。');
      const projects = JSON.parse(m.catalog);
      if (job.project && !projects.some((p) => p.id === job.project))
        reject(404, '找不到目标项目。');
      if (
        job.task &&
        !projects.some((p) =>
          p.tasks.some(
            (t) =>
              t.id === job.task &&
              !t.archived &&
              ['open', 'review'].includes(t.state) &&
              (t.engine || 'codex') === job.engine,
          ),
        )
      )
        reject(409, '对话已结束或引擎不匹配。');
      db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,'waiting','',?)").run(
        owner,
        requestId,
        local,
        target,
        job.task || requestId,
        payload,
        fingerprint,
        now(),
      );
      grant.run(owner, requestId);
      return { id: requestId, task: job.task || requestId, state: 'waiting' };
    }
    if (jobRoute && req.method === 'GET') {
      const row = db
        .prepare(
          'SELECT id,task,state,detail FROM jobs WHERE owner=? AND issuer=? AND id=?',
        )
        .get(owner, local, jobRoute[1]);
      if (!row) reject(404, '找不到请求。');
      return row;
    }
    if (jobRoute && req.method === 'POST') {
      const data = await body(req);
      checkSession();
      if (!['accepted', 'failed'].includes(data.state))
        reject(400, '无效的任务状态。');
      const row = db
        .prepare('SELECT state FROM jobs WHERE owner=? AND target=? AND id=?')
        .get(owner, local, jobRoute[1]);
      if (!row) reject(404, '找不到请求。');
      if (row.state === 'waiting')
        db.prepare(
          'UPDATE jobs SET state=?,detail=?,payload=NULL WHERE owner=? AND id=?',
        ).run(data.state, string(data.detail || '', 500), owner, jobRoute[1]);
      return {};
    }
    if (req.method === 'DELETE' && url.pathname === '/v1/session') {
      offer(session, null, []);
      sessions.delete(k);
      db.prepare('UPDATE machines SET active=0 WHERE owner=? AND id=?').run(
        owner,
        local,
      );
      return {};
    }
    if (req.method === 'POST' && url.pathname === '/v1/sync') {
      const data = await body(req);
      if (sessions.get(k) !== session || session.expires <= now())
        reject(401, '同步会话已结束。');
      const name = string(data.name, 512),
        tree =
          data.catalog === undefined
            ? null
            : JSON.stringify(catalog(data.catalog));
      if (!Array.isArray(data.turns) || data.turns.length > 10)
        reject(400, '无效的同步批次。');
      const items = data.turns.map((t) => ({
        task: id(t.task),
        seq: number(t.seq),
        started: number(t.started),
        state: string(t.state, 24),
        prompt: string(t.prompt, 64000),
        reply: string(t.reply, 131072),
        truncated: t.truncated === true,
        engine: engine(t.engine || 'codex'),
      }));
      const engines = Array.isArray(data.engines)
        ? [...new Set(data.engines.map(engine))]
        : [];
      // After restart a restored waiting job requires the original issuer's current outbox.
      // History repair never authorizes delivery.
      for (const request of list(data.confirmWaiting ?? [], 256)) {
        const row = db
          .prepare(
            "SELECT id FROM jobs WHERE owner=? AND issuer=? AND id=? AND state='waiting'",
          )
          .get(owner, local, id(request));
        if (row) grant.run(owner, row.id);
      }
      const rows = parseLive(data.live);
      const projectBranches = data.gitReads === true && data.projectBranches === true;
      const traceStage = db.prepare(
        'INSERT OR IGNORE INTO job_stages SELECT owner,id,?,? FROM jobs WHERE owner=? AND target=? AND id=?',
      );
      const acknowledgements = list(data.resolved ?? [], 32).map((r) => {
        if (
          !['applied', 'expired', 'unconfirmed'].includes(r?.state) ||
          typeof r.allow !== 'boolean'
        )
          reject(400, '无效的批准回执。');
        return {
          task: id(r.task),
          run: id(r.run),
          id: id(r.id),
          allow: r.allow,
          state: r.state,
        };
      });
      db.exec('BEGIN');
      try {
        db.prepare(
          `INSERT INTO machines(owner,id,name,seen,active,catalog,engines) VALUES(?,?,?,?,1,COALESCE(?,'[]'),?) ON CONFLICT(owner,id) DO UPDATE SET
          name=excluded.name,seen=excluded.seen,active=1,engines=excluded.engines,catalog=COALESCE(?,machines.catalog)`,
        ).run(owner, local, name, now(), tree, JSON.stringify(engines), tree);
        if (data.rename === true && name.trim() && name.length <= 100)
          db.prepare('UPDATE machines SET display_name=? WHERE owner=? AND id=?').run(name.trim(), owner, local);
        if (!engines.length)
          db.prepare(
            "UPDATE jobs SET state='failed',detail='目标设备已关闭远程执行。',payload=NULL WHERE owner=? AND target=? AND state='waiting'",
          ).run(owner, local);
        else if (!projectBranches)
          db.prepare(
            "UPDATE jobs SET state='failed',detail='请更新执行机器后重新选择起始分支。',payload=NULL WHERE owner=? AND target=? AND state='waiting' AND json_extract(payload,'$.branch') IS NOT NULL",
          ).run(owner, local);
        const put = db.prepare(
          'INSERT OR REPLACE INTO turns VALUES(?,?,?,?,?)',
        );
        for (const [i, turn] of items.entries()) {
          put.run(owner, local, turn.task, turn.seq, JSON.stringify(turn));
          if (uuid.test(data.turns[i].id))
            traceStage.run(
              'result-synced',
              now(),
              owner,
              local,
              data.turns[i].id,
            );
        }
        if (rows)
          for (const r of rows.values())
            traceStage.run(
              r.approval ? 'waiting-approval' : 'engine-active',
              now(),
              owner,
              local,
              r.run,
            );
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      session.gitReads = data.gitReads === true;
      session.projectBranches = projectBranches;
      const queries = [];
      if (session.gitReads) {
        const syncId = typeof data.syncId === 'string' && uuid.test(data.syncId) ? data.syncId : null;
        for (const [ticket, read] of gitReads) {
          if (read.owner !== owner || read.target !== local) continue;
          // Replay the same heartbeat's offers when its HTTP response was lost.
          if (read.offered && read.offered !== syncId) continue;
          read.offered = syncId || true;
          queries.push({ ticket, query: read.query });
        }
      }
      const branchDevices = new Set([...sessions.values()].filter(s => s.owner === owner && s.projectBranches && s.expires > now()).map(s => s.id));
      return {
        gitReads: queries,
        presenceTtlMs,
        decisions: offer(session, rows, acknowledgements),
        jobs: engines.length
          ? db
              .prepare(
                "SELECT payload FROM jobs WHERE owner=? AND target=? AND state='waiting' AND EXISTS(SELECT 1 FROM delivery_grants g WHERE g.owner=jobs.owner AND g.id=jobs.id) ORDER BY created,rowid LIMIT 8",
              )
              .all(owner, local)
              .map((r) => JSON.parse(r.payload))
          : [],
        outbox: db
          .prepare(
            'SELECT id,target,task,state,detail,created FROM jobs WHERE owner=? AND issuer=? ORDER BY created DESC,rowid DESC LIMIT 12',
          )
          .all(owner, local),
        devices: db
          .prepare(
            'SELECT id,COALESCE(display_name,name) AS name,seen,active,engines FROM machines WHERE owner=? ORDER BY name,id',
          )
          .all(owner)
          .map((m) => ({
            id: m.id,
            name: m.name,
            seen: m.seen,
            engines: JSON.parse(m.engines),
            online: !!m.active && now() - m.seen < presenceTtlMs,
            ...(branchDevices.has(m.id) && { projectBranches: true }),
          })),
      };
    }
    const parts = url.pathname.split('/');
    if (
      req.method === 'GET' &&
      parts[1] === 'v1' &&
      parts[2] === 'machines' &&
      deviceId.test(parts[3])
    ) {
      const m = machine(owner, parts[3]),
        projects = JSON.parse(m.catalog);
      if (parts.length === 4) return projects;
      if (
        parts.length === 7 &&
        parts[4] === 'tasks' &&
        parts[6] === 'turns' &&
        uuid.test(parts[5])
      ) {
        if (!projects.some((p) => p.tasks.some((t) => t.id === parts[5])))
          reject(404, '找不到这个对话。');
        const before = number(
          Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER),
        );
        // History paging: clients that send `limit` read the paged contract
        // `{items, hasMore, nextCursor}`; older clients keep the bare list.
        const paging = url.searchParams.has('limit');
        const limit = paging
          ? Math.min(
              100,
              Math.max(1, Number(url.searchParams.get('limit')) || 20),
            )
          : 10;
        const rows = db
          .prepare(
            'SELECT content FROM turns WHERE owner=? AND device=? AND task=? AND seq<? ORDER BY seq DESC LIMIT ?',
          )
          .all(owner, m.id, parts[5], before, limit + 1)
          .map((row) => JSON.parse(row.content));
        if (!paging) return rows.slice(0, limit);
        const items = rows.slice(0, limit);
        return {
          items,
          hasMore: rows.length > limit,
          nextCursor: items.length ? items.at(-1).seq : null,
        };
      }
    }
    reject(404, '无此接口。');
  }
  const server = http.createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      try {
        const data = await route(req);
        res
          .writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          })
          .end(JSON.stringify(data));
      } catch (error) {
        const status = error.status || 500;
        res
          .writeHead(status, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          })
          .end(
            JSON.stringify({
              error: error.status ? error.message : '同步服务暂时不可用。',
            }),
          );
      }
    },
  );
  server.closeDirectory = () =>
    new Promise((resolve) => {
      clearInterval(sweep);
      for (const read of gitReads.values()) read.resolve({ error: '设备目录已关闭。' });
      server.close(() => {
        db.close();
        resolve();
      });
      server.closeIdleConnections();
    });
  return server;
}
if (require.main === module) {
  const host = process.env.TARSCASE_BIND || '127.0.0.1',
    port = Number(process.env.PORT || 8787);
  const server = createDirectory({
    file: path.resolve(
      process.env.TARSCASE_DIRECTORY_DB || 'machine-directory.sqlite',
    ),
  });
  server.listen(port, host, () =>
    console.log('设备目录正在监听 ' + host + ':' + port),
  );
}
module.exports = { createDirectory, providerVerifier };
