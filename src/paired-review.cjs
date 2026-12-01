const { randomUUID } = require('node:crypto');
const { execute } = require('./git-worker.cjs');

function readReport(text, commands) {
  const json = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? text;
  let value;
  try { value = JSON.parse(json); } catch {}
  if (!value || !['pass','changes_requested','inconclusive'].includes(value.verdict) ||
    typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 16000 ||
    !Array.isArray(value.tests) || value.tests.length > 100)
    throw Error('Claude 未返回完整的复核结论。可查看复核对话后重新复核。');
  const tests = value.tests.map((test) => {
    if (!test || typeof test.command !== 'string' || !test.command.trim() || test.command.length > 2000 ||
      !['passed','failed','not_run'].includes(test.status) || typeof test.detail !== 'string' || test.detail.length > 2000)
      throw Error('Claude 返回的测试记录格式无效。');
    const observed = commands.filter(c => c.title === test.command).at(-1);
    return {command:test.command,status:test.status,detail:test.detail,
      confirmed: !!observed && observed.status === ({passed:'completed',failed:'failed'})[test.status]};
  });
  let verdict = value.verdict;
  if (verdict === 'pass' && (!tests.length || tests.some(t => t.status !== 'passed' || !t.confirmed)))
    verdict = 'inconclusive';
  return {verdict,summary:value.summary.trim(),tests};
}

class PairedReview {
  constructor(runner) {
    this.runner = runner;
    this.store = runner.workspace;
    this.db = runner.db;
    this.busy = new Set();
    this.again = new Set();
  }
  job(id) {
    return this.db.prepare('SELECT * FROM paired_tasks WHERE task=?').get(id);
  }
  owner(id) {
    return this.db.prepare('SELECT task FROM paired_reviews WHERE id=?').get(id)?.task;
  }
  enroll(id, prompt, permission, options) {
    this.db.prepare("INSERT INTO paired_tasks(task,requirement,phase,implementation,message,permission,options) VALUES(?,?,'implementing',?,?,?,?)")
      .run(id,prompt,id,prompt,permission,JSON.stringify(options));
  }
  checkInput(task,run) {
    const owner = this.owner(task);
    const job = this.job(owner || task);
    if (owner && (job.phase !== 'reviewing' || job.review !== task || task !== run))
      throw Error('复核工作树专用于对应版本的独立复核。');
    if (!owner && job && !['approved','stopped'].includes(job.phase) &&
      (job.phase !== 'implementing' || job.implementation !== run))
      throw Error('协作正在进行，请先结束协作再发送其他消息。');
  }
  context(task,run) {
    const owner = this.owner(task);
    if (!owner) {
      const job = this.job(task);
      return job?.phase === 'implementing' && job.implementation === run
        ? '你在独立任务工作树负责实现。完成后工作台将提交所有 Git 可见改动，并交给 Claude 独立复核。保留目标分支，由用户最终合并。' : null;
    }
    const row = this.db.prepare('SELECT * FROM paired_reviews WHERE id=?').get(task);
    return [
      '请独立复核这个实现。工作树已固定到提交 '+row.tip+'，比较起点为 '+row.base+'。请核对 git diff '+row.base+' '+row.tip+'，并在此工作树运行与需求有关的测试，保留被复核的源码。',
      '最终回复单独输出 JSON，verdict 用 pass、changes_requested 或 inconclusive。summary 说明发现、文件和修复建议。tests 列出实际命令，command 原样复制工具命令，status 用 passed、failed 或 not_run，detail 说明结果。没有可验证的测试时使用 inconclusive。',
      '{"verdict":"…","summary":"…","tests":[{"command":"…","status":"…","detail":"…"}]}',
      '原始需求：\n'+this.job(owner).requirement,
    ].join('\n\n');
  }
  view(id) {
    const owner = this.owner(id) || id;
    const job = this.job(owner);
    if (!job) return null;
    const reviews = this.db.prepare('SELECT id,base,tip,report FROM paired_reviews WHERE task=? ORDER BY rowid')
      .all(owner).map(r=>({...r,report:r.report && JSON.parse(r.report)}));
    const approval = !!this.runner.sessions.get(job.review)?.approval;
    const taskRow = this.db.prepare('SELECT state,reviewed FROM tasks WHERE id=?').get(owner);
    return {owner,phase:job.phase,issue:job.issue,review:job.review,reviews,approval,
      taskState:taskRow?.state ?? null,savedTip:taskRow?.reviewed ?? null,
      version:[job.phase,job.implementation,job.review,job.issue,approval,reviews.length,taskRow?.state,taskRow?.reviewed]};
  }
  recover() {
    for (const row of this.db.prepare("SELECT * FROM paired_tasks WHERE phase IN ('implementing','preparing','reviewing') AND issue IS NULL").all()) {
      const run = row.phase === 'implementing' ? row.implementation : row.review;
      if (this.db.prepare('SELECT 1 FROM pending_inputs WHERE id=?').get(run))
        this.fail(row.task,'上次的消息仍在队列，请确认后继续。');
      else this.kick(row.task);
    }
  }
  fail(id,message) {
    this.db.prepare("UPDATE paired_tasks SET issue=? WHERE task=? AND phase NOT IN ('approved','stopped')").run(message,id);
  }
  kick(id) {
    const parent = this.owner(id) || id;
    const job = this.job(parent);
    if (!job || job.issue || ['approved','stopped'].includes(job.phase) || !this.runner.canDispatch()) return;
    if (this.busy.has(parent)) { this.again.add(parent); return; }
    this.busy.add(parent);
    Promise.resolve().then(async () => {
      let step;
      do {
        this.again.delete(parent);
        const current = this.job(parent);
        if (!this.runner.canDispatch() || current.issue) break;
        step = await this.advance(current);
      } while (step || this.again.has(parent));
    }).catch(e=>this.fail(parent,e.message)).finally(()=>{
      this.busy.delete(parent);
      if (this.again.delete(parent)) this.kick(parent);
      this.runner.onSettled();
    });
  }
  async git(job,method) {
    return execute(this.store,job.task,method,[job.task,job.review],()=>{
      if (!this.runner.canDispatch() || this.job(job.task).phase !== job.phase)
        throw Error('协作状态已变化，请核对后继续。');
      this.runner.ensureSettled(job.task);
    });
  }
  prepare(id) {
    this.db.prepare("UPDATE paired_tasks SET phase='preparing',review=?,issue=NULL WHERE task=?").run(randomUUID(),id);
  }
  fix(job,review) {
    const message = '请按 Claude 对提交 '+review.tip+' 的复核结果修正原实现，再交给 Claude 验证。\n\n'+review.report.summary+
      '\n\n'+review.report.tests.map(t=>t.status+' · '+t.command+' · '+t.detail).join('\n').slice(0,20000);
    this.db.prepare("UPDATE paired_tasks SET phase='implementing',implementation=?,message=?,issue=NULL WHERE task=?")
      .run(randomUUID(),message,job.task);
  }
  run(job,reviewer) {
    const run = reviewer ? job.review : job.implementation, task = reviewer ? run : job.task;
    const receipt = this.db.prepare('SELECT id,state,detail,reply FROM runs WHERE id=? AND task=?').get(run,task);
    if (receipt) {
      if (receipt.state === 'running') return null;
      if (receipt.state !== 'done') throw Error((reviewer?'Claude 复核':'Codex 实现')+'未完成：'+(receipt.detail || receipt.state));
      return receipt;
    }
    if (this.db.prepare('SELECT 1 FROM withdrawn_inputs WHERE id=?').get(run)) throw Error('协作消息已撤回。');
    if (!this.runner.pending(task).some(p => p.id === run)) {
      const images = (reviewer || run !== job.task) ? this.runner.storedImages(job.task).map(i=>i.bytes) : [];
      this.runner.submit(task,reviewer?'请复核固定提交并报告实际测试结果。':job.message,images,run,
        reviewer?'ask':job.permission,reviewer?null:JSON.parse(job.options));
    }
    const issue = this.runner.queueErrors.get(task);
    if (issue) throw Error(issue);
    return null;
  }
  async advance(job) {
    if (job.phase === 'implementing') {
      if (!this.run(job,false)) return false;
      this.prepare(job.task);
      return true;
    }
    if (job.phase === 'preparing') {
      await this.git(job,'preparePairedReview');
      this.db.prepare("UPDATE paired_tasks SET phase='reviewing' WHERE task=? AND phase='preparing' AND review=?")
        .run(job.task,job.review);
      return true;
    }
    if (job.phase !== 'reviewing') return false;
    const receipt = this.run(job,true);
    if (!receipt) return false;
    await this.git(job,'checkPairedReview');
    if (this.job(job.task).phase !== 'reviewing') return false;
    const last = this.db.prepare('SELECT text FROM run_messages WHERE run=? ORDER BY position DESC LIMIT 1').get(receipt.id);
    const commands = this.db.prepare("SELECT title,status FROM run_tools WHERE run=? AND kind='execute' ORDER BY rowid").all(receipt.id);
    const report = readReport(last?.text || receipt.reply || '',commands);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE paired_reviews SET report=? WHERE id=?').run(JSON.stringify(report),job.review);
      if (report.verdict === 'pass') this.db.prepare("UPDATE paired_tasks SET phase='approved',issue=NULL WHERE task=?").run(job.task);
      else if (report.verdict === 'changes_requested' && job.implementation === job.task)
        this.fix(job,this.view(job.task).reviews.at(-1));
      else this.fail(job.task,report.verdict === 'changes_requested'?'再次复核仍有问题，请确认是否继续修正。':'复核依据不足，请检查报告后重新复核。');
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return true;
  }
  retry(id) {
    const job = this.job(id);
    if (!job || (!job.issue && job.phase !== 'approved') || this.busy.has(id)) throw Error('当前阶段无法重试。');
    this.store.editable(id);
    const run = job.phase === 'implementing' ? job.implementation : job.review;
    const target = job.phase === 'implementing' ? id : job.review;
    if (run && this.runner.pending(target).some(p => p.id === run)) {
      this.db.prepare('UPDATE paired_tasks SET issue=NULL WHERE task=?').run(id);
      try { this.runner.resumeQueue(target); } catch (e) { this.fail(id,e.message); throw e; }
    } else if (job.phase === 'implementing') {
      this.db.prepare('UPDATE paired_tasks SET implementation=?,issue=NULL WHERE task=?').run(randomUUID(),id);
    } else {
      const last = this.view(id).reviews.at(-1);
      if (job.phase === 'reviewing' && last?.report?.verdict === 'changes_requested') this.fix(job,last);
      else this.prepare(id);
    }
    this.kick(id);
  }
  async stop(id) {
    const job = this.job(id);
    if (!job) throw Error('协作任务不存在。');
    this.db.prepare("UPDATE paired_tasks SET phase='stopped',issue=NULL WHERE task=?").run(id);
    const target = job.phase === 'reviewing' ? job.review : id;
    const run = job.phase === 'reviewing' ? job.review : job.implementation;
    if (this.runner.pending(target).some(p=>p.id===run)) this.runner.withdraw(target,run);
    if (this.runner.sessions.has(run)) await this.runner.stop(target);
  }
}
module.exports = { PairedReview, readReport };
