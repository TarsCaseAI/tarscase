const fs = require('fs'),
  path = require('path'),
  assert = require('assert/strict');
const { spawn } = require('child_process'),
  { setTimeout: delay } = require('timers/promises');
const root = fs.mkdtempSync(
    path.join(require('node:os').tmpdir(), 'tarscase-release-'),
  ),
  repo = path.resolve(__dirname, '..'),
  exe = require(require.resolve('electron', { paths: [repo] }));
fs.cpSync(path.join(repo, 'test', 'fixtures', 'packaged'), root, {
  recursive: true,
});
const service = require(
  path.join(repo, 'server', 'directory.cjs'),
).createDirectory({
  file: path.join(root, 'directory.sqlite'),
  verify: async () => ({ owner: 'github:123', expires: Infinity }),
});
(async () => {
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  const procs = [],
    marker = (name) => path.join(root, name);
  function launch(role) {
    const file = fs.openSync(marker(role + '.log'), 'a');
    const env = {
      ...process.env,
      QA_ROOT: root,
      QA_ROLE: role,
      QA_SRC: path.join(
        (role === 'B' && process.env.TARSCASE_PEER_ASAR) ||
          process.env.TARSCASE_TEST_APP_ASAR ||
          path.join(repo, 'dist/win-unpacked/resources/app.asar'),
        'src',
      ),
      QA_URL: 'http://127.0.0.1:' + service.address().port,
      TARSCASE_SYNC_URL: role === 'B' && process.env.TARSCASE_PEER_ASAR ? '' : 'http://127.0.0.1:' + service.address().port,
      TARSCASE_PROFILE: marker('profile-' + role),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const p = spawn(exe, [root], {
      env,
      stdio: ['ignore', file, file],
      windowsHide: true,
    });
    procs.push(p);
    fs.closeSync(file);
    return p;
  }
  async function until(check) {
    const end = Date.now() + 90000;
    while (!check()) {
      if (fs.existsSync(marker('failure')))
        throw Error(fs.readFileSync(marker('failure'), 'utf8'));
      if (Date.now() > end)
        throw Error('timeout: ' + fs.readdirSync(root).join(','));
      await delay(80);
    }
  }
  try {
    const b = launch('B');
    await until(() => fs.existsSync(marker('ready')));
    assert.equal(b.exitCode, null);
    const first = launch('A');
    await until(
      () => fs.existsSync(marker('closed')) && first.exitCode !== null,
    );
    assert.equal(first.exitCode, 0);
    const a = launch('A');
    await until(() => fs.existsSync(marker('verified')));
    await until(() => b.exitCode !== null && a.exitCode !== null);
    assert.equal(b.exitCode, 0);
    assert.equal(a.exitCode, 0);
    console.log(fs.readFileSync(marker('verified'), 'utf8'));
  } finally {
    for (const p of procs) if (p.exitCode === null && !p.signalCode) p.kill();
    await service.closeDirectory();
    if (fs.existsSync(marker('verified')))
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
    else console.error(root);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
