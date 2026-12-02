const http = require('node:http');
const fs = require('node:fs');
const { once } = require('node:events');
const { randomBytes, createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const randomKey = () => randomBytes(32).toString('base64url');
const form = (fields) => ({
  method: 'POST',
  body: new URLSearchParams(fields),
});
const cancelled = () => new Error('登录已取消。');

async function googleCode(clientId, open, signal) {
  const state = randomKey();
  const verifier = randomKey();
  const server = http.createServer({
    headersTimeout: 5000,
    requestTimeout: 10000,
  });
  try {
    const listening = once(server, 'listening', { signal });
    server.listen(0, '127.0.0.1');
    await listening;
    const host = '127.0.0.1:' + server.address().port;
    const redirect = 'http://' + host + '/';
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.search = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      scope: 'openid profile',
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    const result = new Promise((resolve, reject) => {
      server.on('request', (req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        let url;
        try {
          url = new URL(req.url, redirect);
        } catch {}
        if (
          req.method !== 'GET' ||
          req.headers.host !== host ||
          url?.host !== host ||
          url.pathname !== '/' ||
          url.searchParams.get('state') !== state
        ) {
          res.writeHead(400).end('无效的登录回调。');
          return;
        }
        const code = url.searchParams.get('code');
        res.end('已收到授权结果，请返回 tarscase。');
        if (url.searchParams.has('error') || !code)
          reject(new Error('Google 未授权登录。'));
        else resolve({ code, code_verifier: verifier, redirect_uri: redirect });
      });
    });
    const aborted = once(signal, 'abort').then(() => {
      throw signal.reason;
    });
    signal.throwIfAborted();
    const [exchange] = await Promise.race([
      Promise.all([result, open(auth.href)]),
      aborted,
    ]);
    return exchange;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function googleClient(data) {
  const client = data?.installed;
  if (
    typeof client?.client_id !== 'string' ||
    !/^[\w-]+\.apps\.googleusercontent\.com$/.test(client.client_id) ||
    (client.client_secret != null && typeof client.client_secret !== 'string')
  )
    throw new Error('Google 桌面应用的登录配置无效。');
  return {
    client_id: client.client_id,
    ...(client.client_secret && { client_secret: client.client_secret }),
  };
}

class Accounts {
  constructor({
    store,
    safeStorage,
    open,
    defaults = {},
    googleClientFile,
    changed = () => {},
    request = fetch,
    sleep = delay,
  }) {
    Object.assign(this, {
      store,
      safeStorage,
      open,
      defaults,
      googleClientFile,
      changed,
      request,
      sleep,
    });
    this.attempt = null;
    this.restoring = null;
    this.workspaceOpen = false;
  }
  seal(value) {
    if (
      !this.safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' &&
        this.safeStorage.getSelectedStorageBackend?.() === 'basic_text')
    )
      throw new Error('系统凭据加密不可用。');
    return this.safeStorage
      .encryptString(JSON.stringify(value))
      .toString('base64');
  }
  read(key) {
    const value = this.store.getSetting(key);
    if (!value) return null;
    try {
      return JSON.parse(
        this.safeStorage.decryptString(Buffer.from(value, 'base64')),
      );
    } catch {
      throw new Error('无法解密本机登录资料，请重新配置或退出账号。');
    }
  }
  githubId() {
    return (
      this.store.getSetting('oauth.github') ||
      this.defaults.githubClientId ||
      ''
    );
  }
  googleConfig() {
    const saved = this.read('oauth.google');
    if (saved) return saved;
    if (!this.googleClientFile)
      return this.defaults.installed && googleClient(this.defaults);
    let document;
    try {
      document = JSON.parse(
        fs.readFileSync(this.googleClientFile, 'utf8').replace(/^\uFEFF/, ''),
      );
    } catch {
      throw new Error(
        '无法读取 Google 桌面客户端配置文件，请检查 TARSCASE_GOOGLE_CLIENT_FILE。',
      );
    }
    return googleClient(document);
  }
  status() {
    let saved,
      unreadable = false;
    try {
      saved = this.read('oauth.session');
    } catch {
      unreadable = true;
    }
    const expired = !!saved?.expires && saved.expires <= Date.now();
    const account = expired ? null : (saved?.account ?? null);
    if (!account) this.workspaceOpen = false;
    return {
      account,
      workspaceOpen: this.workspaceOpen,
      unreadable,
      expired,
      expiresAt: saved?.expires ?? null,
      github: !!this.githubId(),
      google: !!(
        this.store.getSetting('oauth.google') ||
        this.googleClientFile ||
        this.defaults.installed
      ),
      pending: this.attempt
        ? { provider: this.attempt.provider, code: this.attempt.code }
        : null,
    };
  }
  requireWorkspace() {
    const status = this.status();
    if (!status.workspaceOpen) throw new Error('请先登录。');
    return status.account;
  }
  syncProof() {
    const account = this.requireWorkspace();
    const saved = this.read('oauth.session');
    const credential =
      account.provider === 'google' ? saved.idToken : saved.token;
    if (!credential)
      throw Object.assign(
        Error('当前账号缺少设备同步凭据，可继续使用本地工作区。'),
        { status: 401 },
      );
    return {
      provider: account.provider,
      owner: account.provider + ':' + account.id,
      credential,
    };
  }
  async enterWorkspace() {
    const original = this.store.getSetting('oauth.session');
    const state = this.status();
    if (!state.account) throw new Error('请先登录。');
    if (state.workspaceOpen) return;
    if (this.restoring?.session === original) return this.restoring.promise;
    const promise = this.restoreSession(original);
    this.restoring = { session: original, promise };
    try {
      await promise;
    } finally {
      if (this.restoring?.promise === promise) this.restoring = null;
    }
  }
  async restoreSession(original) {
    try {
      await this.verify();
    } catch (error) {
      // A previously authenticated local workspace also works offline.
      const offline =
        error instanceof TypeError ||
        error.name === 'TimeoutError' ||
        error.status >= 500;
      if (!offline) throw error;
    }
    if (
      this.store.getSetting('oauth.session') !== original ||
      !this.status().account
    )
      throw new Error('账号授权已变更，请重新登录。');
    this.workspaceOpen = true;
    this.changed();
  }
  async json(url, options, signal) {
    const response = await this.request(url, {
      ...options,
      headers: { Accept: 'application/json', ...options.headers },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    });
    if (!response.ok) {
      const denied = response.status === 401;
      const error = new Error(
        denied
          ? '登录授权已失效，请重新登录。'
          : '认证服务请求失败（HTTP ' + response.status + '）。',
      );
      error.status = response.status;
      throw error;
    }
    try {
      return await response.json();
    } catch {
      throw new Error('认证服务返回了无效的数据。');
    }
  }
  async githubToken(clientId, attempt) {
    const { signal } = attempt.controller;
    const device = await this.json(
      'https://github.com/login/device/code',
      form({ client_id: clientId }),
      signal,
    );
    if (
      typeof device.device_code !== 'string' ||
      typeof device.user_code !== 'string' ||
      !(device.expires_in > 0)
    )
      throw new Error(
        '无法获取 GitHub 设备码，请检查 Client ID 并启用 Device Flow。',
      );
    signal.throwIfAborted();
    attempt.code = device.user_code;
    this.changed();
    const deadline = Date.now() + device.expires_in * 1000;
    let interval = Math.max(1, Number(device.interval) || 5) * 1000;
    await this.open('https://github.com/login/device');
    while (Date.now() < deadline) {
      await this.sleep(Math.min(interval, deadline - Date.now()), undefined, {
        signal,
      });
      if (Date.now() >= deadline) break;
      const token = await this.json(
        'https://github.com/login/oauth/access_token',
        form({
          client_id: clientId,
          device_code: device.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
        signal,
      );
      if (token.access_token) return token;
      if (token.error === 'slow_down')
        interval = Math.max(
          interval + 5000,
          (Number(token.interval) || 0) * 1000,
        );
      else if (token.error !== 'authorization_pending')
        throw new Error('GitHub 未授权登录，或设备码已失效。');
    }
    throw new Error('GitHub 设备码已过期，请重新登录。');
  }
  async identity(provider, token, signal) {
    const github = provider === 'github';
    const profile = await this.json(
      github
        ? 'https://api.github.com/user'
        : 'https://openidconnect.googleapis.com/v1/userinfo',
      { headers: { Authorization: 'Bearer ' + token } },
      signal,
    );
    if (
      github
        ? !Number.isSafeInteger(profile.id) || !profile.login
        : typeof profile.sub !== 'string' || !profile.sub
    )
      throw new Error('认证服务未返回有效的用户身份。');
    return {
      provider,
      id: String(github ? profile.id : profile.sub),
      name: github ? profile.login : profile.name || 'Google 用户',
    };
  }
  async login(provider) {
    if (this.attempt) throw new Error('正在登录，请先完成或取消。');
    if (this.status().workspaceOpen) throw new Error('请先退出当前账号。');
    if (!['github', 'google'].includes(provider))
      throw new Error('未知登录方式。');
    const client =
      provider === 'github' ? this.githubId() : this.googleConfig();
    if (!client) throw new Error('此登录方式尚未配置。');
    const controller = new AbortController();
    const { signal } = controller;
    this.attempt = { provider, code: null, controller };
    const timer = setTimeout(
      () => controller.abort(new Error('登录超时，请重试。')),
      15 * 60 * 1000,
    );
    try {
      this.changed();
      let token;
      if (provider === 'github')
        token = await this.githubToken(client, this.attempt);
      else {
        const params = await googleCode(client.client_id, this.open, signal);
        token = await this.json(
          'https://oauth2.googleapis.com/token',
          form({
            ...client,
            ...params,
            grant_type: 'authorization_code',
          }),
          signal,
        );
      }
      if (typeof token.access_token !== 'string' || !token.access_token)
        throw new Error('认证服务未颁发访问令牌。');
      const account = await this.identity(provider, token.access_token, signal);
      signal.throwIfAborted();
      const expires =
        token.expires_in > 0 ? Date.now() + token.expires_in * 1000 : null;
      this.store.setSetting(
        'oauth.session',
        this.seal({
          account,
          token: token.access_token,
          expires,
          ...(provider === 'google' &&
            typeof token.id_token === 'string' && { idToken: token.id_token }),
        }),
      );
      this.workspaceOpen = true;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      this.attempt = null;
      this.changed();
    }
  }
  async verify() {
    const original = this.store.getSetting('oauth.session');
    if (!original) return;
    const session = this.read('oauth.session');
    if (session.expires && session.expires <= Date.now()) return;
    try {
      const identity = await this.identity(
        session.account.provider,
        session.token,
        AbortSignal.timeout(20000),
      );
      if (identity.id === session.account.id) return;
    } catch (error) {
      if (error.status !== 401) throw error;
    }
    if (this.store.getSetting('oauth.session') === original) {
      this.workspaceOpen = false;
      this.store.setSetting('oauth.session', '');
      this.changed();
    }
  }
  cancel() {
    this.attempt?.controller.abort(cancelled());
  }
  logout() {
    this.cancel();
    this.workspaceOpen = false;
    this.store.setSetting('oauth.session', '');
    this.changed();
  }
}
module.exports = { Accounts };
