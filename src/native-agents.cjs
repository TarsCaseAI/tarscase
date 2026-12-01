const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Readable, Writable } = require('node:stream');
const { ndJsonStream } = require('@agentclientprotocol/sdk');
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

function transport(command, task, permission, fd) {
  const isKimi = command.native === 'kimi';
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:KIMI_|DSH_|DEEPSEEK_|MOONSHOT_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key))
      delete env[key];
  }
  if (isKimi) {
    Object.assign(env, {
      KIMI_CODE_HOME: command.home,
      KIMI_CODE_NO_AUTO_UPDATE: '1',
      KIMI_DISABLE_TELEMETRY: '1',
      KIMI_MODEL_NAME: command.model,
      KIMI_MODEL_API_KEY: command.key,
      KIMI_MODEL_BASE_URL: command.baseUrl,
    });
  } else {
    Object.assign(env, {
      DSH_HOME: command.home,
      DEEPSEEK_API_KEY: command.key,
      DEEPSEEK_BASE_URL: command.baseUrl,
      DSH_PERMISSION_MODE: permission === 'full' ? 'danger-full-access' :
        task.project === null ? 'read-only' : 'workspace-write',
    });
  }
  const args = [path.join(root, runtimes[command.native]), ...(isKimi ? ['acp'] : ['--profile', 'acp'])];
  const launch = guarded(command.file, args, command.guard);
  const child = spawn(launch.file, launch.args, {
    cwd: task.folder, env, windowsHide: true, stdio: ['pipe', 'pipe', fd ?? 'ignore'],
  });
  child.on('error', (error) => child.stdout.destroy(error));
  child.stdin.on('error', () => {});
  return {
    native: command.native,
    pid: child.pid,
    stream: ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    close() {
      child.stdin.end();
      if (child.exitCode === null && !child.signalCode) child.kill();
    },
  };
}

module.exports = { runtimes, provider, installed, binary, transport };
