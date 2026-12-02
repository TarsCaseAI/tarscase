const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { Workspace } = require('./workspace.cjs');
const { Runner } = require('./runner.cjs');
const { generalProject, validRemoteJob } = require('./remote-outbox.cjs');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const defaultSyncUrl = process.env.TARSCASE_SYNC_URL || require('../package.json').tarscaseSyncUrl || '';
function accountKey(account) {
  if (
    !['github', 'google'].includes(account?.provider) ||
    typeof account.id !== 'string' ||
    !account.id
  )
    throw Error('账号身份无效。');
  return account.provider + ':' + account.id;
}
function accountDirectory(base, key) {
  return path.join(base.data, 'accounts', hash(key));
}
class AccountSpaces {
  constructor(base, previous, command, adopt, active = () => true, onSettled) {
    this.base = base;
    this.slots = new (require('./capacity.cjs').EngineSlots)();
    this.command = command;
    this.active = active;
    this.onSettled = onSettled;
    this.onAttention = () => {};
    this.open = new Map();
    let legacy = base.getSetting('workspace.legacyOwner');
    if (!legacy)
      legacy = previous
        ? accountKey(previous)
        : base.projects().length
          ? 'unassigned'
          : 'none';
    if (
      legacy === 'unassigned' &&
      /^(github|google):[A-Za-z0-9_-]+$/.test(adopt || '')
    ) {
      const dir = accountDirectory(base, adopt);
      let hasProjects = false;
      if (fs.existsSync(path.join(dir, 'studio.sqlite'))) {
        const existing = new Workspace(dir);
        try {
          hasProjects = existing.projects().length > 0;
        } finally {
          existing.close();
        }
      }
      if (!hasProjects) legacy = adopt;
      else console.warn('目标账号已有项目。已保留独立工作区与未分配的旧库。');
    }
    base.setSetting('workspace.legacyOwner', legacy);
    this.legacy = legacy;
  }
  get(account) {
    const key = accountKey(account);
    if (!this.open.has(key)) {
      const store =
        key === this.legacy
          ? this.base
          : new Workspace(accountDirectory(this.base, key));
      store.setSetting('workspace.owner', key);
      const runner = new Runner(
        store,
        (engine, model, task) => this.command(store, engine, model, task),
        () => this.active(key),
        this.onSettled,
        this.slots,
      );
      runner.onAttention = event => {
        if (this.active(key)) this.onAttention(event);
      };
      // Only the profile's single task host opens account runners.
      runner.recoverInterrupted();
      this.open.set(key, { store, runner });
      runner.pair.recover();
    }
    return this.open.get(key);
  }
  running() {
    return [...this.open.values()].some((s) => s.runner.sessions.size || s.runner.pair.busy.size);
  }
  pauseQueues() {
    for (const { runner } of this.open.values()) runner.pauseQueues();
  }
  releaseEditors() {
    for (const { runner } of this.open.values()) runner.releaseEditors();
  }
  detachDesktop() {
    this.releaseEditors();
    for (const { runner } of this.open.values())
      runner.rememberBackgroundTask();
  }
  close() {
    for (const { store, runner } of this.open.values()) {
      runner.dropIdleCodex();
      if (store !== this.base) store.close();
    }
  }
}
function endpoint(address) {
  const url = new URL(address);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
  )
    throw Error('同步服务需要 HTTPS，本机调试可用回环地址。');
  return url.href.replace(/\/$/, '');
}
function deviceSettings(store, defaultUrl = defaultSyncUrl) {
  const legacyUrl = store.getSetting('machine.url') || '';
  const customUrl = store.getSetting('machine.customUrl') ??
    (legacyUrl === defaultUrl.replace(/\/$/, '') ? '' : legacyUrl);
  return {
    url: store.getSetting('machine.restoreOffline') === 'yes' ? '' : customUrl || defaultUrl,
    customUrl,
    defaultUrl,
    name: store.getSetting('machine.name') || os.hostname(),
  };
}
class MachineClient {
  constructor({ url, key, name, store, proof, runner, engines = () => [] }) {
    this.url = endpoint(url);
    this.key = key;
    this.id = hash(key);
    this.name = name;
    this.store = store;
    this.proof = proof;
    this.runner = runner;
    this.engines = engines;
    this.capabilities = [];
    this.activeGitReads = 0;
    this.revision = 0;
    this.controller = new AbortController();
    this.retryAt = 0;
    this.serverRetryAt = 0;
    this.failures = 0;
    this.healthySince = 0;
    this.lastWake = -Infinity;
    this.devices = [];
    this.error = '';
    this.sentCatalog = null;
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS decision_acks(destination TEXT,id TEXT,data TEXT,PRIMARY KEY(destination,id))',
    );
    this.approvalTickets = new Map();
    this.registrySetting =
      'machine.destination.' + hash(this.url + '|' + this.id);
    this.destination = store.getSetting(this.registrySetting);
    this.outgoing = store.remoteOutbox;
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS synced_turns(destination TEXT,run TEXT,PRIMARY KEY(destination,run))',
    );
  }
  async request(
    route,
    method = 'GET',
    data,
    token = this.token,
    signal = this.controller.signal,
  ) {
    const closing = method === 'DELETE';
    if (!closing && Date.now() < this.retryAt)
      throw Error('设备目录暂时离线，正在等待重连。');
    let retryAfter = 0;
    try {
      const options = {
        method,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        headers: {
          ...(token && { Authorization: 'Bearer ' + token }),
          ...(data && { 'Content-Type': 'application/json' }),
        },
        body: data ? JSON.stringify(data) : undefined,
      };
      let response;
      try {
        response = await fetch(this.url + route, options);
      } catch (error) {
        const retryable =
          method === 'GET' ||
          route === '/v1/session' ||
          route === '/v1/sync' ||
          route === '/v1/history/check' ||
          /^\/v1\/jobs\/[a-f0-9-]+$/.test(route);
        if (
          !retryable ||
          !['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code)
        )
          throw error;
        signal.throwIfAborted();
        response = await fetch(this.url + route, options);
      }
      if (response.status === 429 || response.status === 503) {
        const after = response.headers.get('Retry-After');
        if (after)
          retryAfter = /^\d+$/.test(after)
            ? Number(after) * 1000
            : Math.max(0, Date.parse(after) - Date.now()) || 0;
      }
      const result = await response.json();
      if (!response.ok)
        throw Object.assign(Error(result.error || '设备同步失败。'), {
          status: response.status,
        });
      if (!closing && Date.now() >= this.retryAt) {
        this.retryAt = 0;
        this.healthySince ||= Date.now();
        if (Date.now() - this.healthySince >= 30000) this.failures = 0;
      }
      return result;
    } catch (error) {
      if (
        !closing &&
        !signal.aborted &&
        (!error.status ||
          error.status >= 500 ||
          [408, 429].includes(error.status))
      ) {
        const now = Date.now();
        if (retryAfter > 0)
          this.serverRetryAt = Math.max(
            this.serverRetryAt,
            now + Math.min(retryAfter, 24 * 3600000),
          );
        if (now >= this.retryAt) {
          this.failures = Math.min(this.failures + 1, 7);
          const delay = Math.min(
            30000,
            1000 * 2 ** (this.failures - 1) * (0.8 + Math.random() * 0.4),
          );
          this.retryAt = now + delay;
        }
        this.retryAt = Math.max(this.retryAt, this.serverRetryAt);
        this.healthySince = 0;
      }
      throw error;
    }
  }
  localCatalog() {
    const projects = this.store
      .projects()
      .map((p) => ({ id: p.id, name: p.name || path.basename(p.folder), tasks: [] }));
    const groups = new Map(projects.map((p) => [p.id, p.tasks]));
    const chats = [];
    groups.set(null, chats);
    for (const row of this.store.db
      .prepare(
        'SELECT id,project,title,state,archived,created,engine FROM tasks ORDER BY created DESC,rowid DESC',
      )
      .iterate()) {
      groups.get(row.project)?.push({
        id: row.id,
        title: row.title,
        state: row.state,
        archived: !!row.archived,
        created: row.created,
        engine: row.engine,
      });
    }
    if (chats.length)
      projects.push({
        id: generalProject,
        name: '普通对话',
        tasks: chats,
      });
    return projects;
  }
  batch(destination) {
    const db = this.store.db;
    const rows = db
      .prepare(
        `SELECT r.rowid AS seq,r.id,r.task,r.started,r.state,r.prompt,substr(r.reply,1,131073) AS reply,t.engine
      FROM runs r JOIN tasks t ON t.id=r.task WHERE r.state!='running' AND NOT EXISTS(SELECT 1 FROM synced_turns s WHERE s.destination=? AND s.run=r.id)
      ORDER BY r.rowid LIMIT 4`,
      )
      .all(destination);
    const messages = db.prepare(
      'SELECT substr(text,1,131073) AS text FROM run_messages WHERE run=? ORDER BY position',
    );
    return rows.map((row) => {
      let reply = '';
      for (const m of messages.iterate(row.id)) {
        reply += (reply ? '\n\n' : '') + m.text;
        if (reply.length > 131072) break;
      }
      reply ||= row.reply || '';
      const prompt = this.runner?.promptWithSteers(row) ?? row.prompt;
      return {
        ...row,
        prompt: prompt.length > 64000 ? prompt.slice(0, 63999) + '…' : prompt,
        reply: reply.slice(0, 131072),
        truncated: reply.length > 131072,
      };
    });
  }
  liveTurns() {
    const previous = this.approvalTickets;
    this.approvalTickets = new Map();
    if (!this.runner) return null;
    if (!this.runner.sessions.size) return [];
    const db = this.store.db;
    const turn = db.prepare(
      'SELECT id AS run, task, revision, substr(prompt,1,300) AS prompt FROM runs WHERE id=?',
    );
    const lastText = db.prepare(
      'SELECT substr(text,-2048) AS text FROM run_messages WHERE run=? ORDER BY position DESC LIMIT 1',
    );
    const tools = db.prepare(
      "SELECT substr(coalesce(title,'工具'),1,160) AS title,coalesce(kind,'other') AS kind,coalesce(status,'pending') AS status FROM run_tools WHERE run=? ORDER BY rowid DESC LIMIT 8",
    );
    return [...this.runner.sessions]
      .sort((a, b) => Number(!!b[1].approval) - Number(!!a[1].approval))
      .slice(0, 32)
      .map(([id, session]) => {
        const row = turn.get(id),
          approval = session.approval;
        let remoteApproval = null;
        if (approval) {
          if (approval.detail.length > 16384 || approval.title.length > 500)
            remoteApproval = {
              id: null,
              title: '请在执行机器上批准',
              detail: '操作详情超出远程预览上限。',
            };
          else {
            const old = previous.get(id);
            const ticket =
              old?.local === approval.id
                ? old
                : { id: randomUUID(), local: approval.id };
            this.approvalTickets.set(id, ticket);
            remoteApproval = {
              id: ticket.id,
              title: approval.title,
              detail: approval.detail,
            };
          }
        }
        return {
          ...row,
          prompt: row.prompt.slice(0, 300),
          reply: (lastText.get(id)?.text || '').slice(-2048),
          tools: tools
            .all(id)
            .reverse()
            .map((t) => ({ ...t, title: t.title.slice(0, 160) })),
          approval: remoteApproval,
        };
      });
  }
  receiveDecision(d) {
    if (
      this.store.db
        .prepare('SELECT 1 FROM decision_acks WHERE destination=? AND id=?')
        .get(this.destination, d.id)
    )
      return;
    const ticket = this.approvalTickets.get(d.run);
    const current =
      ticket &&
      ticket.id === d.id &&
      typeof d.allow === 'boolean' &&
      this.runner.sessions.get(d.run)?.approval?.id === ticket.local;
    const ack = {
      task: d.task,
      run: d.run,
      id: d.id,
      allow: d.allow,
      state: current ? 'unconfirmed' : 'expired',
    };
    const save = this.store.db.prepare(
      'INSERT OR REPLACE INTO decision_acks VALUES(?,?,?)',
    );
    save.run(this.destination, d.id, JSON.stringify(ack));
    if (!current) return;
    this.runner.answerApproval(d.task, d.run, ticket.local, d.allow);
    ack.state = 'applied';
    save.run(this.destination, d.id, JSON.stringify(ack));
  }
  async checkHistory() {
    const db = this.store.db;
    let after = 0;
    const next = db.prepare(
      'SELECT r.rowid AS seq,r.task FROM runs r JOIN synced_turns s ON s.run=r.id AND s.destination=? WHERE r.rowid>? ORDER BY r.rowid LIMIT 512',
    );
    const unmark = db.prepare(
      'DELETE FROM synced_turns WHERE destination=? AND run=(SELECT id FROM runs WHERE rowid=?)',
    );
    for (;;) {
      const turns = next.all(this.destination, after);
      if (!turns.length) return;
      const { missing } = await this.request('/v1/history/check', 'POST', {
        turns,
      });
      this.controller.signal.throwIfAborted();
      this.proof();
      const allowed = new Set(turns.map((t) => t.seq));
      for (const seq of missing)
        if (allowed.has(seq)) unmark.run(this.destination, seq);
      after = turns.at(-1).seq;
    }
  }
  async exchange(proof) {
    const s = await this.request(
      '/v1/session',
      'POST',
      { provider: proof.provider, credential: proof.credential, key: this.key },
      null,
    );
    this.controller.signal.throwIfAborted();
    if (s.owner !== proof.owner || s.id !== this.id)
      throw Error('同步服务返回了不同的账号或设备身份。');
    this.token = s.token;
    this.liveVersion = s.liveVersion;
    this.capabilities = s.capabilities || [];
    this.historyChecked = false;
    this.destination = hash(
      this.url + '|' + s.registry + '|' + s.owner + '|' + this.id,
    );
    this.store.setSetting(this.registrySetting, this.destination);
    this.sentCatalog = null;
  }
  async publish() {
    const proof = this.proof();
    if (!this.token) await this.exchange(proof);
    if (!this.historyChecked && this.capabilities.includes('history-check'))
      await this.checkHistory();
    this.historyChecked = true;
    let turns, received, decisions;
    do {
      this.controller.signal.throwIfAborted();
      this.proof();
      const revision = this.store.db
        .prepare('SELECT revision FROM catalog_clock WHERE id=1')
        .get().revision;
      const changed = this.sentCatalog !== revision;
      const projects = changed ? this.localCatalog() : undefined;
      turns = this.batch(this.destination);
      const data = {
        name: this.name,
        syncId: randomUUID(),
        os: process.platform,
        version: require('../package.json').version,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        gitReads: this.capabilities.includes('remote-git'),
        projectBranches: this.capabilities.includes('project-branches'),
        rename: this.store.getSetting('machine.pendingName') === this.name,
        confirmWaiting: this.capabilities.includes('delivery-grants')
          ? this.store.db
              .prepare(
                "SELECT id FROM outgoing_jobs WHERE destination=? AND state IN ('waiting','unconfirmed') ORDER BY created LIMIT 256",
              )
              .all(this.destination)
              .map((r) => r.id)
          : undefined,
        engines: await this.engines(),
        catalog: projects,
        turns,
        ...(this.liveVersion === 1 && {
          live: this.liveTurns(),
          resolved: this.store.db
            .prepare(
              "SELECT data FROM decision_acks WHERE destination=? AND (? OR json_extract(data,'$.state')!='unconfirmed') ORDER BY rowid LIMIT 32",
            )
            .all(
              this.destination,
              Number(this.capabilities.includes('approval-receipts')),
            )
            .map((r) => JSON.parse(r.data)),
        }),
      };
      const sampledAt = Date.now();
      const result = await this.request('/v1/sync', 'POST', data);
      this.controller.signal.throwIfAborted();
      this.proof();
      if (data.gitReads) {
        for (const read of (result.gitReads || []).slice(0, 4)) {
          if (this.activeGitReads < 4) this.answerGitRead(read).catch(() => {});
        }
      }
      for (const r of data.resolved || [])
        this.store.db
          .prepare('DELETE FROM decision_acks WHERE destination=? AND id=?')
          .run(this.destination, r.id);
      decisions = this.liveVersion === 1 ? result.decisions || [] : [];
      for (const d of decisions) this.receiveDecision(d);
      this.devices = result.devices;
      const local = this.devices.find(d => d.id === this.id);
      this.presence = { sampledAt, serverTime: local?.seen, ttl: result.presenceTtlMs || 70000 };
      const reported = local?.name;
      if (data.rename && reported === data.name)
        this.store.db.prepare("DELETE FROM settings WHERE name='machine.pendingName' AND value=?").run(reported);
      if (reported && reported !== this.name && !this.store.getSetting('machine.pendingName')) {
        this.store.setSetting('machine.name', reported);
        this.name = reported;
        this.revision++;
      }
      this.outbox = result.outbox || [];
      this.sentCatalog = revision;
      this.error = '';
      const mark = this.store.db.prepare(
        'INSERT OR IGNORE INTO synced_turns VALUES(?,?)',
      );
      for (const t of turns) mark.run(this.destination, t.id);
      received = result.jobs || [];
      for (const job of received) {
        this.controller.signal.throwIfAborted();
        this.proof();
        let state = 'accepted',
          detail = '';
        try {
          this.receive(
            job,
            job.task ? await this.engines(job.task) : data.engines,
          );
        } catch (e) {
          state = 'failed';
          detail = e.code === 'BRANCH_GONE' ? e.message : '执行机器未能接收任务，请检查项目、引擎配置和任务状态。';
        }
        await this.request('/v1/jobs/' + encodeURIComponent(job.id), 'POST', {
          state,
          detail,
        });
      }
    } while (turns.length === 4 || received.length || decisions.length);
    await this.outgoing.reconcile(this.destination, this.outbox, (route, method, body) => {
      this.controller.signal.throwIfAborted();
      this.proof();
      if (body?.branch && !this.capabilities.includes('project-branches'))
        throw Object.assign(Error('请更新设备目录后重新选择起始分支。'), { status: 409 });
      return this.request(route, method, body);
    });
  }
  receive(job, supported = this.engines()) {
    if (!validRemoteJob(job) || !this.runner || !supported.includes(job.engine))
      throw Error('无效任务。');
    const id = job.task || job.id;
    const data = JSON.stringify([
      id,
      job.project ?? null,
      job.engine,
      job.prompt,
      ...(job.branch == null ? [] : [job.branch]),
    ]);
    const digest = hash(data);
    const scope = this.destination;
    const receipt = this.store.db
      .prepare('SELECT * FROM received_jobs WHERE destination=? AND id=?')
      .get(scope, job.id);
    if (receipt && receipt.digest !== digest) throw Error('远程请求编号冲突。');
    if (!receipt && job.project && this.store.project(job.project).removed)
      throw Error('项目已从执行机器移除。');
    if (!receipt && job.branch && !this.store.branches(job.project).names.includes(job.branch))
      throw Object.assign(Error('起始分支已不存在，请重新选择。'), { code: 'BRANCH_GONE' });
    const permission = receipt ? receipt.permission : 'ask';
    if (!receipt)
      this.store.db
        .prepare('INSERT INTO received_jobs VALUES(?,?,?,?)')
        .run(scope, job.id, digest, permission);
    if (job.task) {
      const task = this.store.task(id);
      if (task.project !== (job.project ?? null) || task.engine !== job.engine)
        throw Error('目标任务已变化。');
    }
    this.runner.submit(
      id,
      job.prompt,
      [],
      job.id,
      permission,
      null,
      job.task
        ? null
        : { project: job.project ?? null, branch: job.branch ?? null, engine: job.engine },
    );
    this.revision++;
  }
  async dispatch(target, job) {
    this.controller.signal.throwIfAborted();
    this.proof();
    if (!this.destination) await this.sync();
    const scope = this.destination;
    const id = this.outgoing.save(scope, target, job);
    await this.sync().catch(() => {});
    this.controller.signal.throwIfAborted();
    this.proof();
    if (scope !== this.destination)
      throw Error('设备目录身份已变化，请核对原目录的发送记录。');
    const row = this.outgoing.get(scope, id);
    if (row.state === 'failed') throw Error(row.detail);
    return row;
  }
  async receipt(id, localOnly = false) {
    this.controller.signal.throwIfAborted();
    this.proof();
    const scope = this.destination;
    const local = scope && this.outgoing.get(scope, id);
    if (localOnly || (local && local.state !== 'waiting')) return local || null;
    const receipt = await this.read('/v1/jobs/' + encodeURIComponent(id));
    if (local && scope === this.destination) this.outgoing.applyReceipt(scope, id, receipt);
    return receipt;
  }
  sync() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        try {
          await this.publish();
        } catch (e) {
          if (e.status !== 401 || !this.token) throw e;
          this.token = null;
          await this.publish();
        }
      } catch (e) {
        this.error = e.status
          ? e.message
          : '设备目录连接失败，请检查服务地址、网络和登录状态。';
        throw e;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }
  start() {
    this.sync().catch(() => {});
    let last = Date.now(),
      hadLive = false;
    this.timer = setInterval(() => {
      if (Date.now() < this.retryAt) return;
      const live = this.runner?.sessions.size > 0;
      if (this.retryAt || live || hadLive || Date.now() - last >= 5000) {
        last = Date.now();
        this.sync().catch(() => {});
      }
      hadLive = live;
    }, 2000);
    this.timer.unref();
  }
  wake() {
    const now = Date.now();
    if (now - this.lastWake < 1000) return this.inFlight || Promise.resolve();
    this.lastWake = now;
    this.retryAt = this.serverRetryAt > now ? this.serverRetryAt : 0;
    return this.sync();
  }
  state() {
    const records = new Map((this.outbox || []).map((r) => [r.id, r]));
    const age = Date.now() - this.presence?.sampledAt;
    const online = device => {
      if (this.error || !this.presence || age < 0 || age >= this.presence.ttl) return null;
      const sinceSeen = this.presence.serverTime - device.seen;
      return device.online && age + sinceSeen >= this.presence.ttl ? null : device.online;
    };
    if (this.destination)
      for (const row of this.outgoing.list(this.destination))
        records.set(row.id, row);
    return {
      configured: true,
      localId: this.id,
      error: this.error,
      outbox: [...records.values()].sort(
        (a, b) =>
          Number(b.state === 'unconfirmed') -
            Number(a.state === 'unconfirmed') || b.created - a.created,
      ),
      capabilities: this.capabilities || [],
      revision: this.revision,
      devices: this.devices.map((d) => ({
        ...d,
        name: this.capabilities.includes('device-rename') ? d.name :
          this.store.getSetting('machine.alias.' + this.destination + '.' + d.id) || d.name,
        online: online(d),
      })),
    };
  }
  async read(route, method = 'GET', data) {
    this.controller.signal.throwIfAborted();
    this.proof();
    if (!this.token) await this.sync();
    try {
      return await this.request(route, method, data);
    } catch (e) {
      if (e.status !== 401) throw e;
      this.token = null;
      await this.sync();
      return this.request(route, method, data);
    }
  }
  async renameDevice(id, name) {
    if (!this.devices.some(d => d.id === id)) throw Error('找不到这台机器。');
    if (this.capabilities.includes('device-rename')) {
      await this.read('/v1/machines/' + encodeURIComponent(id), 'PATCH', { name });
      const entry = this.devices.find(d => d.id === id);
      if (entry) entry.name = name;
    } else {
      this.store.setSetting('machine.alias.' + this.destination + '.' + id, name);
    }
  }
  catalog(id) {
    return this.read('/v1/machines/' + encodeURIComponent(id));
  }
  async remoteGit(device, query) {
    if (!this.token) await this.sync();
    if (!this.capabilities.includes('remote-git')) throw Error('请更新设备目录以查看远端 Git。');
    return this.read('/v1/machines/' + encodeURIComponent(device) + '/git', 'POST', query);
  }
  async answerGitRead({ ticket, query }) {
    this.activeGitReads++;
    try {
      let reply;
      try {
        const { scope, op } = query;
        if (!['task', 'project'].includes(scope?.type)) throw Error();
        const project = scope.type === 'task' ? this.store.task(scope.id).project : scope.id;
        if (!project || this.store.project(project).removed) throw Error();
        if (op === 'branches' && scope.type === 'project') {
          const { names, current } = this.store.branches(project);
          const result = { names, current, defaultBranch: this.store.project(project).defaultBranch };
          if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
            throw Error('分支列表过大，请在执行机器上查看。');
          reply = { result };
        } else if (op === 'status') {
          const status = await this.store.gitPanel(scope);
          if (Buffer.byteLength(JSON.stringify(status)) > 1024 * 1024)
            throw Error('更改列表过大，请在执行机器上查看。');
          reply = { result: { ...status, editable: false } };
        } else if (op === 'patch') {
          const patch = await this.store.filePatch(scope, query.version, query.file, query.area);
          reply = { result: { text: patch.text, truncated: patch.truncated, hunks: [] } };
        } else throw Error();
      } catch (error) {
        // Git stderr may include absolute paths from the executing machine.
        reply = { error: ['更改列表过大，请在执行机器上查看。', '分支列表过大，请在执行机器上查看。', '文件状态已变化，请刷新后重试。'].includes(error.message)
          ? error.message : '无法读取目标工作树，请在执行机器上检查后刷新。' };
      }
      this.controller.signal.throwIfAborted();
      this.proof();
      await this.request('/v1/git-results/' + encodeURIComponent(ticket), 'POST', reply);
    } finally {
      this.activeGitReads--;
    }
  }
  activityPath(device, task) {
    return (
      '/v1/machines/' +
      encodeURIComponent(device) +
      '/tasks/' +
      encodeURIComponent(task) +
      '/activity'
    );
  }
  async activity(device, task, request) {
    if (!this.token) await this.sync();
    if (this.liveVersion !== 1) return { live: null, unsupported: true };
    return this.read(
      this.activityPath(device, task) +
        (request ? '?request=' + encodeURIComponent(request) : ''),
    );
  }
  decide(device, task, run, id, allow) {
    return this.read(this.activityPath(device, task), 'POST', {
      run,
      id,
      allow,
    });
  }
  async turns(id, task, before = Number.MAX_SAFE_INTEGER) {
    const base =
      '/v1/machines/' +
      encodeURIComponent(id) +
      '/tasks/' +
      encodeURIComponent(task) +
      '/turns?before=' +
      encodeURIComponent(before);
    if (this.capabilities.includes('history-paging')) {
      const page = await this.read(base + '&limit=20');
      if (!page || typeof page !== 'object' || !Array.isArray(page.items))
        throw Error('设备目录返回了无效的历史分页。');
      return page;
    }
    const items = await this.read(base);
    return {
      items,
      hasMore: items.length === 10,
      nextCursor: items.length ? items.at(-1).seq : null,
    };
  }
  stop() {
    clearInterval(this.timer);
    this.controller.abort();
  }
  async disconnect() {
    this.stop();
    const token = this.token;
    this.token = null;
    if (token)
      await this.request(
        '/v1/session',
        'DELETE',
        undefined,
        token,
        AbortSignal.timeout(2500),
      ).catch(() => {});
  }
}
async function newChatTarget({ store, runner }, client) {
  const local = runner.lastLocalStart();
  const remote = store.remoteOutbox.latestStart();
  if (!remote || (local && local.created >= remote.created))
    return local?.project ? { project: local.project } : null;
  if (!client || remote.destination !== client.destination) return null;
  try {
    if (!client.devices.length) await client.sync();
    const device = client.state().devices.find(d => d.id === remote.target);
    if (!device || remote.destination !== client.destination) return null;
    const groups = await client.catalog(device.id);
    if (remote.destination !== client.destination || client.controller.signal.aborted) return null;
    if (remote.project === generalProject) return { device };
    const group = remote.project ? groups.find(g => g.id === remote.project) :
      groups.find(g => g.tasks.some(t => t.id === remote.task));
    return group ? { device, group } : null;
  } catch {
    // A missing device or unavailable directory leaves the ordinary local composer available.
    return null;
  }
}
module.exports = { AccountSpaces, MachineClient, accountKey, deviceSettings, endpoint, newChatTarget };
