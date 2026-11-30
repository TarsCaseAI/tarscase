const { client, PROTOCOL_VERSION } = require('@agentclientprotocol/sdk');
const { randomUUID } = require('node:crypto');
const { catalogMethod, createEngineAgent } = require('./acp-agent.cjs');

async function initialize(agent) {
  const result = await agent.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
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
  constructor(adapter, onText, onTool = () => {}, onCapabilities = () => {}) {
    this.onTool = onTool;
    this.onCapabilities = onCapabilities;
    this.lastEvent = Date.now();
    this.pending = new Map();
    this.cancelled = false;
    this.connection = client({ name: 'tarscase' })
      .onRequest('session/request_permission', (context) =>
        this.requestPermission(context),
      )
      .onNotification('session/update', ({ params }) => {
        const update = params.update;
        if (params.sessionId !== this.sessionId) return;
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate))
          onTool(update);
        if (
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text'
        )
          onText(update.messageId || 'reply', update.content.text);
      })
      .connect(adapter);
  }
  get approval() {
    return this.pending.values().next().value?.view;
  }
  requestPermission({ params, signal }) {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (this.cancelled || signal.aborted || params.sessionId !== this.sessionId)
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
    });
  }
  answer(id, allow) {
    const pending = this.pending.get(id);
    if (!pending) throw Error('这项批准请求已结束。');
    pending.answer(allow);
  }
  async run(task, resume, prompt, permission, options) {
    const agent = this.connection.agent;
    try {
      const caps = await initialize(agent);
      if (this.cancelled) return 'cancelled';
      if (
        prompt.some((p) => p.type === 'image') &&
        !caps?.promptCapabilities?.image
      )
        throw Error('引擎不支持图片。');
      const params = { cwd: task.folder, mcpServers: [] };
      if (resume) {
        if (!caps?.sessionCapabilities?.resume)
          throw Error('引擎不支持恢复已有会话。');
        await agent.request('session/resume', {
          ...params,
          sessionId: task.id,
        });
        this.sessionId = task.id;
      } else {
        ({ sessionId: this.sessionId } = await agent.request(
          'session/new',
          params,
        ));
      }
      if (permission)
        await agent.request('session/set_mode', {
          sessionId: this.sessionId,
          modeId: permission,
        });
      if (this.cancelled) return 'cancelled';
      this.prompting = true;
      const result = await agent.request('session/prompt', {
        sessionId: this.sessionId,
        prompt,
        ...(options && { _meta: { tarscase: { modelOptions: options } } }),
      });
      return result.stopReason;
    } finally {
      this.prompting = false;
      for (const request of this.pending.values()) request.abort();
      this.connection.close();
    }
  }
  cancel() {
    this.cancelled = true;
    for (const request of this.pending.values()) request.abort();
    if (this.prompting)
      return this.connection.agent.notify('session/cancel', {
        sessionId: this.sessionId,
      });
  }
}
module.exports = { AcpTurn, modelCatalog };
