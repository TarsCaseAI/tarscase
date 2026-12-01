const { test } = require('node:test');
const assert = require('node:assert/strict');
const { codexUsage } = require('../src/model-catalog.cjs');
const { createForecastReader } = require('../src/reset-forecast.cjs');

test('quota reads the bound Codex account without starting a turn or exposing its identity', async () => {
  const script = `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method, id} = JSON.parse(line);
      if (method === 'initialized') return;
      let result;
      if (method === 'initialize') result = {};
      else if (method === 'account/read') result = { account: {type: process.env.QA_ACCOUNT, email: 'private'} };
      else if (method === 'account/rateLimits/read' && process.env.QA_ACCOUNT === 'chatgpt') {
        result = { rateLimits: {limitName:'duplicate'}, rateLimitsByLimitId: { astra: {
          limitName:'Astra', secondary: {usedPercent:94, windowDurationMins:10080, resetsAt:1820000000}
        } } };
      } else throw Error(method);
      console.log(JSON.stringify({id,result}));
    });`;
  const command = type => ({ file: process.execPath, prefix: ['-e', script, '--'],
    env: { ...process.env, QA_ACCOUNT: type } });
  assert.deepEqual(await codexUsage(command('chatgpt'), process.cwd()), {
    account: 'chatgpt', limits: [{ name: 'Astra', windows: [
      { used: 94, minutes: 10080, resetsAt: 1820000000000 },
    ] }],
  });
  assert.deepEqual(await codexUsage(command('apiKey'), process.cwd()), {account:'apiKey', limits:[]});
});

test('public forecast reads are anonymous, shared, and can recover from a failed refresh', async () => {
  let calls = 0;
  const data = {
    scheduled_reset: { status:'scheduled', scheduled_for:'2026-12-02T00:00:00Z',
      announced_at:'2026-12-01T06:00:00Z', text:'Public announcement', source:{ author:'example', url:'https://x.com/example/status/123' } },
    active_watch: { observed_at:'2026-11-30T01:00:00Z', expires_at:'2026-12-01T01:00:00Z',
      level:'strong', forecast_window:'next 6 hours', reset_chance_percent:65, text:'Watch', source:{author:'bad', url:'javascript:alert(1)'} },
  };
  const read = createForecastReader(async (url, options) => {
    assert.equal(url, 'https://codex-resets.com/api/v1/status');
    assert.equal(options.credentials, 'omit');
    assert.ok(!options.headers.Authorization);
    calls++;
    if (calls === 2) return new Response(null, { status:503 });
    if (calls === 3) {
      assert.equal(options.headers['If-None-Match'], '"one"');
      return new Response(null, {status:304});
    }
    return Response.json({ data }, { headers: {ETag:'"one"'} });
  });
  const [result, other] = await Promise.all([read(), read()]);
  assert.deepEqual(other, result);
  assert.equal(result.scheduled.time, Date.parse(data.scheduled_reset.scheduled_for));
  assert.equal(result.scheduled.source.author, 'example');
  assert.equal(result.watch.chance, 65);
  assert.equal(result.watch.source, null);
  await read();
  assert.equal(calls, 1);
  await assert.rejects(read(true));
  assert.deepEqual(await read(true), result);
});
