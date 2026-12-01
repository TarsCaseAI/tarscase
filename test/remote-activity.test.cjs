const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { MachineClient } = require('../src/machines.cjs');
const { createDirectory } = require('../server/directory.cjs');

test('same-account machines observe a live tool and deliver one decision to its original request', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-live-'));
  let clock = Date.now();
  const open = () =>
    createDirectory({
      file: path.join(root, 'directory.sqlite'),
      now: () => clock,
      verify: async (_, user) => ({
        owner: 'github:' + user,
        expires: Infinity,
      }),
    });
  let service = open();
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  const cli = path.join(root, 'engine.cjs');
  fs.writeFileSync(
    cli,
    `
    const fs=require('node:fs'), path=require('node:path');
    const send=m=>console.log(JSON.stringify(m));
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);
      if(m.type==='user'){
        const input={file_path:'demo.txt',content:'test content'};
        send({type:'assistant',message:{content:[{type:'text',text:'Preparing edit'}]}});
        send({type:'assistant',message:{content:[{type:'tool_use',id:'edit',name:'Write',input}]}});
        send({type:'control_request',request_id:'q',request:{subtype:'can_use_tool',tool_use_id:'edit',tool_name:'Write',input}});
      }else{
        const decision=m.response.response.behavior;
        if(decision==='allow') fs.appendFileSync('demo.txt','once');
        send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'edit',is_error:decision!=='allow'}]}});
        send({type:'assistant',message:{content:[{type:'text',text:decision}]}});
        send({type:'result',result:decision});
      }
    });
  `,
  );
  const clients = [];
  function device(name, user, engineList = []) {
    const store = new Workspace(path.join(root, name));
    const runner = new Runner(store, () => ({
      file: process.execPath,
      prefix: [cli],
    }));
    const client = new MachineClient({
      url: 'http://127.0.0.1:' + service.address().port,
      key: randomBytes(32).toString('hex'),
      name,
      store,
      runner,
      engines: () => engineList,
      proof: () => ({
        provider: 'github',
        owner: 'github:' + user,
        credential: user,
      }),
    });
    clients.push(client);
    return client;
  }
  t.after(async () => {
    for (const m of clients) {
      m.stop();
      for (const row of m.store.db
        .prepare("SELECT task FROM runs WHERE state='running'")
        .all())
        await m.runner.stop(row.task);
      while (m.runner.sessions.size) await delay(10);
      m.store.close();
    }
    await service.closeDirectory();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = device('laptop', 'alice'),
    b = device('desktop', 'alice', ['claude']),
    other = device('other', 'bob');
  for (const m of clients) await m.sync();
  const task = b.store.createChat('example', 'claude');
  const run = b.runner.submit(task.id, 'write', [], randomUUID(), 'ask');
  for (let i = 0; i < 200 && !b.runner.output(task.id).approval; i++)
    await delay(15);
  const approval = b.runner.output(task.id).approval;
  assert.ok(approval);
  await b.sync();
  assert.equal((await a.activity(b.id, task.id)).live, null);
  b.store.setSetting('machine.live', 'yes');
  await b.sync();
  const snapshot = await a.activity(b.id, task.id);
  assert.equal(snapshot.live.run, run);
  assert.equal(snapshot.live.reply, 'Preparing edit');
  const ticket = snapshot.live.approval.id;
  assert.ok(ticket);
  assert.match(snapshot.live.approval.detail, /test content/);
  assert.equal(snapshot.live.tools.at(-1).title, 'demo.txt');
  await assert.rejects(other.activity(b.id, task.id));
  await assert.rejects(other.decide(b.id, task.id, run, ticket, true));
  await assert.rejects(a.decide(b.id, task.id, randomUUID(), ticket, true));
  clock += 30000;
  await assert.rejects(a.decide(b.id, task.id, run, ticket, true));
  await b.sync();
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await a.decide(b.id, task.id, run, ticket, true)).state,
      'waiting',
    );
  await assert.rejects(a.decide(b.id, task.id, run, ticket, false));
  assert.equal(fs.existsSync(path.join(task.folder, 'demo.txt')), false);
  const request = b.request.bind(b);
  b.request = async (route, method, data, ...rest) => {
    const response = await request(route, method, data, ...rest);
    if (data?.resolved?.length) throw Error('lost acknowledgement response');
    return response;
  };
  await assert.rejects(b.sync(), /lost acknowledgement/);
  b.request = request;
  const port = service.address().port;
  await service.closeDirectory();
  service = open();
  await new Promise((r) => service.listen(port, '127.0.0.1', r));
  a.token = b.token = null;
  for (let i = 0; i < 200 && b.runner.sessions.size; i++) await delay(15);
  await b.sync();
  assert.equal(
    fs.readFileSync(path.join(task.folder, 'demo.txt'), 'utf8'),
    'once',
  );
  assert.equal(
    (await a.activity(b.id, task.id, ticket)).receipt.state,
    'applied',
  );
  assert.equal(
    (await a.turns(b.id, task.id)).items[0].reply,
    'Preparing edit\n\nallow',
  );
  const second = b.runner.submit(task.id, 'again', [], randomUUID(), 'ask');
  for (let i = 0; i < 200 && !b.runner.output(task.id).approval; i++)
    await delay(15);
  await b.sync();
  const pending = (await a.activity(b.id, task.id)).live.approval.id;
  await a.decide(b.id, task.id, second, pending, true);
  b.store.setSetting('machine.live', 'no');
  await b.sync();
  assert.equal(
    (await a.activity(b.id, task.id, pending)).receipt.state,
    'expired',
  );
  b.store.setSetting('machine.live', 'yes');
  await b.sync();
  const next = (await a.activity(b.id, task.id)).live.approval.id;
  assert.notEqual(next, pending);
  await a.decide(b.id, task.id, second, next, false);
  await b.sync();
  for (let i = 0; i < 200 && b.runner.sessions.size; i++) await delay(15);
  assert.equal(b.runner.output(task.id).run.reply, 'Preparing edit\n\ndeny');
  assert.equal(
    fs.readFileSync(path.join(task.folder, 'demo.txt'), 'utf8'),
    'once',
  );
  const third = b.runner.submit(
    task.id,
    'local choice',
    [],
    randomUUID(),
    'ask',
  );
  for (let i = 0; i < 200 && !b.runner.output(task.id).approval; i++)
    await delay(15);
  await b.sync();
  const contested = (await a.activity(b.id, task.id)).live.approval.id;
  await a.decide(b.id, task.id, third, contested, true);
  b.runner.answerApproval(
    task.id,
    third,
    b.runner.output(task.id).approval.id,
    false,
  );
  await b.sync();
  assert.equal(
    (await a.activity(b.id, task.id, contested)).receipt.state,
    'expired',
  );
  for (let i = 0; i < 200 && b.runner.sessions.size; i++) await delay(15);
  assert.equal(b.runner.output(task.id).run.reply, 'Preparing edit\n\ndeny');
  assert.equal(
    fs.readFileSync(path.join(task.folder, 'demo.txt'), 'utf8'),
    'once',
  );
  await b.disconnect();
  assert.equal((await a.activity(b.id, task.id, ticket)).live, null);
});
