const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { app, safeStorage } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const src = process.env.QA_SRC,
  root = process.env.QA_ROOT,
  role = process.env.QA_ROLE;
const file = (n) => path.join(root, n),
  mark = (name, value = '1') => fs.writeFileSync(file(name), value);
const { Accounts } = require(path.join(src, 'accounts.cjs'));
const { Workspace } = require(path.join(src, 'workspace.cjs'));
Accounts.prototype.verify = async function () {};
if (!process.send && role === 'B') {
  const { MachineClient } = require(path.join(src, 'machines.cjs'));
  const start = MachineClient.prototype.start;
  MachineClient.prototype.start = function () {
    start.call(this);
    this.inFlight
      ?.then(() => {
        this.retryAt = Date.now() + 60000;
        this.lastWake = -Infinity;
        require('electron').powerMonitor.emit('resume');
        if (!this.retryAt) mark('wake-verified');
      })
      .catch(() => {});
  };
}
const engines = require(path.join(src, 'engines.cjs')),
  profile = engines.profile;
engines.profile = (s, id) => ({ ...profile(s, id), ready: id === 'claude' });
engines.command = () => ({
  file: process.execPath,
  prefix: [file('engine.cjs')],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
if (!process.send && role === 'A' && !fs.existsSync(file('closed'))) {
  const cls = require(path.join(src, 'machines.cjs')).MachineClient,
    original = cls.prototype.request;
  cls.prototype.request = async function (route, method, body, ...args) {
    if (fs.existsSync(file('submitted')) && method !== 'DELETE')
      throw Error('QA disconnected');
    const response = await original.call(this, route, method, body, ...args);
    if (route === '/v1/jobs' && method === 'POST') {
      mark('submitted', body.id);
      throw Error('QA lost response');
    }
    return response;
  };
}
if (!process.send && role === 'A') {
  const { Runner } = require(path.join(src, 'runner.cjs')),
    submit = Runner.prototype.submit;
  Runner.prototype.submit = function (...args) {
    const result = submit.apply(this, args);
    if (
      args[1] === 'local composer receipt' &&
      !fs.existsSync(file('local-lost'))
    ) {
      mark('local-lost', args[3]);
      throw Error('lost local reply');
    }
    return result;
  };
}
if (!process.send)
  app.whenReady().then(() => {
    const s = new Workspace(process.env.TARSCASE_PROFILE);
    if (!s.getSetting('oauth.session'))
      s.setSetting(
        'oauth.session',
        safeStorage
          .encryptString(
            JSON.stringify({
              account: { provider: 'github', id: '123', name: 'QA' },
              token: 'test',
            }),
          )
          .toString('base64'),
      );
    if (role === 'A' && !s.projects().length) {
      const repo = file('git-project');
      fs.mkdirSync(repo, { recursive: true });
      const git = (...args) =>
        require('node:child_process').execFileSync(
          'git',
          ['-C', repo, ...args],
          { stdio: 'ignore', windowsHide: true },
        );
      git('init', '-b', 'main');
      git('config', 'user.name', 'QA');
      git('config', 'user.email', 'qa@example.invalid');
      git('commit', '--allow-empty', '-m', 'base');
      s.openProject(repo);
    }
    s.close();
  });
app.on('browser-window-created', (_, win) =>
  win.webContents.once('did-finish-load', async () => {
    const js = (code) => win.webContents.executeJavaScript(code);
    let phase = 'start';
    const wait = async (name, op) => {
      phase = name;
      for (let i = 0; i < 600; i++) {
        if (await op()) return;
        await delay(120);
      }
      throw Error('timeout ' + phase);
    };
    try {
      await wait('account', () => js("!$('continueAccount').hidden"));
      await js("$('continueAccount').click()");
      await wait('workspace', () => js("!busy && !$('workspaceMain').hidden"));
      if (
        await js(
          "!!document.querySelector('#firstEngineHint') && $('engineSettings').open",
        )
      ) {
        const names = await js(
          "Array.from($('profileEngine').querySelectorAll('button'), b => b.textContent)",
        );
        assert.deepEqual(names, ['Codex', 'Claude', 'DeepSeek']);
        await js("$('dismissEngine').click()");
      }
      await js("$('manageMachines').click()");
      await wait('settings', () => js("$('machineSettings').open"));
      if (role === 'A' && fs.existsSync(file('closed'))) {
        await wait('receipt', async () => {
          await js('machineBrowser.refresh(true)');
          return js("$('remoteOutbox').textContent.includes('已接收')");
        });
        await js("$('remoteOutbox').querySelector('button').click()");
        await wait('remote result', async () => {
          await js('timelineView.refresh()');
          return js(
            "$('conversationTurns').textContent.includes('QA task completed')",
          );
        });
        assert.equal(fs.readFileSync(file('effects'), 'utf8'), 'once');
        const history = await js('api.machineDirectory().then(r=>r.outbox)');
        assert.deepEqual(
          history.map((r) => r.id),
          [fs.readFileSync(file('submitted'), 'utf8')],
        );
        await js("$('newTask').click()");
        await wait('new local chat', () => js('!busy && !task && !remoteView'));
        const compose = () =>
          js(
            "$('runEngine').value='claude';engineSettings.modelLabel();$('prompt').value='local composer receipt';controls();$('composer').requestSubmit()",
          );
        await compose();
        await wait('lost local reply', () =>
          js("!busy && $('error').textContent.includes('lost local reply')"),
        );
        await compose();
        await wait('recovered local chat', () =>
          js("!busy && !!task && task.title==='local composer receipt'"),
        );
        assert.equal(
          await js('api.history(task.id).then(rows=>rows[0].id)'),
          fs.readFileSync(file('local-lost'), 'utf8'),
        );
        await compose();
        await wait('intentional duplicate', () =>
          js('!busy && api.history(task.id).then(rows=>rows.length===2)'),
        );
        await wait('second local result', () =>
          js(
            "api.output(task.id).then(o=>o.run.state==='done' && !o.pending.length)",
          ),
        );
        assert.equal(fs.readFileSync(file('local-effects'), 'utf8'), '11');
        phase = 'packaged Git worker';
        assert.equal(typeof (await js('api.storageUsage()')).trees, 'number');
        const gitTask = await js(
          "api.projects().then(p=>api.create(p[0].id,'review task','main','claude'))",
        );
        fs.writeFileSync(path.join(gitTask.folder, 'test.txt'), 'reviewed');
        const tid = JSON.stringify(gitTask.id);
        const review = await js(
          'api.previewReview(' +
            tid +
            ",'all').then(plan=>api.review(" +
            tid +
            ',plan))',
        );
        assert.match(review.diff, /reviewed/);
        await js('api.merge(' + tid + ')');
        assert.equal(
          fs.readFileSync(file('git-project/test.txt'), 'utf8'),
          'reviewed',
        );
        mark(
          'verified',
          'Remote and local lost replies recovered. Explicit repeat ran twice. Packaged Git review and merge verified.',
        );
        win.close();
        return;
      }
      await js(
        "$('deviceName').value=" +
          JSON.stringify(role) +
          "; $('deviceUrl').value=" +
          JSON.stringify(process.env.QA_URL) +
          "; $('acceptJobs').checked=" +
          String(role === 'B') +
          "; $('saveDevice').click()",
      );
      await wait('saved', () =>
        js("$('deviceStatus').textContent.includes('已连接设备目录')"),
      );
      if (role === 'B') {
        await wait('resume notification', () =>
          fs.existsSync(file('wake-verified')),
        );
        mark('ready');
        await wait('remote run verified', () =>
          fs.existsSync(file('verified')),
        );
        win.close();
        return;
      }
      await wait('new task button', () =>
        js(
          "!![...$('deviceList').querySelectorAll('button')].find(b=>b.textContent==='新建任务')",
        ),
      );
      await js(
        "[...$('deviceList').querySelectorAll('button')].find(b=>b.textContent==='新建任务').click()",
      );
      await wait('composer', () => js("$('remoteDialog').open && !busy"));
      await js(
        "$('remotePrompt').value='QA recovery';$('remoteEngine').value='claude';$('sendRemote').click()",
      );
      await wait('durable message', () =>
        js("$('dispatchStatus').textContent.includes('已保存在本机')"),
      );
      assert.equal(
        await js('api.machineDirectory().then(s=>s.outbox[0].state)'),
        'unconfirmed',
      );
      app.once('will-quit', () => mark('closed'));
      win.close();
    } catch (e) {
      mark(
        'failure',
        role +
          ' ' +
          phase +
          ' ' +
          e.stack +
          ' ' +
          (await js(
            "JSON.stringify(['deviceStatus','dispatchStatus','remoteOutbox','timelineStatus','error'].map(id=>[id,$(id)?.textContent]))",
          ).catch(() => '')),
      );
      app.exit(1);
    }
  }),
);
require(path.join(src, 'main.cjs'));
