const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Discovery uses the engine's metadata protocol and never starts a conversation.
function queryCli(command, cwd, args, begin, receive) {
  return new Promise((resolve, reject) => {
    const child = spawn(command.file, [...(command.prefix || []), ...args], {
      cwd,
      env: command.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let finished = false;
    const timer = setTimeout(() => finish(Error('读取引擎信息超时。')), 15000);
    function finish(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolve(value);
    }
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    child.once('error', (error) => finish(error));
    child.stdin.on('error', (error) => finish(error));
    child.once('close', () => finish(Error('引擎未返回所请求的信息。')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (finished || !line.startsWith('{')) return;
      try {
        const result = receive(JSON.parse(line), send);
        if (result) finish(null, result);
      } catch (error) {
        finish(error);
      }
    });
    begin(send);
  });
}

function queryCodex(command, cwd, ready, receive) {
  const env = command.managed ? require('./managed-codex.cjs').environment(command.home) : command.env;
  return queryCli(
    { ...command, env },
    cwd,
    ['app-server'],
    (send) =>
      send({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'tarscase', version: require('../package.json').version } },
      }),
    ({ id, result, error }, send) => {
      if (error) throw Error('Codex 无法返回所请求的信息。');
      if (id === 1) {
        send({ method: 'initialized' });
        ready(send);
      } else return receive(id, result, send);
    },
  );
}

function codexUsage(command, cwd) {
  return queryCodex(command, cwd,
    send => send({ id: 2, method: 'account/read', params: { refreshToken: false } }),
    (id, result, send) => {
      if (id === 2) {
        const account = result.account?.type || 'none';
        if (account !== 'chatgpt') return { account, limits: [] };
        send({ id: 3, method: 'account/rateLimits/read' });
      }
      if (id !== 3) return;
      const buckets = Object.entries(result.rateLimitsByLimitId || {}).filter(([, bucket]) => bucket);
      if (!buckets.length && result.rateLimits) buckets.push(['Codex', result.rateLimits]);
      const limits = buckets.map(([id, bucket]) => ({
        name: bucket.limitName || bucket.limitId || id,
        windows: [bucket.primary, bucket.secondary].filter(w => Number.isFinite(w?.usedPercent)).map(w => ({
          used: Math.min(100, Math.max(0, w.usedPercent)),
          minutes: Number.isFinite(w.windowDurationMins) ? w.windowDurationMins : null,
          resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : null,
        })),
      })).filter(bucket => bucket.windows.length);
      return { account: 'chatgpt', limits };
    },
  );
}

function codexCatalog(command, cwd) {
  let config, listed = false, defaultModel;
  const models = [];
  return queryCodex(command, cwd,
    send => {
      send({ id: 2, method: 'config/read', params: { cwd, includeLayers: false } });
      send({ id: 3, method: 'model/list', params: { limit: 100 } });
    },
    (id, result, send) => {
      if (id === 2) {
        config = result.config;
      } else if (id === 3) {
        for (const m of result.data) {
          if (m.hidden) continue;
          const fast = m.serviceTiers?.find(
            (t) => t.id === 'priority' || t.name?.toLowerCase() === 'fast',
          );
          models.push({
            id: m.model,
            alias: m.id,
            name: m.displayName,
            description: m.description,
            efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
            defaultEffort: m.defaultReasoningEffort,
            defaultTier: m.defaultServiceTier,
            fastTier:
              fast?.id ||
              (m.additionalSpeedTiers?.includes('fast') ? 'priority' : null),
          });
          if (m.isDefault) defaultModel = m.model;
        }
        if (result.nextCursor)
          send({
            id: 3,
            method: 'model/list',
            params: { cursor: result.nextCursor, limit: 100 },
          });
        else listed = true;
      }
      if (config && listed)
        return {
          models,
          model: command.model || config.model || defaultModel,
          effort: config.model_reasoning_effort,
          tier: config.service_tier,
        };
    },
  );
}

function claudeCatalog(command, cwd) {
  return queryCli(
    command,
    cwd,
    [
      '-p',
      '--verbose',
      '--restricted',
      '--strict-mcp-config',
      '--tools',
      '',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ],
    (send) =>
      send({
        type: 'control_request',
        request_id: 'models',
        request: { subtype: 'initialize' },
      }),
    (event) => {
      if (
        event.type !== 'control_response' ||
        event.response.request_id !== 'models'
      )
        return;
      const result = event.response.response;
      if (!result) throw Error('无法读取 Claude 模型。');
      const fastAllowed =
        !result.fast_mode_disabled_reason ||
        result.fast_mode_disabled_reason === 'sdk_opt_in_required';
      const entries = result.models.map((m) => ({
        id: m.resolvedModel || m.value,
        alias: m.value,
        name:
          m.value === 'default' && m.resolvedModel
            ? m.resolvedModel
            : m.displayName,
        description: m.description,
        efforts: m.supportedEffortLevels || [],
        fastTier: fastAllowed && m.supportsFastMode ? 'priority' : null,
      }));
      const selected = entries.find(
        (m) => m.alias === (command.model || 'default'),
      );
      return {
        models: [...new Map(entries.map((m) => [m.id, m])).values()],
        model: selected?.id || command.model,
        tier: result.fast_mode_state === 'on' ? 'priority' : null,
      };
    },
  );
}

async function modelCatalog(command, cwd) {
  if (command.engine === 'codex') return codexCatalog(command, cwd);
  if (command.engine === 'claude') return claudeCatalog(command, cwd);
  const response = await fetch(command.baseUrl + '/models', {
    headers: { Authorization: 'Bearer ' + command.key },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw Error('无法读取' + (command.engine === 'kimi' ? ' Kimi ' : ' DeepSeek ') + '模型列表（' + response.status + '）。');
  const { data } = await response.json();
  const models = data.map((m) => ({
    id: m.id,
    name: m.name || m.id,
    efforts: (command.engine === 'deepseek' ? m.effort?.supported_levels || [] : []).filter((x) =>
      ['low', 'medium', 'high', 'xhigh', 'max'].includes(x),
    ),
    defaultEffort: command.engine === 'deepseek' ? m.effort?.default_level : null,
  }));
  return { models, model: command.model };
}
module.exports = { modelCatalog, codexUsage };
