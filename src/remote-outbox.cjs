const { createHash } = require('node:crypto');
const { kinds } = require('./engines.cjs');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const generalProject = '00000000-0000-4000-8000-000000000000';
const latestStartRow = `(SELECT rowid FROM outgoing_jobs WHERE state='accepted' AND id=task
  ORDER BY created DESC,rowid DESC LIMIT 1)`;

function validRemoteJob(job) {
  if (!uuid.test(job?.id) || !kinds.includes(job.engine)) return false;
  if (job.project != null && !uuid.test(job.project)) return false;
  if (job.task != null && !uuid.test(job.task)) return false;
  if (typeof job.prompt !== 'string' || !job.prompt.trim() || job.prompt.length > 64000) return false;
  if (job.branch == null) return true;
  return !!job.project && !job.task && typeof job.branch === 'string' && !!job.branch.trim() && job.branch.length <= 32767;
}

class RemoteOutbox {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS outgoing_jobs(
      destination TEXT NOT NULL,id TEXT NOT NULL,target TEXT NOT NULL,task TEXT NOT NULL,
      digest TEXT NOT NULL,payload TEXT,state TEXT NOT NULL,detail TEXT NOT NULL DEFAULT '',
      created INTEGER NOT NULL, project TEXT, PRIMARY KEY(destination,id))`);
    if (!db.prepare('PRAGMA table_info(outgoing_jobs)').all().some(column => column.name === 'project')) {
      db.exec(`SAVEPOINT outbox_project;
        ALTER TABLE outgoing_jobs ADD COLUMN project TEXT;
        UPDATE outgoing_jobs SET project=coalesce(json_extract(payload,'$.project'),'${generalProject}')
        WHERE payload IS NOT NULL;
        RELEASE outbox_project`);
    }
  }
  save(destination, target, job) {
    if (!/^[a-f0-9]{64}$/.test(target) || !validRemoteJob(job))
      throw Error('无效的远程任务。');
    const payload = JSON.stringify({
      target,
      project: job.project ?? null,
      task: job.task ?? null,
      engine: job.engine,
      prompt: job.prompt.trim(),
      ...(job.branch != null && { branch: job.branch }),
    });
    const digest = createHash('sha256').update(payload).digest('hex');
    const existing = this.db
      .prepare(
        'SELECT id,digest FROM outgoing_jobs WHERE destination=? AND id=?',
      )
      .get(destination, job.id);
    if (existing && existing.digest !== digest)
      throw Error('请求编号已用于其他消息。');
    if (existing) return existing.id;
    this.db
      .prepare(
        "INSERT INTO outgoing_jobs(destination,id,target,task,digest,payload,state,created,project) VALUES(?,?,?,?,?,?,'unconfirmed',?,?)",
      )
      .run(
        destination,
        job.id,
        target,
        job.task ?? job.id,
        digest,
        payload,
        Date.now(),
        job.project ?? generalProject,
      );
    return job.id;
  }
  get(destination, id) {
    return this.db
      .prepare(
        'SELECT id,target,task,state,detail,created FROM outgoing_jobs WHERE destination=? AND id=?',
      )
      .get(destination, id);
  }
  list(destination) {
    return this.db
      .prepare(
        `SELECT id,target,task,state,detail,created,
      substr(json_extract(payload,'$.prompt'),1,80) AS preview,
      project FROM outgoing_jobs
      WHERE destination=? ORDER BY state='unconfirmed' DESC, created DESC,rowid DESC LIMIT 50`,
      )
      .all(destination);
  }
  latestStart() {
    return this.db.prepare(`SELECT destination,target,project,task,created FROM outgoing_jobs
      WHERE rowid=${latestStartRow}`).get();
  }
  applyReceipt(destination, id, result) {
    if (!['waiting', 'accepted', 'failed'].includes(result.state))
      throw Error('设备目录返回了无效的任务状态。');
    this.db.prepare(`UPDATE outgoing_jobs SET state=?,detail=?,payload=NULL
      WHERE destination=? AND id=? AND state IN ('unconfirmed','waiting') AND state!=?`)
      .run(result.state, result.detail || '', destination, id, result.state);
  }
  async reconcile(destination, recent, request) {
    const known = new Map(recent.map((r) => [r.id, r]));
    const outstanding = this.db
      .prepare(
        "SELECT id,state,payload FROM outgoing_jobs WHERE destination=? AND state IN ('unconfirmed','waiting') ORDER BY created,rowid",
      )
      .all(destination);
    for (const row of outstanding) {
      let result = known.get(row.id);
      if (!result) {
        try {
          result = await request('/v1/jobs/' + row.id);
        } catch (error) {
          if (error.status !== 404) throw error;
          if (row.state === 'waiting')
            result = {
              state: 'failed',
              detail: '目录已无法提供这条请求的回执，请在执行机器上核对。',
            };
        }
      }
      if (!result) {
        try {
          result = await request('/v1/jobs', 'POST', {
            ...JSON.parse(row.payload),
            id: row.id,
          });
        } catch (error) {
          if (![400, 403, 404, 409, 413, 422].includes(error.status))
            throw error;
          result = { state: 'failed', detail: error.message };
        }
      }
      this.applyReceipt(destination, row.id, result);
    }
    this.db
      .prepare(
        `DELETE FROM outgoing_jobs WHERE rowid IN (
      SELECT rowid FROM outgoing_jobs WHERE destination=? AND state IN ('accepted','failed')
      ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 50) AND rowid IS NOT ${latestStartRow}`,
      )
      .run(destination);
  }
}
module.exports = { RemoteOutbox, validRemoteJob, generalProject };
