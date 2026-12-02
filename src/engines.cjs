const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse: parseToml } = require('smol-toml');
const managedCodex = require('./managed-codex.cjs');
const nativeAgents = require('./native-agents.cjs');
const kinds = ['codex', 'claude', 'deepseek', 'kimi'];
const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/\[\]-]{0,119}$/;
function engineId(value = 'codex') {
  if (!kinds.includes(value)) throw Error('请选择有效的引擎。');
  return value;
}
function saved(store, id) {
  return JSON.parse(store.getSetting('engine.' + engineId(id)) || '{}');
}
function modelPreview(store, id, taskId) {
  const { model, account, auth, baseUrl } = saved(store, id);
  if (id !== 'codex') return { model: model || (nativeAgents.runtimes[id] && auth !== 'login' && !baseUrl ? nativeAgents.provider(id, account).model : null) };
  const binding = taskId ? store.task(taskId).codex_profile : store.getSetting('codex.activeProfile');
  const custom = managedCodex.customProfile(store, binding);
  if (custom) return { model: custom.model };
  const home = managedCodex.profileHome(store, binding) || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const config = parseToml(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
    const profile = config.profiles?.[config.profile];
    const selected = model || profile?.model || config.model;
    const effort = profile?.model_reasoning_effort || config.model_reasoning_effort;
    return {
      model: typeof selected === 'string' ? selected : null,
      effort: typeof effort === 'string' ? effort : null,
    };
  } catch {
    return { model: model || null };
  }
}
function desktopCodex() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return '';
  const bin = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
  let latest = '',
    modified = -1;
  try {
    for (const build of fs.readdirSync(bin, { withFileTypes: true })) {
      if (!build.isDirectory()) continue;
      const file = path.join(bin, build.name, 'codex.exe');
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.mtimeMs > modified) {
        latest = file;
        modified = stat.mtimeMs;
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code))
      throw error;
  }
  return latest;
}
function findProgram(id, configured) {
  if (configured)
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile()
      ? configured
      : '';
  const name =
    (id === 'codex' ? 'codex' : 'claude') +
    (process.platform === 'win32' ? '.exe' : '');
  const dirs = (process.env.PATH || '')
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir));
  return (
    dirs
      .map((dir) => path.join(dir, name))
      .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) ||
    (id === 'codex' ? desktopCodex() : '')
  );
}
function profile(store, id) {
  const config = saved(store, id);
  if (nativeAgents.runtimes[id])
    return {
      id, bundled: true, file: '', program: nativeAgents.binary,
      model: config.model || '', account: config.account || 'coding',
      baseUrl: config.baseUrl || '', auth: config.auth || (config.key ? 'key' : ''),
      hasKey: !!config.key, ready: (!!config.key || (id === 'kimi' && config.auth === 'login')) && nativeAgents.installed(id),
    };
  const file =
    config.file || (id === 'codex' ? store.getSetting('codex') : '') || '';
  const program =
    id === 'codex' && process.platform === 'win32'
      ? managedCodex.available()
        ? managedCodex.runtime().binary
        : ''
      : findProgram(id, file);
  return {
    id,
    managed: id === 'codex' && process.platform === 'win32',
    file,
    program,
    model: config.model || '',
    hasKey: !!config.key,
    auth: config.auth,
    ready: !!program,
  };
}
function saveProfile(store, vault, id, input) {
  const current = saved(store, id);
  const baseUrl = id === 'deepseek' && (input.baseUrl ?? current.baseUrl) ?
    nativeAgents.apiEndpoint(input.baseUrl ?? current.baseUrl) : '';
  const endpointChanged = (current.baseUrl || '') !== baseUrl;
  if (endpointChanged && !input.key) throw Error('更换服务地址时，请输入该服务的 API Key。');
  const model = String(input.model ?? (endpointChanged ? '' : current.model) ?? '').trim(),
    file = nativeAgents.runtimes[id] ? '' : String(input.file || '').trim();
  if (model && !modelIdPattern.test(model)) throw Error('模型名称无效。');
  if (id === 'codex' && process.platform === 'win32') {
    store.setSetting('engine.codex', JSON.stringify({ model }));
    return profile(store, id);
  }
  if (
    file &&
    (!path.isAbsolute(file) ||
      (process.platform === 'win32' &&
        path.extname(file).toLowerCase() !== '.exe') ||
      !findProgram(id, file))
  )
    throw Error('请选择本机有效的 CLI 可执行文件。');
  const account = id === 'kimi' ? input.account || current.account || 'coding' : undefined;
  if (account) nativeAgents.provider(id, account);
  let key = input.clearKey || (current.account && current.account !== account) ? undefined : current.key;
  if (input.key) {
    if (
      id === 'codex' ||
      typeof input.key !== 'string' ||
      input.key.length > 4096 ||
      /\s/.test(input.key)
    )
      throw Error('API Key 格式无效。');
    key = vault.seal(input.key);
  }
  const auth = (id === 'kimi' && !input.key) ? current.auth :
    id === 'claude' && !key ? input.auth || current.auth : undefined;
  const modelIds = id === 'deepseek' && baseUrl ? input.modelIds || (!endpointChanged && current.modelIds) : undefined;
  store.setSetting('engine.' + id, JSON.stringify({ file, model, key, account, auth, ...(baseUrl && { baseUrl }), ...(modelIds && { modelIds }) }));
  if (id === 'codex') store.setSetting('codex', file);
  return profile(store, id);
}
function kimiConnected(store) {
  const current = saved(store, 'kimi');
  store.setSetting('engine.kimi', JSON.stringify({ ...current, auth: 'login', model: '', key: undefined, account: undefined }));
}
async function verifyDeepSeek(store, input) {
  const original = store.getSetting('engine.deepseek');
  const current = saved(store, 'deepseek');
  const baseUrl = input.baseUrl ? nativeAgents.apiEndpoint(input.baseUrl) : '';
  const changed = (current.baseUrl || '') !== baseUrl;
  if (changed && !input.key) throw Error('更换服务地址时，请输入该服务的 API Key。');
  if (!input.key && !changed && current.key) return;
  if (typeof input.key !== 'string' || !input.key || input.key.length > 4096 || /\s/.test(input.key))
    throw Error('请输入有效的 DeepSeek API Key。');
  const official = nativeAgents.provider('deepseek');
  const { models, model } = await require('./model-catalog.cjs').endpointCatalog({
    engine: 'deepseek', baseUrl: baseUrl || official.url,
    key: input.key, model: (!changed && current.model) || (!baseUrl && official.model),
  });
  if (!model) throw Error('服务没有返回可用模型。');
  if (store.getSetting('engine.deepseek') !== original) throw Error('引擎配置已更新，请重新打开设置。');
  input.model = model;
  input.modelIds = models.map(m => m.id);
}
function removeKey(store, id, account) {
  const current = saved(store, id);
  if (id === 'kimi' && (current.account || 'coding') !== account)
    throw Error('账号类型已更改，请重新打开引擎设置。');
  if (current.key) {
    delete current.key;
    store.setSetting('engine.' + id, JSON.stringify(current));
  }
  return profile(store, id);
}
function initialEngine(store) {
  const preferred = store.getSetting('engine.preferred');
  if (kinds.includes(preferred)) return { preferred, firstRun: false };
  const previous = store.db
    .prepare(
      'SELECT t.engine FROM tasks t JOIN runs r ON r.task=t.id WHERE r.state=? ORDER BY r.started DESC LIMIT 1',
    )
    .get('done');
  if (previous && kinds.includes(previous.engine))
    return { preferred: previous.engine, firstRun: false };
  const configured = kinds.find((id) => {
    const config = saved(store, id);
    if (id === 'codex' && store.getSetting('codex.activeProfile')) return true;
    return (
      (config.file || config.key || config.model || config.auth === 'login') && profile(store, id).ready
    );
  });
  return { preferred: configured || 'codex', firstRun: !configured };
}
async function checkDefault(store, id, input) {
  if (id !== 'claude' || input.key || (!input.clearKey && saved(store, id).key))
    return;
  const file = findProgram(id, String(input.file || '').trim());
  if (!file) return;
  if (input.auth === 'key') throw Error('请输入 Anthropic API Key。');
  if (!(await claudeSignedIn(file, input.auth === 'login'))) throw Error('请先登录本机 Claude Code，或填写 Anthropic API Key。');
}
function claudeEnvironment() {
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN)/i.test(name)) delete env[name];
  return env;
}
async function claudeSignedIn(file, subscription) {
  if (!file) return false;
  if (
    !path.isAbsolute(file) ||
    (process.platform === 'win32' &&
      path.extname(file).toLowerCase() !== '.exe')
  )
    throw Error('请选择本机 Claude Code 可执行文件。');
  return new Promise(resolve => {
    require('node:child_process').execFile(
      file,
      ['auth', 'status', '--json'],
      {
        windowsHide: true,
        env: subscription ? claudeEnvironment() : undefined,
        timeout: 12000,
        maxBuffer: 65536,
      },
      (error, stdout) => {
        try {
          if (!error && JSON.parse(stdout).loggedIn === true) return resolve(true);
        } catch {}
        resolve(false);
      },
    );
  });
}
function command(store, vault, id = 'codex', model, task) {
  const p = profile(store, id);
  if (!p.ready) throw Error('请先在执行机器上配置 ' + id + ' 的程序和凭据。');
  const result = { engine: id, file: p.program, model: model || p.model };
  if (p.bundled) {
    const service = nativeAgents.provider(id, p.account);
    return { ...result, native: id, model: result.model || (p.auth !== 'login' && !p.baseUrl ? service.model : ''),
      baseUrl: p.baseUrl || service.url, key: p.hasKey ? vault.open(saved(store, id).key) : undefined,
      ...(id === 'deepseek' && { modelIds: saved(store, id).modelIds }),
      home: path.join(store.data, 'agent-sessions', id) };
  }
  if (id === 'codex') {
    const binding = task ? task.codex_profile : store.getSetting('codex.activeProfile');
    const connection = managedCodex.customConnection(store, vault, binding);
    return {
      ...result,
      managed: process.platform === 'win32',
      home: managedCodex.profileHome(store, binding),
      ...connection,
      model: model || connection.apiModel || result.model,
    };
  }
  const { key, auth } = saved(store, id);
  if (id === 'claude' && auth === 'login') result.env = claudeEnvironment();
  if (key) {
    const env = claudeEnvironment();
    Object.assign(env, {
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: vault.open(key),
    });
    result.env = env;
  }
  return result;
}
function validatePermission(mode) {
  if (mode !== null && !['ask', 'auto', 'full'].includes(mode))
    throw Error('无效的运行权限。');
}
function readModelOptions(value) {
  if (value == null) return null;
  const { model, effort = null, tier = null } = value;
  if (typeof model !== 'string' || !modelIdPattern.test(model))
    throw Error('模型名称无效。');
  for (const option of [effort, tier]) {
    if (
      option !== null &&
      (typeof option !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(option))
    )
      throw Error('模型选项无效。');
  }
  return { model, effort, tier };
}
function invocation(
  command,
  task,
  thread,
  images,
  prompt,
  permission = null,
  options = null,
) {
  validatePermission(permission);
  const selected = options?.model || command.model;
  const model = selected ? ['--model', selected] : [];
  if (task.engine === 'codex' && permission) {
    const sandbox = task.project === null ? 'read-only' : 'workspace-write';
    return {
      args: ['app-server'],
      protocol: 'codex',
      thread,
      settings: {
        cwd: task.folder,
        ...(selected && { model: selected }),
        sandbox: permission === 'full' ? 'danger-full-access' : sandbox,
        approvalPolicy: permission === 'full' ? 'never' : 'on-request',
        approvalsReviewer: permission === 'auto' ? 'auto_review' : 'user',
      },
      turn: options && {
        model: selected,
        ...(options.effort && { effort: options.effort }),
        ...(options.tier && { serviceTier: options.tier }),
      },
      input: [
        { type: 'text', text: prompt },
        ...images.map((path) => ({ type: 'localImage', path })),
      ],
    };
  }
  if (task.engine === 'codex')
    return {
      args: [
        'exec',
        '--sandbox',
        task.project === null ? 'read-only' : 'workspace-write',
        ...(task.project === null ? ['--skip-git-repo-check'] : []),
        ...model,
        '--json',
        ...(thread ? ['resume', thread] : []),
        ...images.map((f) => '--image=' + f),
        ...(images.length ? ['--'] : []),
        '-',
      ],
      input: prompt,
    };
  if (task.engine === 'deepseek' && images.length)
    throw Error('DeepSeek 当前支持文本消息。');
  const policy = { ask: 'manual', auto: 'auto', full: 'bypassPermissions' }[
    permission
  ];
  const args = [
    '-p',
    '--verbose',
    '--output-format',
    'stream-json',
    ...(permission === 'full' ? [] : ['--restricted']),
    '--strict-mcp-config',
    '--permission-mode',
    policy || (task.project === null ? 'dontAsk' : 'acceptEdits'),
    '--tools',
    permission === 'full'
      ? 'default'
      : task.project === null
        ? ''
        : task.reviewer
          ? 'Read,Glob,Grep,Bash'
        : 'Read,Glob,Grep,Edit,Write',
    ...model,
    ...(options?.effort ? ['--effort', options.effort] : []),
    ...(task.engine === 'claude' && options?.tier
      ? [
          '--settings',
          JSON.stringify({ fastMode: options.tier === 'priority' }),
        ]
      : []),
    ...(thread ? ['--resume', thread] : []),
  ];
  if (!images.length && !permission) return { args, input: prompt };
  const content = [
    { type: 'text', text: prompt },
    ...images.map((file) => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: {
          '.png': 'image/png',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
        }[path.extname(file)],
        data: fs.readFileSync(file).toString('base64'),
      },
    })),
  ];
  const message = { type: 'user', message: { role: 'user', content } };
  if (permission)
    return {
      args: [
        ...args,
        '--input-format',
        'stream-json',
        '--permission-prompt-tool',
        'stdio',
      ],
      protocol: 'claude',
      input: message,
      policy,
    };
  return {
    args: [...args, '--input-format', 'stream-json'],
    input: JSON.stringify(message) + '\n',
  };
}
module.exports = {
  kimiConnected,
  verifyDeepSeek,
  findProgram,
  claudeSignedIn,
  claudeEnvironment,
  kinds,
  modelPreview,
  engineId,
  profile,
  saveProfile,
  removeKey,
  initialEngine,
  checkDefault,
  command,
  invocation,
  validatePermission,
  readModelOptions,
};
