const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Accounts } = require('../src/accounts.cjs');

function setup(t, options) {
  const values = new Map();
  const store = {
    getSetting: (key) => values.get(key),
    setSetting: (key, value) => values.set(key, value),
  };
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (bytes) => Buffer.from(bytes).reverse().toString(),
  };
  const create = () => new Accounts({ store, safeStorage, ...options });
  const accounts = create();
  t.after(() => accounts.cancel());
  return { accounts, create, values };
}

test('GitHub device sign-in observes backoff, verifies identity and keeps tokens out of the UI', async (t) => {
  const waits = [],
    opened = [];
  const polls = [
    { error: 'authorization_pending' },
    { error: 'slow_down' },
    { access_token: 'test-private-token' },
  ];
  const { accounts, create, values } = setup(t, {
    open: async (url) => opened.push(url),
    sleep: async (ms) => waits.push(ms),
    request: async (url, options) => {
      if (url.endsWith('/device/code')) {
        assert.equal(options.body.get('client_id'), 'fixture-id');
        assert.ok(!options.body.has('scope'));
        return Response.json({
          device_code: 'private-code',
          user_code: 'ABCD-0001',
          expires_in: 900,
          interval: 5,
        });
      }
      if (url.endsWith('/access_token')) {
        assert.equal(accounts.status().pending.code, 'ABCD-0001');
        return Response.json(polls.shift());
      }
      assert.equal(url, 'https://api.github.com/user');
      assert.equal(options.headers.Authorization, 'Bearer test-private-token');
      return Response.json({ id: 123, login: 'fixture-user' });
    },
  });
  await assert.rejects(accounts.login('github'), /配置/);
  values.set('oauth.github', 'fixture-id');
  await accounts.login('github');
  assert.deepEqual(waits, [5000, 5000, 10000]);
  assert.deepEqual(opened, ['https://github.com/login/device']);
  assert.deepEqual(create().status().account, {
    provider: 'github',
    id: '123',
    name: 'fixture-user',
  });
  assert.ok(!JSON.stringify(accounts.status()).includes('test-private-token'));
  assert.ok(![...values.values()].join('').includes('test-private-token'));
  accounts.logout();
  assert.equal(create().status().account, null);
});

test('Google desktop login binds the callback to this attempt and exchanges the PKCE verifier', async (t) => {
  let authorize;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-google-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const googleClientFile = path.join(dir, 'desktop.json');
  fs.writeFileSync(
    googleClientFile,
    JSON.stringify({
      installed: {
        client_id: 'fixture.apps.googleusercontent.com',
        client_secret: 'desktop-value',
      },
    }),
  );
  const { accounts } = setup(t, {
    googleClientFile,
    open: async (address) => {
      authorize = new URL(address);
      assert.equal(authorize.origin, 'https://accounts.google.com');
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('state', 'different');
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set('state', authorize.searchParams.get('state'));
      assert.equal((await fetch(callback)).status, 200);
    },
    request: async (url, options) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        const form = options.body;
        assert.equal(form.get('code'), 'fixture-code');
        assert.equal(
          form.get('redirect_uri'),
          authorize.searchParams.get('redirect_uri'),
        );
        assert.equal(
          createHash('sha256')
            .update(form.get('code_verifier'))
            .digest('base64url'),
          authorize.searchParams.get('code_challenge'),
        );
        assert.equal(
          authorize.searchParams.get('code_challenge_method'),
          'S256',
        );
        assert.equal(form.get('client_secret'), 'desktop-value');
        return Response.json({
          access_token: 'google-token',
          id_token: 'fixture-id-token',
          expires_in: 3600,
        });
      }
      assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
      assert.equal(options.headers.Authorization, 'Bearer google-token');
      return Response.json({ sub: '123', name: '测试用户' });
    },
  });
  assert.equal(accounts.status().google, true);
  await accounts.login('google');
  assert.deepEqual(accounts.syncProof(), {
    provider: 'google',
    owner: 'google:123',
    credential: 'fixture-id-token',
  });
  assert.ok(!JSON.stringify(accounts.status()).includes('fixture-id-token'));
  assert.deepEqual(accounts.status().account, {
    provider: 'google',
    id: '123',
    name: '测试用户',
  });
});

test('an invalid bundled Google client is rejected before opening a browser', async (t) => {
  const { accounts } = setup(t, {
    defaults: { installed: { client_id: 'bad' } },
    open: () => assert.fail('unexpected browser launch'),
  });
  await assert.rejects(accounts.login('google'), /桌面应用的登录配置无效/);
});

test('cancelling a pending attempt leaves the account signed out and allows another login', async (t) => {
  let opened;
  const browser = new Promise((resolve) => {
    opened = resolve;
  });
  const { accounts } = setup(t, {
    defaults: { installed: { client_id: 'test.apps.googleusercontent.com' } },
    open: async (url) => opened(url),
    request: () => {
      throw new Error('unexpected exchange');
    },
  });
  const login = accounts.login('google');
  const callback = new URL(await browser).searchParams.get('redirect_uri');
  await assert.rejects(accounts.login('google'), /正在登录/);
  accounts.cancel();
  await assert.rejects(login, /取消/);
  assert.equal(accounts.status().pending, null);
  assert.equal(accounts.status().account, null);
  await assert.rejects(fetch(callback));
});

test('a network outage retains the saved account and a revoked token clears it', async (t) => {
  let status = 200;
  const { accounts } = setup(t, {
    defaults: { githubClientId: 'id' },
    sleep: async () => {},
    open: async () => {},
    request: async (url) => {
      if (url.endsWith('/device/code'))
        return Response.json({
          device_code: 'd',
          user_code: 'u',
          expires_in: 900,
        });
      if (url.endsWith('/access_token'))
        return Response.json({ access_token: 'test-token' });
      return Response.json({ id: 42, login: 'offline-user' }, { status });
    },
  });
  await accounts.login('github');
  status = 503;
  await assert.rejects(accounts.verify(), /503/);
  assert.equal(accounts.status().account.name, 'offline-user');
  status = 401;
  await accounts.verify();
  assert.equal(accounts.status().account, null);
});

test('Google refusal releases the listener and never exchanges a code', async (t) => {
  const { accounts } = setup(t, {
    defaults: { installed: { client_id: 'test.apps.googleusercontent.com' } },
    open: async (address) => {
      const authorize = new URL(address);
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      callback.searchParams.set('state', authorize.searchParams.get('state'));
      callback.searchParams.set('error', 'access_denied');
      await fetch(callback);
    },
    request: async () => {
      throw new Error('unexpected exchange');
    },
  });
  await assert.rejects(accounts.login('google'), /未授权/);
  assert.equal(accounts.status().account, null);
  assert.equal(accounts.status().pending, null);
});

test('a returning workspace verifies its saved account, works offline and locks on logout or revocation', async (t) => {
  let status = 200;
  const { accounts, create } = setup(t, {
    defaults: { githubClientId: 'id' },
    open: async () => {},
    sleep: async () => {},
    request: async (url) => {
      if (url.endsWith('/device/code'))
        return Response.json({
          device_code: 'd',
          user_code: 'u',
          expires_in: 900,
        });
      if (url.endsWith('/access_token'))
        return Response.json({ access_token: 'test-token' });
      return Response.json({ id: 42, login: 'returning-user' }, { status });
    },
  });
  assert.equal(accounts.status().workspaceOpen, false);
  assert.throws(() => accounts.requireWorkspace(), /登录/);
  await assert.rejects(accounts.enterWorkspace(), /登录/);
  await accounts.login('github');
  assert.doesNotThrow(() => accounts.requireWorkspace());
  const reopened = create();
  assert.equal(reopened.status().workspaceOpen, false);
  assert.throws(() => reopened.requireWorkspace(), /登录/);
  status = 503;
  await reopened.enterWorkspace();
  assert.equal(reopened.status().workspaceOpen, true);
  status = 401;
  await reopened.verify();
  assert.throws(() => reopened.requireWorkspace(), /登录/);
  status = 200;
  await accounts.login('github');
  accounts.logout();
  assert.throws(() => accounts.requireWorkspace(), /登录/);
});

test('concurrent windows share a session check and a sign-out during that check wins', async (t) => {
  let checks = 0, finish;
  const response = new Promise(resolve => { finish = resolve; });
  const { accounts, values } = setup(t, {
    request: async () => { checks++; await response; return Response.json({ id: 42, login: 'tester' }); },
  });
  values.set('oauth.session', accounts.seal({ account: { provider: 'github', id: '42' }, token: 'fixture' }));
  const first = accounts.enterWorkspace();
  const second = accounts.enterWorkspace();
  accounts.logout();
  finish();
  await Promise.all([assert.rejects(first, /重新登录/), assert.rejects(second, /重新登录/)]);
  assert.equal(checks, 1);
  assert.throws(() => accounts.requireWorkspace(), /登录/);
});
