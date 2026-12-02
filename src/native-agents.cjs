const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable, Writable } = require('node:stream');
const { ndJsonStream } = require('@agentclientprotocol/sdk');
const { boundedEngineOutput } = require('./engine-output.cjs');
const { guarded } = require('./process-guard.cjs');

const root = __dirname.includes('app.asar')
  ? path.resolve(__dirname, '../../agents/node_modules')
  : path.resolve(__dirname, '../build/agents/node_modules');
const runtimes = {
  deepseek: '@deepseek-ai/dsh/lib/bin.js',
  kimi: '@moonshot-ai/kimi-code/dist/main.mjs',
};
const binary = path.join(root, 'node-win-x64/bin/node.exe');
const kimiProviders = {
  coding: { url: 'https://api.kimi.com/coding/v1', model: 'k3' },
  moonshot: { url: 'https://api.moonshot.cn/v1', model: 'kimi-k2.5' },
};

function provider(id, account) {
  if (id === 'deepseek')
    return { url: 'https://api.deepseek.com', model: 'deepseek-flash' };
  const choice = account || 'coding';
  if (!Object.hasOwn(kimiProviders, choice)) throw Error('请选择有效的 Kimi 账号类型。');
  return kimiProviders[choice];
}

function installed(id) {
  return fs.existsSync(binary) && fs.existsSync(path.join(root, runtimes[id]));
}

function apiEndpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))))
    throw Error('请输入 HTTPS 服务地址，本机服务可使用回环地址。');
  return url.href.replace(/\/+$/, '');
}
function officialDeepSeek(baseUrl) {
  return /^https:\/\/api\.deepseek\.com(?:\/(?:v1|anthropic)(?:\/v1)?)?$/.test(baseUrl);
}

function deepSeekModelPatch(command) {
  // The bundled Harness only discovers models on its official origin. Give each
  // custom-endpoint process its verified catalog without changing shared settings.
  const models = [...new Set([...(command.modelIds || []), command.model].filter(Boolean))];
  fs.mkdirSync(command.home, { recursive: true });
  const file = path.join(command.home, 'models-' + randomUUID() + '.yml');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'llm-deepseek', config: { models: models.map(id => ({ id })) } },
    { id: 'acp', config: { provider: 'deepseek-official', model: command.model } },
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model: command.model } },
  ]), { flag: 'wx' });
  return file;
}
function environment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:KIMI_|DSH_|DEEPSEEK_|MOONSHOT_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key))
      delete env[key];
  }
  return env;
}
function kimiLogin(store) {
  return { file: binary, args: [path.join(root, runtimes.kimi), 'acp', '--login'],
    env: { ...environment(), KIMI_CODE_HOME: path.join(store.data, 'agent-sessions', 'kimi'),
      KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_DISABLE_TELEMETRY: '1' } };
}
function transport(command, task, permission, fd) {
  const isKimi = command.native === 'kimi';
  const env = environment();
  let modelPatch;
  if (isKimi) {
    Object.assign(env, {
      KIMI_CODE_HOME: command.home,
      KIMI_CODE_NO_AUTO_UPDATE: '1',
      KIMI_DISABLE_TELEMETRY: '1',
      ...(command.key && { KIMI_MODEL_NAME: command.model, KIMI_MODEL_API_KEY: command.key,
        KIMI_MODEL_BASE_URL: command.baseUrl }),
    });
  } else {
    Object.assign(env, {
      DSH_HOME: command.home,
      DEEPSEEK_API_KEY: command.key,
      DEEPSEEK_BASE_URL: officialDeepSeek(command.baseUrl) ? 'https://api.deepseek.com/anthropic' : command.baseUrl,
      DSH_PERMISSION_MODE: permission === 'full' ? 'danger-full-access' :
        task.project === null ? 'read-only' : 'workspace-write',
    });
    if (command.model && !officialDeepSeek(command.baseUrl)) modelPatch = deepSeekModelPatch(command);
  }
  const args = [path.join(root, runtimes[command.native]), ...(isKimi ? ['acp'] : ['--profile', 'acp'])];
  if (modelPatch) args.push('--patch', modelPatch);
  const launch = guarded(command.file, args, command.guard);
  const child = spawn(launch.file, launch.args, {
    cwd: task.folder, env, windowsHide: true, stdio: ['pipe', 'pipe', fd ?? 'ignore'],
  });
  child.on('error', (error) => child.stdout.destroy(error));
  child.stdin.on('error', () => {});
  const closed = new Promise(resolve => child.once('close', () => {
    if (modelPatch) fs.rm(modelPatch, { force: true }, () => resolve());
    else resolve();
  }));
  return {
    native: command.native,
    kimiLogin: isKimi && !command.key,
    pid: child.pid,
    stream: ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(boundedEngineOutput(child.stdout))),
    close() {
      child.stdin.end();
      if (child.exitCode === null && !child.signalCode) child.kill();
      return closed;
    },
  };
}

module.exports = { runtimes, provider, installed, binary, transport, apiEndpoint, kimiLogin, officialDeepSeek };
