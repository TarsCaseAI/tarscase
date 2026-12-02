const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const native = require('../src/native-agents.cjs');
const { Workspace } = require('../src/workspace.cjs');
const { ProviderLogin, authorization } = require('../src/provider-login.cjs');

test('provider login exposes only authorization URLs for the chosen provider', () => {
  const link = 'https://claude.ai/oauth/authorize?state=test';
  assert.deepEqual(authorization('kimi', link), {});
  assert.deepEqual(authorization('claude', 'https://claude.ai.example/oauth/authorize'), {});
  assert.equal(authorization('claude', link).url, link);
  assert.deepEqual(authorization('kimi', 'https://www.kimi.com/code/authorize_device?user_code=TEST-1234'), {
    url: 'https://www.kimi.com/code/authorize_device?user_code=TEST-1234', code: 'TEST-1234',
  });
});

test('Kimi login keeps the previous credentials on cancellation and binds a completed login to its workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-provider-login-'));
  const store = new Workspace(root), login = new ProviderLogin();
  t.after(async () => {
    login.cancelAll(); store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 });
  });
  store.setSetting('engine.kimi', JSON.stringify({ account: 'moonshot', key: 'old-sealed-key' }));
  let finish = false;
  t.mock.method(native, 'installed', () => true);
  t.mock.method(native, 'kimiLogin', () => ({
    file: process.execPath, env: { ...process.env, KIMI_CODE_HOME: root },
    args: ['-e', "console.error('https://www.kimi.com/code/authorize_device?user_code=TEST-1234');" +
      'setTimeout(() => process.exit(0), ' + (finish ? 150 : 30000) + ')'],
  }));
  const waitFor = async predicate => {
    for (let n = 0; n < 150; n++) {
      if (predicate(login.status(store, 'kimi'))) return;
      await delay(25);
    }
    assert.fail('Login fixture timed out');
  };
  login.start(store, 'kimi');
  await waitFor(v => v.code === 'TEST-1234');
  assert.deepEqual(login.status({}, 'kimi'), {});
  login.cancel(store);
  assert.equal(JSON.parse(store.getSetting('engine.kimi')).key, 'old-sealed-key');
  finish = true;
  login.start(store, 'kimi');
  await waitFor(v => v.state === 'connected');
  assert.equal(JSON.parse(store.getSetting('engine.kimi')).auth, 'login');
});
