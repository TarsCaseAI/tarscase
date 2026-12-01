const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { agent, PROTOCOL_VERSION } = require('@agentclientprotocol/sdk');
const { AcpTurn } = require('../src/acp-client.cjs');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const captures = require('./fixtures/acp-captures.json');

test('reopened turns keep each command next to the reply that preceded it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-turn-order-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Workspace(root);
  let taskId;
  try {
    const runner = new Runner(store);
    taskId = store.createChat('Order', 'codex').id;
    store.db.prepare("INSERT INTO runs(id,task,prompt,state,started) VALUES('r',?,'test','running',0)").run(taskId);
    const write = runner.messageWriter('r');
    const tool = (id, status = 'in_progress') =>
      runner.recordTool('r', { toolCallId: id, kind: 'execute', status });
    write('reply', '');
    tool('initial');
    write('reply', '先');
    write('reply', '读🌟');
    tool('a');
    tool('b');
    write('reply', '再');
    tool('a', 'completed');
    write('reply', '验证');
    tool('c');
    write('last-note', '检查结束', 'commentary');
    write('final', '完成', 'final_answer');
    store.db.prepare("UPDATE runs SET state='done' WHERE id='r'").run();
  } finally {
    store.close();
  }
  const reopened = new Workspace(root);
  try {
    const [turn] = new Runner(reopened).timeline(taskId);
    assert.equal(turn.reply, '先读🌟\n\n再验证\n\n检查结束\n\n完成');
    assert.equal(turn.reply.slice(turn.finalReplyStart), '完成');
    assert.deepEqual(turn.tools.map(({ item, replyOffset }) => [item, replyOffset]), [
      ['initial', 0], ['a', '先读🌟'.length], ['b', '先读🌟'.length],
      ['c', '先读🌟\n\n再验证'.length],
    ]);
    assert.equal(turn.tools[1].status, 'completed');
  } finally {
    reopened.close();
  }
});

for (const engine of ['claude', 'codex'])
  test(
    engine +
      ' captured ACP updates preserve reply and tool status across a late replay',
    async () => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'tarscase-acp-replay-'),
      );
      const store = new Workspace(root);
      try {
        const runner = new Runner(store),
          task = store.createChat('Replay', engine);
        store.db
          .prepare(
            "INSERT INTO runs(id,task,prompt,state,started) VALUES('run',?,'test','running',0)",
          )
          .run(task.id);
        const chunks = [],
          states = [];
        const updates = captures[engine].updates;
        const peer = agent({ name: 'fixture' })
          .onRequest('initialize', () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {},
          }))
          .onRequest('session/new', () => ({ sessionId: task.id }))
          .onRequest('session/prompt', async ({ client }) => {
            let pending;
            for (const update of updates) {
              const notify = (update) =>
                client.notify('session/update', { sessionId: task.id, update });
              await notify(update);
              if (update.toolCallId === 'tool-2' && update.status === 'pending')
                pending = update;
              // Replay a recorded older update after the same call has advanced.
              if (
                pending &&
                update.toolCallId === pending.toolCallId &&
                update.status === 'in_progress'
              )
                await notify(pending);
            }
            return { stopReason: 'end_turn' };
          });
        const turn = new AcpTurn(
          peer,
          (_id, text) => chunks.push(text),
          (update) => {
            runner.recordTool('run', update);
            if (update.toolCallId === 'tool-2')
              states.push(
                runner
                  .timeline(task.id)[0]
                  .tools.find((t) => t.item === 'tool-2').status,
              );
          },
        );
        assert.equal(
          await turn.run(task, false, [{ type: 'text', text: 'replay' }]),
          'end_turn',
        );
        assert.equal(
          chunks.join(''),
          engine === 'claude'
            ? 'Now let me start with the first task - reading the test file.'
            : 'updated ',
        );
        assert.deepEqual(
          runner
            .timeline(task.id)[0]
            .tools.map((tool) => [tool.kind, tool.status]),
          [
            ['read', 'completed'],
            [engine === 'claude' ? 'execute' : 'edit', 'completed'],
          ],
        );
        if (engine === 'claude')
          assert.ok(
            !states
              .slice(states.indexOf('in_progress') + 1)
              .includes('pending'),
            'a late pending update reopened a running tool',
          );
      } finally {
        store.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
