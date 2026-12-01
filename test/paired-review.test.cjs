const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { git } = require('../src/git-panel.cjs');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');

test('one project request implements, receives independent findings, fixes and verifies the new commit before manual merge', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-pair-'));
  const repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  git(repo,'init','-b','main');
  git(repo,'config','user.name','test');
  git(repo,'config','user.email','test@example.invalid');
  git(repo,'commit','--allow-empty','-m','base');
  const store = new Workspace(path.join(root,'profile'));
  t.after(() => { store.close(); fs.rmSync(root,{recursive:true,force:true,maxRetries:5}); });
  const fixture = path.join(root,'engine.cjs');
  fs.writeFileSync(fixture, `
    const fs = require('node:fs');
    if (process.argv[2] === 'codex') {
      const input = fs.readFileSync(0,'utf8');
      const fix = input.includes('handle empty values');
      fs.writeFileSync('answer.txt', fix ? 'fixed' : 'first');
      console.log(JSON.stringify({type:'thread.started',thread_id:'7587deb1-915d-408d-a43e-8cd5e68c356a'}));
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Implemented'}}));
    } else {
      require('node:readline').createInterface({input:process.stdin}).once('line', line => {
        const sha = require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
        if (!line.includes(sha) || !line.includes('original requirement')) process.exit(2);
        const ok = fs.readFileSync('answer.txt','utf8') === 'fixed';
        console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'t1',name:'Bash',input:{command:'read answer.txt'}}]}}));
        console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'t1',is_error:!ok}]}}));
        const report = {verdict:ok?'pass':'changes_requested',summary:ok?'verified':'handle empty values',
          tests:[{command:'read answer.txt',status:ok?'passed':'failed',detail:ok?'fixed':'first'}]};
        console.log(JSON.stringify({type:'result',subtype:'success',result:JSON.stringify(report)}));
      });
    }
  `);
  const runner = new Runner(store, (engine) => ({file:process.execPath,prefix:[fixture,engine],engine}));
  const project = store.openProject(repo), id = randomUUID();
  const send = () => runner.submit(id,'original requirement',[],id,null,null,{
    project:project.id, branch:'main', engine:'codex', reviewWithClaude:true,
  });
  send();
  send();
  assert.equal(runner.pair.view(id).phase,'implementing');
  const deadline = Date.now()+150000;
  let view;
  do {
    await delay(100);
    view = runner.pair.view(id);
    assert.ok(!view.issue,view.issue);
  } while (view.phase !== 'approved' && Date.now()<deadline);
  assert.equal(view.phase,'approved');
  assert.equal(view.reviews.length,2);
  assert.deepEqual(view.reviews.map(r=>r.report.verdict),['changes_requested','pass']);
  assert.notEqual(view.reviews[0].tip,view.reviews[1].tip);
  for (const round of view.reviews) {
    const child = store.task(round.id);
    assert.equal(child.engine,'claude');
    assert.notEqual(child.folder,store.task(id).folder);
    assert.equal(git(child.folder,'rev-parse','HEAD'),round.tip);
    assert.throws(()=>store.merge(child.id));
  }
  assert.equal(runner.history(id).length,2);
  assert.equal(fs.existsSync(path.join(repo,'answer.txt')),false);
  store.merge(id);
  assert.equal(fs.readFileSync(path.join(repo,'answer.txt'),'utf8'),'fixed');
});
