const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelCatalog } = require('../src/acp-client.cjs');
const { invocation, readModelOptions, profile } = require('../src/engines.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test(
  'a fresh Windows profile finds the desktop Codex CLI when PATH has no CLI',
  { skip: process.platform !== 'win32' },
  (t) => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'tarscase-desktop-cli-'),
    );
    const previousPath = process.env.PATH,
      previousAppData = process.env.LOCALAPPDATA;
    t.after(() => {
      process.env.PATH = previousPath;
      if (previousAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousAppData;
      fs.rmSync(root, { recursive: true, force: true });
    });
    process.env.PATH = root;
    process.env.LOCALAPPDATA = root;
    const bin = path.join(root, 'OpenAI', 'Codex', 'bin', 'desktop-build');
    fs.mkdirSync(bin, { recursive: true });
    const file = path.join(bin, 'codex.exe');
    fs.writeFileSync(file, '');
    const store = { getSetting: () => null };
    assert.equal(profile(store, 'codex').program, file);
    fs.writeFileSync(path.join(root, 'codex.exe'), '');
    assert.equal(profile(store, 'codex').program, path.join(root, 'codex.exe'));
  },
);

test('model discovery reads every visible page and the CLI defaults without starting a turn', async () => {
  const script = `
    const send = (id, result) => console.log(JSON.stringify({id, result}));
    require('node:readline').createInterface({input:process.stdin}).on('line', (line) => {
      const {id, method, params} = JSON.parse(line);
      if (method === 'initialize') return send(id, {});
      if (method === 'initialized') return;
      if (method === 'config/read') return send(id, {config:{model:'second', model_reasoning_effort:'xhigh', service_tier:'priority'}});
      if (method !== 'model/list') throw Error(method);
      const model = params.cursor ? 'second' : 'first';
      send(id, {data:[{hidden:true}, {model, displayName:model.toUpperCase(), description:'description',
        supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'xhigh'}],
        defaultReasoningEffort:'low', serviceTiers:params.cursor ? [{id:'priority',name:'Fast'}] : []}],
        nextCursor:params.cursor ? null : 'next'});
    });
  `;
  const result = await modelCatalog(
    { engine: 'codex', file: process.execPath, prefix: ['-e', script, '--'] },
    process.cwd(),
  );
  assert.deepEqual(
    result.models.map((m) => m.id),
    ['first', 'second'],
  );
  assert.deepEqual(
    result.models.map((m) => m.fastTier),
    [null, 'priority'],
  );
  assert.deepEqual(result.models[1].efforts, ['low', 'xhigh']);
  assert.equal(result.model, 'second');
  assert.equal(result.effort, 'xhigh');
  assert.equal(result.tier, 'priority');
});

test('a Claude selection reaches its CLI model, effort and speed flags', () => {
  const options = readModelOptions({
    model: 'test-model',
    effort: 'high',
    tier: 'priority',
  });
  const { args } = invocation(
    { model: 'old' },
    { engine: 'claude', project: null },
    null,
    [],
    'hello',
    'ask',
    options,
  );
  assert.equal(args[args.indexOf('--model') + 1], 'test-model');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), {
    fastMode: true,
  });
  assert.throws(() => readModelOptions({ model: '--other' }));
});
