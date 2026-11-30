// Native messages become sparse ACP updates keyed by the engine's tool call id.
function codexTool(item, phase) {
  if (!item?.id) return;
  const types = {
    commandExecution: 'execute',
    command_execution: 'execute',
    fileChange: 'edit',
    file_change: 'edit',
    mcpToolCall: 'other',
    mcp_tool_call: 'other',
    dynamicToolCall: 'other',
    webSearch: 'search',
    web_search: 'search',
  };
  let kind = types[item.type];
  if (!kind) return;
  let title = item.tool || item.query || item.command;
  if (kind === 'edit')
    title = (item.changes || [])
      .map((change) => change.path)
      .filter(Boolean)
      .join('、');
  const action = item.commandActions?.[0];
  if (item.commandActions?.length === 1) {
    if (action.type === 'read') kind = 'read';
    if (['search', 'listFiles'].includes(action.type)) kind = 'search';
  }
  const exit = item.exitCode ?? item.exit_code;
  const failed =
    ['failed', 'declined'].includes(item.status) ||
    (exit != null && exit !== 0);
  return {
    sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
    toolCallId: item.id,
    kind,
    ...(title
      ? { title: String(title).slice(0, 500) }
      : phase === 'started'
        ? { title: kind === 'edit' ? '修改文件' : '调用工具' }
        : {}),
    status: failed
      ? 'failed'
      : phase === 'completed'
        ? 'completed'
        : 'in_progress',
    ...(exit != null && { rawOutput: '退出码 ' + exit }),
  };
}

function claudeTools(event) {
  if (event.type === 'tool_progress' && event.tool_use_id)
    return [
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: event.tool_use_id,
        status: 'in_progress',
        ...(Number.isFinite(event.elapsed_time_seconds) && {
          rawOutput: '已运行 ' + Math.floor(event.elapsed_time_seconds) + ' 秒',
        }),
      },
    ];
  if (
    !['assistant', 'user'].includes(event.type) ||
    !Array.isArray(event.message?.content)
  )
    return [];
  const updates = [];
  for (const block of event.message.content) {
    if (block.type === 'tool_use' && block.id) {
      const input = block.input || {};
      const kind =
        {
          Read: 'read',
          Edit: 'edit',
          Write: 'edit',
          MultiEdit: 'edit',
          Bash: 'execute',
          PowerShell: 'execute',
          Grep: 'search',
          Glob: 'search',
          WebSearch: 'search',
          WebFetch: 'fetch',
        }[block.name] || 'other';
      const detail =
        input.command ||
        input.file_path ||
        input.pattern ||
        input.query ||
        input.url;
      updates.push({
        sessionUpdate: 'tool_call',
        toolCallId: block.id,
        kind,
        title: String(detail || block.name || '调用工具').slice(0, 500),
        status: 'in_progress',
      });
    }
    if (block.type === 'tool_result' && block.tool_use_id)
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId: block.tool_use_id,
        status: block.is_error ? 'failed' : 'completed',
      });
  }
  return updates;
}
module.exports = { codexTool, claudeTools };
