const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');
const engines = require('./engines.cjs');
const native = require('./native-agents.cjs');

function authorization(id, output) {
  for (const match of output.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    let url;
    try { url = new URL(match[0]); } catch { continue; }
    if (url.username || url.password || url.port) continue;
    const trusted = id === 'claude'
      ? /(^|\.)claude\.(ai|com)$/.test(url.hostname) && url.pathname.includes('/oauth/')
      : /(^|\.)kimi\.(com|ai)$/.test(url.hostname) && url.pathname.startsWith('/code/authorize_device');
    if (trusted) return { url: url.href, code: id === 'kimi' ?
      url.searchParams.get('user_code') || output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,8}\b/)?.[0] : undefined };
  }
  return {};
}

class ProviderLogin {
  attempts = new Map();
  status(store, id) {
    const attempt = this.attempts.get(store);
    return attempt?.id === id ? { ...attempt.view } : {};
  }
  cancel(store) {
    const attempt = this.attempts.get(store);
    if (!attempt) return;
    this.attempts.delete(store);
    clearTimeout(attempt.timer);
    attempt.child.kill();
  }
  cancelAll() {
    for (const store of this.attempts.keys()) this.cancel(store);
  }
  submit(store, code) {
    const attempt = this.attempts.get(store);
    if (attempt?.id !== 'claude' || attempt.view.state !== 'pending' || !attempt.view.url ||
        typeof code !== 'string' || !/^\S{1,4096}$/.test(code)) throw Error('请输入本次登录返回的授权码。');
    attempt.child.stdin.write(code + '\n');
  }
  start(store, id, file) {
    let launch;
    if (id === 'kimi') {
      if (!native.installed(id)) throw Error('请修复 Kimi Code 安装。');
      launch = native.kimiLogin(store);
      fs.mkdirSync(launch.env.KIMI_CODE_HOME, { recursive: true });
    } else if (id === 'claude') {
      const program = engines.findProgram(id, file);
      if (!program || !path.isAbsolute(program) || (process.platform === 'win32' && path.extname(program).toLowerCase() !== '.exe'))
        throw Error('请先选择本机 Claude Code 程序。');
      launch = { file: program, args: ['auth', 'login', '--claudeai'], env: engines.claudeEnvironment() };
    } else throw Error('请选择支持登录的引擎。');
    this.cancel(store);
    const child = spawn(launch.file, launch.args, { cwd: store.data, env: launch.env,
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const attempt = { id, child, view: { state: 'pending' } };
    this.attempts.set(store, attempt);
    const current = () => this.attempts.get(store) === attempt && attempt.view.state === 'pending';
    let output = '';
    const read = chunk => {
      if (!current()) return;
      output = (output + chunk).slice(-32768);
      Object.assign(attempt.view, authorization(id, stripVTControlCharacters(output)));
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.stdin.on('error', () => {});
    const finish = (success, message) => {
      if (!current()) return;
      clearTimeout(attempt.timer);
      output = '';
      if (success && id === 'kimi') engines.kimiConnected(store);
      attempt.view = { state: success ? 'connected' : 'failed', message };
    };
    child.once('error', () => finish(false, '无法启动登录程序。'));
    child.once('close', code => finish(code === 0, code === 0 ? '已登录。' : '登录未完成，请重试。'));
    attempt.timer = setTimeout(() => { finish(false, '登录已超时。'); child.kill(); }, 15 * 60 * 1000);
    return this.status(store, id);
  }
}
module.exports = { ProviderLogin, authorization };
