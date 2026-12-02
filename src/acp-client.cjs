const { client, PROTOCOL_VERSION } = require('@agentclientprotocol/sdk');
const { randomUUID } = require('node:crypto');
const { catalogMethod, createEngineAgent } = require('./acp-agent.cjs');
const managedCodex = require('./managed-codex.cjs');
const { readQuestionForm, readAnswers } = require('./questions.cjs');

async function initialize(agent, clientCapabilities = {}) {
  const result = await agent.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities,
    clientInfo: {
      name: 'tarscase',
      version: require('../package.json').version,
    },
  });
  if (result.protocolVersion !== PROTOCOL_VERSION)
    throw Error('引擎的 ACP 协议版本不兼容。');
  return result.agentCapabilities;
}

async function modelCatalog(command, cwd) {
  const kimiLogin = command.native === 'kimi' && !command.key;
  if ((command.native && !kimiLogin) || (command.managed && command.baseUrl))
    return require('./model-catalog.cjs').modelCatalog(command, cwd);
  if (command.managed || kimiLogin) {
    const io = kimiLogin ? require('./native-agents.cjs').transport(command, { folder: cwd }, 'ask') :
      managedCodex.transport(command, cwd);
    const connection = client({ name: 'tarscase-models' }).connect(io.stream);
    const timeout = setTimeout(() => io.close(), 30000);
    try {
      const agent = connection.agent;
      await initialize(agent);
      const session = await agent.request('session/new', {
        cwd,
        mcpServers: [],
      });
      try {
        const options = session.configOptions || [];
        const option = (id) => options.find((o) => o.id === id);
        if (kimiLogin) {
          const initial = option('model'), models = [];
          const entries = (initial?.options || []).flatMap(m => m.options || [m]);
          for (const item of entries) {
            const config = item.value === initial.currentValue ? options :
              (await agent.request('session/set_config_option', { sessionId: session.sessionId,
                configId: 'model', value: item.value })).configOptions;
            const thinking = config?.find(o => o.category === 'thought_level');
            models.push({ id: item.value, name: item.name || item.value,
              efforts: (thinking?.options || []).map(o => o.value), defaultEffort: thinking?.currentValue });
          }
          return { models, model: command.model || initial?.currentValue };
        }
        const caps = session._meta?.lody?.modelCapabilities?.models || {};
        const efforts = session._meta?.lody?.modelReasoningEfforts || {};
        const models = (option('model')?.options || []).map((m) => ({
          id: m.value,
          name:
            m.value.startsWith('gpt-') && /^\d/.test(m.name)
              ? 'GPT-' + m.name.replaceAll(' ', '-')
              : m.name || m.value,
          description: m.description || '',
          efforts: caps[m.value]?.effortValues || efforts[m.value] || [],
          fastTier: caps[m.value]?.fastMode ? 'priority' : null,
        }));
        return {
          models,
          model: command.model || option('model')?.currentValue,
          effort: option('reasoning_effort')?.currentValue,
          tier: ['on', 'fast', true].includes(option('fast-mode')?.currentValue)
            ? 'priority'
            : 'default',
        };
      } finally {
        await agent.request('session/delete', { sessionId: session.sessionId });
      }
    } finally {
      clearTimeout(timeout);
      connection.close();
      await io.close();
    }
  }
  const adapter = createEngineAgent({
    command,
    task: { engine: command.engine, folder: cwd },
  });
  return client({ name: 'tarscase-models' }).connectWith(
    adapter,
    async (agent) => {
      const caps = await initialize(agent);
      if (!caps?._meta?.tarscase?.modelCatalog)
        throw Error('引擎不支持模型列表。');
      return agent.request(catalogMethod, {});
    },
  );
}

class AcpTurn {
  constructor(adapter, ...handlers) {
    this.external = adapter.stream ? adapter : null;
    this.bindTurn(...handlers);
    this.pending = new Map();
    this.questions = new Map();
    this.steerRequests = new Set();
    this.cancelled = false;
    this.connection = client({ name: 'tarscase' })
      .onRequest('elicitation/create', context => this.requestQuestion(context))
      .onRequest('session/request_permission', (context) =>
        this.requestPermission(context),
      )
      .onNotification('_lody/session/steer_applied', params => params, ({ params }) => {
        if (!this.warm && !this.closed && this.nativeSteer && params?.sessionId === this.sessionId && typeof params.steerId === 'string')
          this.onSteerApplied(params.steerId);
      })
      .onNotification('session/update', ({ params }) => {
        const update = params.update;
        if (
          params.sessionId !== this.sessionId ||
          (this.external && !this.prompting)
        )
          return;
        this.lastEvent = Date.now();
        if (update.sessionUpdate === 'notice') {
          const text = update.title === 'Answer not sent'
            ? '这次回答未送达。请在对话中重新发送。'
            : [update.title, update.description].filter(Boolean).join('\n');
          this.onText(randomUUID(), text, 'commentary');
        }
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate))
          this.onTool(update);
        if (update.sessionUpdate === 'plan') this.onPlan(update.entries);
        if (
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text'
        ) {
          const phase = update._meta?.lody?.messagePhase;
          const group = phase === 'commentary' || phase === 'final_answer' ? phase : 'reply';
          this.onText(update.messageId || group, update.content.text, phase);
        }
      })
      .connect(this.external?.stream || adapter);
  }
  bindTurn(onText = () => {}, onTool = () => {}, onCapabilities = () => {}, onSteerApplied = () => {}, onAttention = () => {}, onPlan = () => {}) {
    this.onText = onText;
    this.onTool = onTool;
    this.onCapabilities = onCapabilities;
    this.onSteerApplied = onSteerApplied;
    this.onAttention = onAttention;
    this.onPlan = onPlan;
    this.lastEvent = Date.now();
    this.deferredQuestions = [];
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.warm = false;
    this.connection.close();
    this.external?.close();
  }
  get approval() {
    return this.pending.values().next().value?.view;
  }
  get question() {
    return this.questions.values().next().value?.form;
  }
  requestQuestion({ params, signal }) {
    if (!this.prompting || this.cancelled || signal.aborted || params.sessionId !== this.sessionId)
      return { action: 'cancel' };
    const form = readQuestionForm(params);
    if (!form) return { action: 'decline' };
    form.id = randomUUID();
    return new Promise(resolve => {
      const finish = response => {
        signal.removeEventListener('abort', abort);
        this.questions.delete(form.id);
        resolve(response);
      };
      const abort = () => {
        finish({ action: 'cancel' });
        if (form.async && !this.cancelled && !form.fields.some(field => field.secret))
          this.deferredQuestions.push(form);
      };
      this.questions.set(form.id, { form, abort, finish });
      signal.addEventListener('abort', abort, { once: true });
      this.onAttention('question');
    });
  }
  answerQuestion(id, values) {
    const request = this.questions.get(id);
    if (!request) throw Error('这条提问已结束，请查看最新状态。');
    request.finish(values === null ? { action: 'cancel' } :
      { action: 'accept', content: readAnswers(request.form, values).content });
  }
  requestPermission({ params, signal }) {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (this.warm || this.closed || this.cancelled || signal.aborted || params.sessionId !== this.sessionId)
      return cancelled;
    const allow = params.options.find((o) => o.kind === 'allow_once');
    const reject = params.options.find((o) => o.kind === 'reject_once');
    if (!allow) return cancelled;
    const id = randomUUID();
    const tool = params.toolCall;
    this.onTool({
      toolCallId: tool.toolCallId,
      approval: 'waiting',
      approvalTitle: tool.title,
    });
    return new Promise((resolve) => {
      const finish = (result) => {
        signal.removeEventListener('abort', abort);
        this.pending.delete(id);
        const choice = result.outcome.optionId;
        const approval =
          choice === allow.optionId
            ? 'allowed'
            : choice === reject?.optionId && choice != null
              ? 'denied'
              : 'cancelled';
        const standalone = tool._meta?.tarscase?.standalone;
        this.onTool({
          toolCallId: tool.toolCallId,
          approval,
          ...(standalone && {
            status: approval === 'allowed' ? 'completed' : 'failed',
          }),
        });
        resolve(result);
      };
      const abort = () => finish(cancelled);
      this.pending.set(id, {
        view: {
          id,
          title: params.toolCall.title || '请求使用工具',
          detail:
            typeof params.toolCall.rawInput === 'string'
              ? params.toolCall.rawInput
              : JSON.stringify(params.toolCall.rawInput ?? {}, null, 2),
        },
        abort,
        answer: (value) => {
          const option = value ? allow : reject;
          finish(
            option
              ? { outcome: { outcome: 'selected', optionId: option.optionId } }
              : cancelled,
          );
        },
      });
      signal.addEventListener('abort', abort, { once: true });
      this.onAttention('approval');
    });
  }
  answer(id, allow) {
    const pending = this.pending.get(id);
    if (!pending) throw Error('这项批准请求已结束。');
    pending.answer(allow);
  }
  steerMode(item, first) {
    if (!this.prompting || this.cancelled || item.steer_run) return null;
    const requested = JSON.parse(item.model_options);
    if (this.nativeSteer && item.permission === this.permission &&
        (!item.images || this.supportsImages) &&
        Object.entries(requested || {}).every(([key, value]) => value == null || value === this.activeOptions[key]))
      return 'native';
    return first ? 'interrupt' : null;
  }
  async steer(id, prompt) {
    const request = this.connection.agent.request('_lody/session/steer', {
      sessionId: this.sessionId, steerId: id, prompt,
    }, { signal: AbortSignal.timeout(10000) });
    this.steerRequests.add(request);
    try {
      const result = await request;
      if (result?.outcome === 'failed') return false;
      if (result?.outcome !== 'injected') throw Error('未收到有效的引导回执。');
      return true;
    } catch (error) {
      if (error.code === -32600) return false;
      throw error;
    } finally {
      this.steerRequests.delete(request);
    }
  }
  checkPrompt(prompt) {
    if (prompt.some(p => p.type === 'image') && !this.supportsImages) throw Error('引擎不支持图片。');
  }
  async prepare(task, resume, prompt, permission, options) {
    const agent = this.connection.agent;
    const caps = await initialize(agent, this.external && !this.external.native
      ? { elicitation: { form: {} }, session: { notices: {} } } : {});
    const steer = caps?._meta?.lody?.steering;
    this.nativeSteer = steer?.version === 1 && steer.transport === 'request' &&
      steer.upstreamTurn === 'same' && steer.configPolicy === 'active';
    this.supportsImages = !!caps?.promptCapabilities?.image;
    this.closeNativeSession = this.external?.native && caps?.sessionCapabilities?.close;
    this.onCapabilities({
      protocol: PROTOCOL_VERSION,
      image: !!caps?.promptCapabilities?.image,
      resume: !!caps?.sessionCapabilities?.resume,
      models: !!this.external || !!caps?._meta?.tarscase?.modelCatalog,
    });
    if (this.cancelled) return;
    this.checkPrompt(prompt);
    const params = { cwd: task.folder, mcpServers: [] };
    const native = this.external?.native;
    if (this.external && !native && options?.model) {
      params._meta = {
        lody: {
          sessionConfig: {
            version: 1,
            modelId: options.model,
            configOptionValues: {
              ...(options.effort && { reasoning_effort: options.effort }),
            },
          },
        },
      };
    }
    let session;
    if (resume) {
      if (!caps?.sessionCapabilities?.resume)
        throw Error('引擎不支持恢复已有会话。');
      this.sessionId = this.external?.thread || task.id;
      try {
        session = await agent.request('session/resume', {
          ...params,
          sessionId: this.sessionId,
        });
      } catch {
        // Session token expired or engine restarted — start a fresh session.
        if (this.external) {
          this.external.onThread?.(null);
          this.external.thread = null;
        }
        session = await agent.request('session/new', params);
        this.sessionId = session.sessionId;
        this.external?.onThread(this.sessionId);
      }
    } else {
      session = await agent.request('session/new', params);
      this.sessionId = session.sessionId;
      this.external?.onThread(this.sessionId);
    }
    if (this.external && !options?.model)
      this.external.onModel?.(session.configOptions?.find(option => option.id === 'model')?.currentValue);
    if ((permission || this.external) && native !== 'deepseek')
      await agent.request('session/set_mode', {
        sessionId: this.sessionId,
        modeId: native === 'kimi'
          ? ({ ask: 'default', auto: 'yolo', full: 'auto' }[permission] || 'default')
          : this.external
          ? managedCodex.modeFor(task, permission)
          : permission,
      });
    let config = session.configOptions || [];
    if (this.external && options) {
      for (const [id, value] of [
        ['model', options.model],
        [native === 'kimi' ? 'thinking' : 'reasoning_effort', options.effort],
        ['fast-mode', options.tier],
      ]) {
        if (!value) continue;
        const entry = config.find((o) => o.id === id);
        let selected = value;
        if (id === 'model' && native === 'kimi' && !this.external.kimiLogin) continue;
        if (id === 'model' && native === 'deepseek') selected = JSON.stringify(['deepseek-official', value]);
        if (id === 'fast-mode') {
          const fast = value === 'fast' || value === 'priority';
          if (!entry && !fast) continue;
          selected =
            entry?.type === 'boolean'
              ? fast
              : fast
                ? entry?.options?.some((o) => o.value === 'fast')
                  ? 'fast'
                  : 'on'
                : 'off';
        }
        if (entry?.currentValue === selected) continue;
        const result = await agent.request('session/set_config_option', {
          sessionId: this.sessionId,
          configId: id,
          value: selected,
          ...(entry?.type === 'boolean' && { type: 'boolean' }),
        });
        config = result.configOptions;
      }
    }
    if (this.cancelled) return;
    const value = id => config.find(entry => entry.id === id)?.currentValue;
    this.activeOptions = {
      model: options?.model || value('model'),
      effort: options?.effort || value(native === 'kimi' ? 'thinking' : 'reasoning_effort'),
      tier: options?.tier || (['on', 'fast', true].includes(value('fast-mode')) ? 'priority' : 'default'),
    };
  }
  async run(task, resume, prompt, permission, options) {
    const agent = this.connection.agent;
    let completed = false;
    try {
      this.permission = permission;
      if (this.warm) this.checkPrompt(prompt);
      else {
        await this.prepare(task, resume, prompt, permission, options);
        // Codex can create its profile config during the initial handshake.
        if (this.launchKey && this.preparedKey) this.launchKey = this.preparedKey();
        this.preparedKey = null;
      }
      this.warm = false;
      if (this.cancelled) return 'cancelled';
      this.prompting = true;
      const result = await agent.request('session/prompt', {
        sessionId: this.sessionId,
        prompt,
        ...(!this.external &&
          options && { _meta: { tarscase: { modelOptions: options } } }),
      });
      if (this.closeNativeSession && !this.cancelled) {
        // Wait for native conversation writes before terminating this turn's process.
        await agent.request('session/close', { sessionId: this.sessionId }, { signal: AbortSignal.timeout(10000) });
      }
      completed = result.stopReason === 'end_turn';
      return result.stopReason;
    } catch (error) {
      if (this.cancelled) return 'cancelled';
      throw error;
    } finally {
      clearTimeout(this.cancelTimer);
      this.prompting = false;
      if (this.steerRequests.size) await Promise.allSettled(this.steerRequests);
      for (const request of this.pending.values()) request.abort();
      for (const request of this.questions.values()) request.abort();
      this.warm = !!(this.launchKey && completed && !this.cancelled && this.external.alive?.());
      if (!this.warm) this.close();
    }
  }
  cancel() {
    this.cancelled = true;
    for (const request of this.pending.values()) request.abort();
    for (const request of this.questions.values()) request.abort();
    if (this.external) {
      if (!this.prompting) return this.external.close();
      this.cancelTimer ||= setTimeout(() => this.external.close(), 5000);
      this.cancelTimer.unref();
    }
    if (this.prompting)
      return this.connection.agent.notify('session/cancel', {
        sessionId: this.sessionId,
      });
  }
}
module.exports = { AcpTurn, modelCatalog };
