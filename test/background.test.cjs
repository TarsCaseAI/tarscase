const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const cases = {
  tray: 'the idle main window hides to the tray, restores in place and quits from the menu',
  approve:
    'closing the desktop leaves the run alive and the reopened window answers the same approval once',
  finish:
    'work finishes without a desktop and the result reopens after the idle host exits',
  crash:
    'losing the task host keeps an uncertain run and its queue without replaying the command',
};
for (const [mode, title] of Object.entries(cases))
  test(title, { skip: process.platform !== 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-background-'));
    const fixture = path.join(__dirname, 'fixtures', 'background-desktop.cjs');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'tarscase-background-test', main: 'entry.cjs' }),
    );
    fs.writeFileSync(
      path.join(root, 'entry.cjs'),
      'require(' + JSON.stringify(fixture) + ')',
    );
    const env = {
      ...process.env,
      TARSCASE_PROFILE: path.join(root, 'profile'),
      TARSCASE_TEST_ROOT: root,
      TARSCASE_TEST_MODE: mode,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    // Persist the OS encryption key before testing an abrupt task-host exit.
    const seed = spawn(require('electron'), [root], {
      windowsHide: true,
      stdio: 'ignore',
      env: { ...env, TARSCASE_TEST_SEED: '1' },
    });
    assert.equal(
      await new Promise((resolve, reject) => {
        seed.once('error', reject);
        seed.once('exit', resolve);
      }),
      0,
    );
    let launches = 0;
    const launch = () =>
      spawn(require('electron'), [root], {
        windowsHide: true,
        stdio: 'ignore',
        env:
          ++launches > 1 && env.TARSCASE_TEST_PREVIOUS_ASAR
            ? {
                ...env,
                TARSCASE_TEST_APP_ASAR: env.TARSCASE_TEST_PREVIOUS_ASAR,
              }
            : env,
      });
    let host = launch();
    t.after(async () => {
      if (host.exitCode === null && !host.signalCode) host.kill();
      await delay(350);
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 200,
      });
    });
    async function until(check) {
      const deadline = Date.now() + 30000;
      while (!check()) {
        const error = path.join(root, 'failure.txt');
        if (fs.existsSync(error)) assert.fail(fs.readFileSync(error, 'utf8'));
        assert.ok(Date.now() < deadline, 'desktop transition timed out');
        await delay(50);
      }
    }
    await until(() => fs.existsSync(path.join(root, 'closed')));
    assert.equal(host.exitCode, null);
    if (mode === 'tray') {
      await delay(1500);
      fs.writeFileSync(path.join(root, 'tray-click'), '1');
      await until(() => fs.existsSync(path.join(root, 'verified')));
      await until(() => host.exitCode !== null && fs.existsSync(path.join(root, 'desktop-quit')));
      assert.equal(host.exitCode, 0);
      return;
    }
    if (mode === 'approve') {
      const owners = path.join(root, 'tray-owners');
      assert.ok(fs.existsSync(owners), 'The task host must register a Windows tray icon');
      assert.equal(fs.readFileSync(owners, 'utf8'), host.pid + '\n');
      fs.writeFileSync(path.join(root, 'tray-click'), '1');
    } else {
      if (mode === 'finish')
        fs.writeFileSync(path.join(root, 'continue-engine'), '1');
      else host.kill();
      await until(() => host.exitCode !== null || host.signalCode !== null);
      host = launch();
    }
    await until(() => fs.existsSync(path.join(root, 'verified')));
    assert.equal(fs.readFileSync(path.join(root, 'effects'), 'utf8'), 'once\n');
    await until(() => host.exitCode !== null);
    assert.equal(host.exitCode, 0);
  });
