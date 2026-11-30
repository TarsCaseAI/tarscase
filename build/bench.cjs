const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { randomUUID, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Workspace } = require('../src/workspace.cjs');
const { Runner } = require('../src/runner.cjs');
const { MachineClient } = require('../src/machines.cjs');
const { createDirectory } = require('../server/directory.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-bench-'));
async function measure() {
  const profile = path.join(root, 'profile'),
    store = new Workspace(profile);
  new Runner(store);
  const chat = store.createChat('长对话', 'claude');
  const insert = store.db.prepare(
    "INSERT INTO tasks(id,title,folder,state,created) VALUES(?,?,?,'open',?)",
  );
  const turn = store.db.prepare(
    "INSERT INTO runs(id,task,prompt,state,started,reply) VALUES(?,?,'prompt','done',?,?)",
  );
  store.db.exec('BEGIN');
  for (let i = 1; i < 10000; i++)
    insert.run(randomUUID(), 'Chat ' + i, profile, i);
  let last;
  for (let i = 0; i < 1000; i++) {
    last = randomUUID();
    turn.run(last, chat.id, i, 'answer '.repeat(1000));
  }
  store.setSetting('desktop.backgroundTask', chat.id);
  store.db.exec('COMMIT');
  fs.mkdirSync(path.join(profile, 'logs'));
  const fd = fs.openSync(path.join(profile, 'logs', last + '.log'), 'w');
  fs.ftruncateSync(fd, 64 * 1024 * 1024);
  fs.closeSync(fd);
  const server = createDirectory({
    file: ':memory:',
    verify: async () => ({ owner: 'github:123', expires: Infinity }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = new MachineClient({
    store,
    url: 'http://127.0.0.1:' + server.address().port,
    name: 'bench',
    key: randomBytes(32).toString('hex'),
    proof: () => ({
      owner: 'github:123',
      provider: 'github',
      credential: 'fixture',
    }),
  });
  let sent = 0,
    received = 0;
  const request = client.request.bind(client);
  client.request = async (route, method, body, ...args) => {
    sent += Buffer.byteLength(JSON.stringify(body ?? null));
    const result = await request(route, method, body, ...args);
    received += Buffer.byteLength(JSON.stringify(result));
    return result;
  };
  let traffic;
  try {
    await client.sync();
    traffic = { initialUploadBytes: sent, initialDownloadBytes: received };
    sent = received = 0;
    await client.sync();
    Object.assign(traffic, {
      idleUploadBytes: sent,
      idleDownloadBytes: received,
    });
  } finally {
    client.stop();
    await server.closeDirectory();
    store.close();
  }
  fs.writeFileSync(
    path.join(root, 'entry.cjs'),
    'require(' +
      JSON.stringify(
        path.resolve(__dirname, '../test/fixtures/background-desktop.cjs'),
      ) +
      ')',
  );
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ main: 'entry.cjs' }),
  );
  const env = {
    ...process.env,
    TARSCASE_PROFILE: profile,
    TARSCASE_TEST_ROOT: root,
    TARSCASE_TEST_MODE: 'bench',
    TARSCASE_BENCH_TASK: chat.id,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = require('electron');
  execFileSync(exe, [root], {
    env: { ...env, TARSCASE_TEST_SEED: '1' },
    timeout: 30000,
    windowsHide: true,
  });
  env.TARSCASE_BENCH_START = String(Date.now());
  execFileSync(exe, [root], { env, timeout: 70000, windowsHide: true });
  const result = JSON.parse(
    fs.readFileSync(path.join(root, 'bench.json'), 'utf8'),
  );
  console.log(
    JSON.stringify(
      { tasks: 10000, turns: 1000, logMiB: 64, ...result, ...traffic },
      null,
      2,
    ),
  );
}
measure()
  .catch((error) => {
    console.error(
      fs.existsSync(path.join(root, 'failure.txt'))
        ? fs.readFileSync(path.join(root, 'failure.txt'), 'utf8')
        : error,
    );
    process.exitCode = 1;
  })
  .finally(() =>
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
