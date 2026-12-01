const {
  agent,
  PROTOCOL_VERSION,
  RequestError,
} = require('@agentclientprotocol/sdk');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  invocation,
  readModelOptions,
  validatePermission,
} = require('./engines.cjs');
const { InteractiveRun } = require('./interactive-run.cjs');
const { modelCatalog } = require('./model-catalog.cjs');
const chatImages = require('./chat-images.cjs');
const { codexTool, claudeTool } = require('./tool-events.cjs');

const catalogMethod = '_tarscase/model_catalog';
const modes = [
  { id: 'default', name: '引擎受限默认权限' },
  { id: 'ask', name: '请求批准' },
  { id: 'auto', name: '替我批准' },
  { id: 'full', name: '完全访问' },
];
const nativeSessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function readPrompt(blocks, engine) {
  const text = [],
    images = [];
  for (const block of blocks) {
    if (block.type === 'text') text.push(block.text);
    else if (block.type === 'image' && engine !== 'deepseek')
      images.push(Buffer.from(block.data, 'base64'));
    else throw Error('当前引擎不支持这种消息内容。');
  }
  return { text: text.join('\n'), images };
}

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
  function record(event) {
    if (event?.type === 'thread.started' || (event?.type === 'system' && event.subtype === 'init'))
      onModel?.(event.model);
    else if (event?.type === 'assistant' && !event.parent_tool_use_id)
      onModel?.(event.message?.model);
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
    if (event?.type?.startsWith('item.'))
      notify(codexTool(event.item, event.type.slice(5)));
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
    if (event?.type === 'thread.started') saveThread(event.thread_id);
    if (
      event?.type === 'item.completed' &&
      event.item?.type === 'agent_message'
    )
      sendText(event.item.id || randomUUID(), event.item.text, event.item.phase);
    if (event?.type === 'result') {
      if (event.is_error || (event.subtype && event.subtype !== 'success'))
        throw Error('引擎运行失败，请查看本机运行日志。');
      saveThread(event.session_id);
      if (event.result !== lastAssistantText) sendText('result', event.result);
    }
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

function terminate(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  if (process.platform === 'win32') {
    try {
      execFileSync(
        path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 15000, stdio: 'ignore' },
      );
      return;
    } catch {
      /* The process may already be exiting. */
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
      return;
    } catch {}
  }
  child.kill();
}

function runNative({
  command,
  task,
  launch,
  fd,
  onSpawn,
  record,
  requestPermission,
  signal,
}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const launchCommand = require('./process-guard.cjs').guarded(
      command.file,
      [...(command.prefix || []), ...launch.args],
      command.guard,
    );
    const child = spawn(launchCommand.file, launchCommand.args, {
      cwd: task.folder,
      env: command.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', fd ?? 'ignore'],
    });
    const native =
      launch.protocol &&
      new InteractiveRun(launch, child.stdin, record, requestPermission);
    let failure;
    const stop = () =>
      command.guard && process.platform === 'win32'
        ? child.kill()
        : terminate(child);
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {}); // Process exit reports a closed input pipe.
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code, reason) => {
      native?.dispose();
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return resolve('cancelled');
      if (failure) return reject(failure);
      if (code !== 0 || (native && !native.completed))
        return reject(Error('引擎在本轮完成前退出：' + (reason || code)));
      resolve('end_turn');
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      try {
        if (fd != null) fs.writeSync(fd, line + '\n');
        if (failure || signal.aborted) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (native) native.receive(event);
        else record(event);
      } catch (error) {
        failure = error;
        stop();
      }
    });
    try {
      if (child.pid) onSpawn?.(child.pid);
      if (native) native.start();
      else child.stdin.end(launch.input);
    } catch (error) {
      failure = error;
      stop();
    }
  });
}

// One task-bound adapter owns the native resume token. The ACP session id is
// the stable workspace task id, including for tasks saved before ACP existed.
function createEngineAgent({
  command,
  task,
  thread = null,
  fd,
  onSpawn,
  onThread,
  onModel,
}) {
  let opened = false,
    active,
    permission = null;
  function session(params) {
    if (!opened || params.sessionId !== task.id) throw Error('未知 ACP 会话。');
  }
  function open(params) {
    if (opened || params.cwd !== task.folder || params.mcpServers?.length)
      throw Error('无效的 ACP 工作区。');
    opened = true;
    return { modes: { currentModeId: 'default', availableModes: modes } };
  }
  function saveThread(value) {
    // The underlying Codex and Claude CLIs accept UUIDs for native resume.
    if (typeof value !== 'string' || !nativeSessionId.test(value)) return;
    if (thread && value !== thread) throw Error('引擎返回了其他会话。');
    if (thread !== value) onThread?.(value);
    thread = value;
  }
  async function prompt({ params, client, signal }) {
    session(params);
    if (active) throw Error('当前 ACP 会话正在运行。');
    const control = new AbortController();
    active = control;
    const cancellation = AbortSignal.any([signal, control.signal]);
    let imageDir;
    try {
      const { text, images } = readPrompt(params.prompt, task.engine);
      let files = [];
      if (images.length) {
        imageDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'tarscase-acp-images-'),
        );
        files = chatImages.save(imageDir, randomUUID(), images);
      }
      const selection = readModelOptions(params._meta?.tarscase?.modelOptions);
      const launch = invocation(
        command,
        task,
        thread,
        files,
        text,
        permission,
        selection,
      );
      const events = turnEvents(client, task.id, saveThread, control, onModel);
      try {
        const stopReason = await runNative({
          command,
          task,
          launch,
          fd,
          onSpawn,
          ...events,
          signal: cancellation,
        });
        return { stopReason };
      } finally {
        await events.flushed();
      }
    } finally {
      active = null;
      if (imageDir)
        fs.rmSync(imageDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return agent({ name: 'tarscase-' + task.engine })
    .onRequest('initialize', () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        promptCapabilities: { image: task.engine !== 'deepseek' },
        sessionCapabilities: { resume: {} },
        _meta: { tarscase: { modelCatalog: true } },
      },
    }))
    .onRequest(
      catalogMethod,
      (params) => params,
      () => modelCatalog(command, task.folder),
    )
    .onRequest('session/new', ({ params }) => {
      if (thread) throw Error('已有任务需要恢复原会话。');
      return { sessionId: task.id, ...open(params) };
    })
    .onRequest('session/resume', ({ params }) => {
      if (!thread || params.sessionId !== task.id)
        throw Error('找不到要继续的会话。');
      return open(params);
    })
    .onRequest('session/set_mode', ({ params }) => {
      session(params);
      const mode = params.modeId === 'default' ? null : params.modeId;
      validatePermission(mode);
      permission = mode;
      return {};
    })
    .onRequest('session/prompt', async (context) => {
      try {
        return await prompt(context);
      } catch (error) {
        throw new RequestError(-32603, error.message);
      }
    })
    .onNotification('session/cancel', ({ params }) => {
      session(params);
      active?.abort();
    });
}
module.exports = { createEngineAgent, catalogMethod };
