const { randomUUID } = require('node:crypto');
const { codexTool, claudeTool } = require('./tool-events.cjs');

function turnEvents(client, sessionId, saveThread, control, onModel) {
  const seen = new Set();
  const lastProgress = new Map();
  let lastAssistantText;
  let updates = Promise.resolve();
  function notify(update) {
    if (!update) return;
    updates = updates.then(() =>
      client.notify('session/update', { sessionId, update }),
    );
    updates.catch(() => control.abort());
  }
  function sendText(id, text, phase) {
    if (typeof text !== 'string' || !text || seen.has(id)) return;
    seen.add(id);
    notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: id,
      content: { type: 'text', text },
      ...(phase && { _meta: { lody: { messagePhase: phase } } }),
    });
  }
  function sendPlan(entries) {
    if (!Array.isArray(entries)) return;
    notify({
      sessionUpdate: 'plan',
      entries: entries.filter(entry => typeof entry?.content === 'string').map(entry => ({
        content: entry.content,
        status: ['in_progress', 'completed'].includes(entry.status) ? entry.status : 'pending',
        priority: 'medium',
      })),
    });
  }
  function recordCodex(event) {
    if (event?.type === 'turn/plan/updated' && Array.isArray(event.params?.plan))
      sendPlan(event.params.plan.map(step => ({
        content: step?.step, status: step?.status === 'inProgress' ? 'in_progress' : step?.status,
      })));
    if (
      event?.type === 'tool.progress' &&
      event.id &&
      typeof event.detail === 'string'
    ) {
      const now = Date.now();
      if (now - (lastProgress.get(event.id) || 0) < 750) return;
      const line = event.detail.trimEnd().split(/\r?\n/).at(-1);
      if (!line) return;
      lastProgress.set(event.id, now);
      notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: event.id,
        status: 'in_progress',
        rawOutput: line.slice(-180),
      });
    }
    if (event?.type?.startsWith('item.')) {
      if (event.item?.type === 'todo_list' && Array.isArray(event.item.items))
        sendPlan(event.item.items.map(item => ({ content: item?.text, status: item?.completed ? 'completed' : 'pending' })));
      notify(codexTool(event.item, event.type.slice(5)));
    }
    if (event.type === 'thread.started') {
      onModel?.(event.model);
      saveThread(event.thread_id);
    }
    if (
      event?.type === 'item.completed' &&
      event.item?.type === 'agent_message'
    )
      sendText(event.item.id || randomUUID(), event.item.text, event.item.phase);
  }
  function recordClaude(event) {
    if (event.type === 'system' && event.subtype === 'init') onModel?.(event.model);
    else if (event.type === 'assistant' && !event.parent_tool_use_id) onModel?.(event.message?.model);
    if (event?.type === 'tool_progress' && event.tool_use_id)
      notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: event.tool_use_id,
        status: 'in_progress',
        ...(Number.isFinite(event.elapsed_time_seconds) && {
          rawOutput: '已运行 ' + Math.floor(event.elapsed_time_seconds) + ' 秒',
        }),
      });
    if (
      ['user', 'assistant'].includes(event?.type) &&
      Array.isArray(event.message?.content)
    ) {
      const isReply = event.type === 'assistant' && !event.parent_tool_use_id;
      const messageId = event.uuid || randomUUID();
      const sections = [];
      let pendingText = [];
      const flush = () => {
        if (!pendingText.length) return;
        const text = pendingText.join('\n\n');
        sendText(messageId + ':' + sections.length, text);
        sections.push(text);
        pendingText = [];
      };
      for (const block of event.message.content) {
        if (isReply && block.type === 'tool_use' && block.name === 'TodoWrite') sendPlan(block.input?.todos);
        if (isReply && block.type === 'text' && typeof block.text === 'string' && block.text)
          pendingText.push(block.text);
        const tool = claudeTool(block);
        if (tool) {
          flush();
          notify(tool);
        }
      }
      flush();
      if (sections.length) lastAssistantText = sections.join('\n\n');
    }
    if (event?.type === 'result') {
      if (event.is_error || (event.subtype && event.subtype !== 'success'))
        throw Error('引擎运行失败，请查看本机运行日志。');
      saveThread(event.session_id);
      if (event.result !== lastAssistantText) sendText('result', event.result);
    }
  }
  function record(event) {
    if (typeof event?.type !== 'string') return;
    if (event.type.startsWith('item.') || ['thread.started', 'tool.progress', 'turn/plan/updated'].includes(event.type))
      recordCodex(event);
    else recordClaude(event);
  }
  async function requestPermission(title, detail, cancelled, toolId) {
    await updates;
    const { outcome } = await client.request(
      'session/request_permission',
      {
        sessionId,
        toolCall: {
          toolCallId: toolId || randomUUID(),
          title,
          rawInput: detail,
          _meta: { tarscase: { standalone: !toolId } },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: '允许本次' },
          { optionId: 'deny', kind: 'reject_once', name: '拒绝' },
        ],
      },
      { cancellationSignal: AbortSignal.any([control.signal, cancelled]) },
    );
    return outcome.outcome === 'selected' && outcome.optionId === 'allow';
  }
  return { record, requestPermission, flushed: () => updates };
}

module.exports = { turnEvents };
