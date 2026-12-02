const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable, Writable } = require('node:stream');
const { ndJsonStream } = require('@agentclientprotocol/sdk');
const { guarded } = require('./process-guard.cjs');

function runtime() {
  const packaged = __dirname.includes('app.asar');
  const resources = packaged ? path.resolve(__dirname, '../../codex') : null;
  const root = packaged
    ? path.join(resources, 'runtime')
    : path.resolve(
        __dirname,
        '../node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc',
      );
  return {
    root,
    binary: path.join(root, 'bin', 'codex.exe'),
    adapter: packaged
      ? path.join(resources, 'codex-adapter.mjs')
      : path.resolve(__dirname, '../build/codex-adapter.mjs'),
  };
}

function customProfile(store, id) {
  if (!id) return null;
  try { return JSON.parse(fs.readFileSync(path.join(profileHome(store, id), 'provider.json'), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}
function customConnection(store, vault, id) {
  const record = customProfile(store, id);
  if (!record) return {};
  const { baseUrl, key, model } = record;
  return { baseUrl, key: vault.open(key), apiModel: model };
}
function environment(home, command) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(CODEX_CONFIG|DEFAULT_AUTH_REQUEST|MODEL_PROVIDER|LODY_CODEX_.*|TARSCASE_PROVIDER_KEY|NODE_OPTIONS|NODE_PATH)$/i.test(
        key,
      ) ||
      (home &&
        /^(CODEX_HOME|CODEX_API_KEY|OPENAI_.*|CODEX_ACCESS_TOKEN)$/i.test(key))
    )
      delete env[key];
  }
  if (home) env.CODEX_HOME = home;
  if (command?.baseUrl && command.key) {
    const config = JSON.stringify({
      model_provider: 'tarscase', model: command.model || command.apiModel,
      model_providers: { tarscase: { name: 'Custom API', base_url: command.baseUrl,
        wire_api: 'responses', env_key: 'TARSCASE_PROVIDER_KEY', requires_openai_auth: false } },
      shell_environment_policy: { exclude: ['TARSCASE_PROVIDER_KEY'] },
    });
    Object.assign(env, { CODEX_CONFIG: config, LODY_CODEX_PROFILE_CONFIG: config, TARSCASE_PROVIDER_KEY: command.key });
  }
  return env;
}

function transport(command, cwd, fd) {
  const { adapter } = runtime();
  const launch = guarded(
    process.execPath,
    [adapter],
    command.guard || randomUUID(),
  );
  const child = spawn(launch.file, launch.args, {
    cwd,
    windowsHide: true,
    env: {
      ...environment(command.home, command),
      CODEX_PATH: command.file,
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['pipe', 'pipe', fd ?? 'ignore'],
  });
  child.on('error', (error) => child.stdout.destroy(error));
  child.stdin.on('error', () => {});
  return {
    pid: child.pid,
    stream: ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout),
    ),
    close() {
      child.stdin.end();
      if (child.exitCode === null && !child.signalCode) child.kill();
    },
  };
}

function modeFor(task, permission) {
  if (permission === 'full') return 'agent-full-access';
  if (task.project === null)
    return permission === 'auto' ? 'read-only-auto-review' : 'read-only';
  return permission === 'auto' ? 'agent-auto-review' : 'agent';
}

function profileHome(store, id) {
  if (!id) return null;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw Error('Codex 账户配置无效。');
  return path.join(store.data, 'codex-profiles', id);
}

function available() {
  const { binary, adapter } = runtime();
  return fs.existsSync(binary) && fs.existsSync(adapter);
}

module.exports = {
  customProfile,
  customConnection,
  runtime,
  environment,
  transport,
  modeFor,
  profileHome,
  available,
};
