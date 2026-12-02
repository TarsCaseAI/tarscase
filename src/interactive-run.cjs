// Translate native control messages at the engine side of the ACP connection.
class InteractiveRun {
  constructor(launch, stdin, record, requestPermission) {
    this.launch = launch;
    this.stdin = stdin;
    this.record = record;
    this.requestPermission = requestPermission;
    this.requests = new Map();
    this.fileChanges = new Map();
    this.completed = false;
  }
  send(message) {
    this.stdin.write(JSON.stringify(message) + '\n');
  }
  start() {
    if (this.launch.protocol === 'claude') return this.send(this.launch.input);
    this.send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'tarscase', version: '0.1.0' } },
    });
  }
  request(key, title, detail, reply, toolId) {
    this.dismiss(key);
    const controller = new AbortController();
    this.requests.set(key, controller);
    this.requestPermission(title, detail, controller.signal, toolId).then(
      (allow) => {
        if (controller.signal.aborted) return;
        this.requests.delete(key);
        reply(allow);
      },
      () => {
        if (controller.signal.aborted) return;
        this.requests.delete(key);
        reply(false);
      },
    );
  }
  dismiss(key) {
    this.requests.get(key)?.abort();
    this.requests.delete(key);
  }
  dispose() {
    for (const key of this.requests.keys()) this.dismiss(key);
  }
  complete() {
    this.completed = true;
    this.dispose();
    this.stdin.end();
  }
  receive(event) {
    if (this.completed) return;
    if (this.launch.protocol === 'claude') return this.claude(event);
    if (!event.method) return this.codexResponse(event);
    const { id, method, params } = event;
    if (id != null) return this.codexRequest(id, method, params);
    if (params?.threadId && params.threadId !== this.threadId) return;
    if (method === 'turn/plan/updated') this.record({ type: method, params });
    if (method === 'item/started' || method === 'item/completed')
      this.record({ type: method.replace('/', '.'), item: params.item });
    if (
      method === 'item/commandExecution/outputDelta' ||
      method === 'item/mcpToolCall/progress'
    )
      this.record({
        type: 'tool.progress',
        id: params.itemId,
        detail: params.delta || params.message,
      });
    if (method === 'serverRequest/resolved') this.dismiss(params.requestId);
    if (method === 'item/started' && params.item.type === 'fileChange')
      this.fileChanges.set(params.item.id, params.item.changes);
    if (method === 'item/completed') {
      this.fileChanges.delete(params.item.id);
      if (
        params.threadId === this.threadId &&
        params.item.type === 'agentMessage'
      )
        this.record({
          type: 'item.completed',
          item: { ...params.item, type: 'agent_message' },
        });
    }
    if (method === 'turn/completed' && params.threadId === this.threadId) {
      if (params.turn.status !== 'completed')
        throw Error(params.turn.error?.message || '本轮运行已中断。');
      this.complete();
    }
  }
  codexResponse({ id, result, error }) {
    if (error) throw Error(error.message || 'Codex 拒绝了请求。');
    const { thread, settings, input } = this.launch;
    if (id === 1) {
      this.send({ method: 'initialized' });
      this.send({
        id: 2,
        method: thread ? 'thread/resume' : 'thread/start',
        params: thread
          ? { ...settings, threadId: thread, excludeTurns: true }
          : settings,
      });
    } else if (id === 2) {
      const sandbox = {
        'read-only': 'readOnly',
        'workspace-write': 'workspaceWrite',
        'danger-full-access': 'dangerFullAccess',
      };
      const reviewer =
        result.approvalsReviewer === 'guardian_subagent'
          ? 'auto_review'
          : result.approvalsReviewer || 'user';
      if (
        result.sandbox?.type !== sandbox[settings.sandbox] ||
        result.approvalPolicy !== settings.approvalPolicy ||
        reviewer !== settings.approvalsReviewer
      )
        throw Error('当前 Codex 配置不支持所选权限模式。');
      this.threadId = result.thread.id;
      this.record({ type: 'thread.started', thread_id: this.threadId, ...(result.model && { model: result.model }) });
      this.send({
        id: 3,
        method: 'turn/start',
        params: { threadId: this.threadId, input, ...this.launch.turn },
      });
    }
  }
  codexRequest(id, method, params) {
    const reply = (result) => this.send({ id, result });
    const decision = (allow) =>
      reply({ decision: allow ? 'accept' : 'decline' });
    if (method === 'item/commandExecution/requestApproval') {
      const detail = [
        params.command,
        params.cwd,
        params.reason,
        params.networkApprovalContext &&
          JSON.stringify(params.networkApprovalContext),
      ]
        .filter(Boolean)
        .join('\n');
      this.request(id, '请求执行命令', detail, decision, params.itemId);
    } else if (method === 'item/fileChange/requestApproval') {
      const changes = this.fileChanges.get(params.itemId);
      const detail = [
        params.grantRoot,
        params.reason,
        changes && JSON.stringify(changes, null, 2),
      ]
        .filter(Boolean)
        .join('\n');
      this.request(
        id,
        '请求修改文件',
        detail || '允许本次文件修改',
        decision,
        params.itemId,
      );
    } else if (method === 'item/permissions/requestApproval') {
      this.request(
        id,
        '请求本轮使用额外权限',
        [params.reason, JSON.stringify(params.permissions, null, 2)]
          .filter(Boolean)
          .join('\n'),
        (allow) =>
          reply({
            permissions: allow ? params.permissions : {},
            scope: 'turn',
          }),
        params.itemId,
      );
    } else {
      this.send({
        id,
        error: { code: -32601, message: '此客户端不支持该请求。' },
      });
    }
  }
  claude(event) {
    if (event.type === 'system' && event.subtype === 'init') this.record(event);
    if (['assistant', 'user', 'tool_progress'].includes(event.type))
      this.record(event);
    if (event.type === 'control_cancel_request') {
      this.dismiss(event.request_id);
    } else if (event.type === 'control_request') {
      const key = event.request_id;
      const respond = (response) =>
        this.send({
          type: 'control_response',
          response: { request_id: key, ...response },
        });
      const { subtype, tool_name, input } = event.request;
      if (subtype !== 'can_use_tool')
        return respond({ subtype: 'error', error: '此客户端不支持该请求。' });
      this.request(
        key,
        '请求使用 ' + tool_name,
        JSON.stringify(input, null, 2),
        (allow) =>
          respond({
            subtype: 'success',
            response: allow
              ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: '用户拒绝了这项操作。' },
          }),
        event.request.tool_use_id,
      );
    } else if (event.type === 'result') {
      this.record(event);
      this.complete();
    } else if (
      event.type === 'system' &&
      event.subtype === 'init' &&
      event.permissionMode
    ) {
      const mode =
        event.permissionMode === 'default' ? 'manual' : event.permissionMode;
      if (mode !== this.launch.policy)
        throw Error('当前引擎不支持所选权限模式。');
    }
  }
}
module.exports = { InteractiveRun };
