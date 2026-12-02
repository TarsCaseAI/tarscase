const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');
const managed = require('./managed-codex.cjs');
const { apiEndpoint } = require('./native-agents.cjs');
const { endpointCatalog } = require('./model-catalog.cjs');

const verificationUrl = 'https://auth.openai.com/codex/device';
function binding(store, taskId) {
  if (!taskId) return store.getSetting('codex.activeProfile') || '';
  const task = store.task(taskId);
  if (task.engine !== 'codex') throw Error('此对话使用其他引擎。');
  return task.codex_profile || '';
}
function loginStatus(home) {
  if (home && !fs.existsSync(home)) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    execFile(
      managed.runtime().binary,
      ['login', 'status'],
      {
        env: managed.environment(home),
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 8192,
      },
      (error, stdout, stderr) => {
        if (!error)
          return resolve(
            /API key/i.test(stdout + stderr) ? 'API Key' : 'ChatGPT',
          );
        if (/not logged in/i.test(stdout + stderr)) return resolve(null);
        reject(Error('无法读取 Codex 登录状态，请检查本机凭据或修复安装。'));
      },
    );
  });
}

class CodexLogin {
  constructor() {
    this.attempts = new Map();
  }
  async status(store, taskId) {
    const attempt = this.attempts.get(store);
    if (
      attempt?.taskId === (taskId || null) &&
      attempt.view.state === 'pending'
    )
      return { ...attempt.view, local: !binding(store, taskId) };
    const id = binding(store, taskId);
    const custom = managed.customProfile(store, id);
    const method = custom ? 'API Key' : await loginStatus(managed.profileHome(store, id));
    return {
      method,
      local: !id,
      ...(custom && { baseUrl: custom.baseUrl }),
      ...(attempt?.taskId === (taskId || null) && attempt.view),
    };
  }
  cancel(store) {
    const attempt = this.attempts.get(store);
    if (!attempt) return;
    this.attempts.delete(store);
    clearTimeout(attempt.timer);
    attempt.abort?.abort();
    attempt.child?.kill();
  }
  cancelAll() {
    for (const store of this.attempts.keys()) this.cancel(store);
  }
  async start(store, taskId, method, key, endpoint, vault) {
    if (!['local', 'chatgpt', 'key'].includes(method))
      throw Error('请选择连接方式。');
    if (
      method === 'key' &&
      (typeof key !== 'string' || !key || key.length > 4096 || /\s/.test(key))
    )
      throw Error('请输入有效的 OpenAI API Key。');
    if (method === 'local' && taskId)
      throw Error('已有对话使用原来的 Codex 账号。');
    const address = method === 'key' && endpoint ? apiEndpoint(endpoint) : '';
    // The official provider supplies Codex's native model and effort catalog.
    const baseUrl = address === 'https://api.openai.com/v1' ? '' : address;
    const previousId = taskId && binding(store, taskId);
    const previousApi = managed.customProfile(store, previousId);
    if (taskId && (baseUrl || previousApi)) {
      if (!previousApi || previousApi.baseUrl !== baseUrl) throw Error('当前对话已绑定原来的服务地址，请为新对话添加连接。');
    }
    this.cancel(store);
    const attempt = { taskId: taskId || null, view: { state: 'pending' } };
    this.attempts.set(store, attempt);
    if (method === 'local') {
      try {
        if (!(await loginStatus(null)))
          throw Error('本机还没有 Codex 登录，请连接 ChatGPT 或使用 API Key。');
        if (this.attempts.get(store) === attempt)
          store.setSetting('codex.activeProfile', '');
      } finally {
        if (this.attempts.get(store) === attempt) this.cancel(store);
      }
      return this.status(store, taskId);
    }
    const id = taskId ? binding(store, taskId) : randomUUID();
    const home = managed.profileHome(store, id);
    try {
      if (baseUrl) {
        attempt.abort = new AbortController();
        const catalog = await endpointCatalog({ engine: 'codex', baseUrl, key },
          AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(12000)]));
        if (!catalog.model) throw Error('服务没有返回可用模型。');
        if (this.attempts.get(store) !== attempt) throw Error('连接已取消。');
        fs.mkdirSync(home, { recursive: true });
        const record = JSON.stringify({ baseUrl, model: catalog.model, key: vault.seal(key) });
        const tmp = path.join(home, randomUUID() + '.tmp');
        fs.writeFileSync(tmp, record, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, path.join(home, 'provider.json'));
        if (!taskId) store.setSetting('codex.activeProfile', id);
        this.attempts.delete(store);
        return this.status(store, taskId);
      }
      if (method === 'key') {
        attempt.abort = new AbortController();
        const response = await fetch('https://api.openai.com/v1/models', {
          headers: { Authorization: 'Bearer ' + key },
          redirect: 'error',
          signal: AbortSignal.any([
            attempt.abort.signal,
            AbortSignal.timeout(12000),
          ]),
        });
        await response.body?.cancel();
        if (!response.ok)
          throw Error(
            response.status === 401
              ? 'OpenAI 拒绝了这个 API Key。'
              : '无法读取 OpenAI 模型列表，请检查网络和 API Key 权限。',
          );
      }
      if (this.attempts.get(store) !== attempt) throw Error('连接已取消。');
      if (home) {
        fs.mkdirSync(home, { recursive: true });
        const config = path.join(home, 'config.toml');
        if (!fs.existsSync(config))
          fs.writeFileSync(config, 'cli_auth_credentials_store = "keyring"\n', {
            flag: 'wx',
          });
      }
    } catch (error) {
      if (this.attempts.get(store) === attempt) this.cancel(store);
      throw error;
    }
    const child = spawn(
      managed.runtime().binary,
      ['login', method === 'key' ? '--with-api-key' : '--device-auth'],
      {
        env: managed.environment(home),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    attempt.child = child;
    const current = () => this.attempts.get(store) === attempt;
    const fail = (message) => {
      if (current()) attempt.view = { state: 'failed', message };
    };
    attempt.timer = setTimeout(
      () => {
        fail('登录已超时，请重新连接。');
        child.kill();
      },
      15 * 60 * 1000,
    );
    let buffer = '';
    function readCode(chunk) {
      if (method !== 'chatgpt' || !current() || attempt.view.code) return;
      buffer = (buffer + chunk).slice(-8192);
      const output = stripVTControlCharacters(buffer);
      const code = output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/);
      if (code && output.includes(verificationUrl))
        attempt.view = {
          state: 'pending',
          code: code[0],
          url: verificationUrl,
        };
    }
    child.stdout.on('data', readCode);
    child.stderr.on('data', readCode);
    child.stdin.on('error', () => {});
    child.stdin.end(method === 'key' ? key + '\n' : undefined);
    child.once('error', () => fail('无法启动受管 Codex，请修复安装。'));
    child.once('close', async (exitCode) => {
      clearTimeout(attempt.timer);
      try {
        if (!current() || attempt.view.state !== 'pending') return;
        if (exitCode !== 0 || !(await loginStatus(home))) {
          fail('Codex 登录失败或设备码已过期，请重新连接。');
          return;
        }
        if (!current()) return;
        if (!taskId) store.setSetting('codex.activeProfile', id);
        this.attempts.delete(store);
        attempt.connected = true;
      } catch {
        fail('无法确认 Codex 凭据，请重新连接。');
      } finally {
        if (!taskId && !attempt.connected && home)
          fs.promises
            .rm(home, { recursive: true, force: true, maxRetries: 3 })
            .catch(() => {});
      }
    });
    return { ...attempt.view };
  }
}
module.exports = { CodexLogin, verificationUrl };
