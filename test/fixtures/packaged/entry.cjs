const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { app, safeStorage } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const src = process.env.QA_SRC,
  root = process.env.QA_ROOT,
  role = process.env.QA_ROLE;
const legacyPeer = role === 'B' && !!process.env.TARSCASE_PEER_ASAR;
const file = (n) => path.join(root, n),
  mark = (name, value = '1') => fs.writeFileSync(file(name), value);
const { Accounts } = require(path.join(src, 'accounts.cjs'));
const { Workspace } = require(path.join(src, 'workspace.cjs'));
if (role === 'A') {
  require(path.join(src, 'codex-login.cjs')).CodexLogin.prototype.status = async () => ({ method: 'ChatGPT', local: true });
  require(path.join(src, 'model-catalog.cjs')).endpointCatalog = async ({ baseUrl, key }) => {
    assert.equal(baseUrl, 'https://qa.example/v1');
    assert.equal(key, 'qa-only');
    return { model: 'qa-saved', models: [{ id: 'qa-saved' }] };
  };
  require(path.join(src, 'model-catalog.cjs')).codexUsage = async () => ({
    account: 'chatgpt', limits: [{ name: 'QA Codex', windows: [{ used: 94, minutes: 10080, resetsAt: Date.now() + 3600000 }] }],
  });
  if (!process.send) require('electron').shell.openExternal = async url => mark('forecast-link', url);
}
require(path.join(src, 'acp-client.cjs')).modelCatalog = async () => ({
  model: 'qa-base', effort: 'high', models: ['qa-base', 'qa-pro'].map(id => ({
    id, name: id, efforts: ['low','high','ultra'], defaultEffort: 'high', fastTier: 'priority',
  })),
});
Accounts.prototype.verify = async function () {};
if (!process.send && role === 'A') {
  Accounts.prototype.githubToken = async function (_clientId, attempt) {
    attempt.code = 'QA-1234';
    this.changed();
    while (!fs.existsSync(file('authorize-login')))
      await delay(30, undefined, { signal: attempt.controller.signal });
    return { access_token: 'test' };
  };
  Accounts.prototype.identity = async function (provider) {
    const id = fs.readFileSync(file('login-account'), 'utf8');
    return { provider, id, name: 'QA ' + id };
  };
}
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
engines.claudeSignedIn = async () => true;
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
    if ((role === 'A' || !process.env.TARSCASE_PEER_ASAR) && !s.projects().length) {
      const repo = file(role === 'A' ? 'git-project' : 'peer-project');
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
      if (role === 'B') git('branch', 'feature/remote-start');
      s.openProject(repo);
    }
    s.close();
  });
let primaryWindow = null, copiedLink, releaseUrl, updateChecks = 0;
if (process.send && role === 'A') {
  const { clipboard, net, shell } = require('electron');
  clipboard.writeText = text => { copiedLink = text; };
  Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
  const fetch = net.fetch.bind(net);
  net.fetch = (url, options) => {
    if (url === 'https://codex-resets.com/api/v1/status') {
      assert.equal(options.credentials, 'omit');
      return Promise.resolve(Response.json({ data: { scheduled_reset: {
        status: 'scheduled', announced_at: new Date().toISOString(), scheduled_for: '2099-12-02T00:00:00Z',
        text: 'QA scheduled reset', source: { author: 'example', url: 'https://example.org/reset' },
      } } }));
    }
    if (url !== 'https://api.github.com/repos/TarsCaseAI/tarscase/releases/latest') return fetch(url, options);
    updateChecks++;
    return Promise.resolve(Response.json({
      tag_name: 'v999.0.1', draft: false, prerelease: false,
      assets: [{ name: 'tarscase-999.0.1-x64-setup.exe', state: 'uploaded' }],
    }));
  };
  shell.openExternal = async url => { releaseUrl = url; };
}
app.on('browser-window-created', (_, win) =>
  win.webContents.once('did-finish-load', async () => {
    if (primaryWindow) return;
    primaryWindow = win;
    const js = (code) => win.webContents.executeJavaScript(code);
    let phase = 'start';
    const gitVisibility = () => js("[$('toggleGit').checkVisibility(), $('gitPanel').checkVisibility()]");
    const wait = async (name, op) => {
      phase = name;
      for (let i = 0; i < 600; i++) {
        if (await op()) return;
        await delay(120);
      }
      throw Error('timeout ' + phase);
    };
    try {
      if (role === 'A') {
        await wait('automatic update notice', () => js("$('aboutDialog').open"));
        assert.match(await js("$('appUpdateMessage').innerText"), /999\.0\.1/);
        await js("$('closeAbout').click()");
      }
      await wait('saved sign-in resolved', () => js("!$('workspaceMain').hidden || $('continueAccount')?.checkVisibility()"));
      if (legacyPeer && await js("$('continueAccount')?.checkVisibility()"))
        await js("$('continueAccount').click()");
      else
        assert.ok(await js("!$('workspaceMain').hidden && $('loginScreen').hidden"), 'a saved sign-in opens the workbench automatically');
      await wait('workspace', () => js("!busy && !$('workspaceMain').hidden"));
      if (role === 'A')
        await wait('automatically registered before opening settings', () =>
          js("api.machineDirectory().then(s => s.devices.some(d => d.id === s.localId && d.online))"));
      if (!legacyPeer) {
        assert.equal(await js("$('engineSettings').open"), false);
        if (!fs.existsSync(file('closed'))) {
          assert.deepEqual(await gitVisibility(), [false, false], 'ordinary new conversation');
          await js("$('prompt').value='configure first message'; controls(); $('composer').requestSubmit()");
          await wait('first message requests an engine', () => js("!busy && $('engineSettings').open"));
          assert.equal(await js("$('prompt').value"), 'configure first message');
        }
      }
      if (
        await js(
          "$('engineSettings')?.open && $('dismissEngine')?.textContent === '稍后配置'",
        )
      ) {
        const names = await js(
          "Array.from($('profileEngine').querySelectorAll('button'), b => b.textContent)",
        );
        if (legacyPeer) assert.ok(names.includes('Claude'));
        else {
          assert.deepEqual(names, ['Codex', 'Claude', 'DeepSeek', 'Kimi']);
          if (role === 'A') {
            await wait('bound Codex account', () => js("$('newCodexConnection').checkVisibility()"));
            assert.ok(await js("!$('connectChatGPT').checkVisibility() && !$('codexKey').checkVisibility()"));
            await js("$('newCodexConnection').click(); $('codexMethod').value='key'; $('codexMethod').dispatchEvent(new Event('change'))");
            assert.ok(await js("$('codexBaseUrl').checkVisibility() && !$('codexKey').checkVisibility()"));
            await js("$('codexNext').click()");
            assert.ok(await js("$('codexKey').checkVisibility()"));
          }
          await js("$('profileEngine').querySelector('[data-engine=kimi]').click()");
          assert.ok(await js("$('startProviderLogin').checkVisibility() && $('startProviderLogin').textContent==='登录 Kimi Code' && !$('engineKey').checkVisibility() && !$('engineFile').checkVisibility()"));
          await js("$('profileEngine').querySelector('[data-engine=claude]').click()");
          assert.ok(await js("$('startProviderLogin').checkVisibility() && !$('engineKey').checkVisibility()"));
          await js("$('claudeMethod').value='key'; $('claudeMethod').dispatchEvent(new Event('change'))");
          assert.ok(await js("!$('startProviderLogin').checkVisibility() && $('engineKey').checkVisibility()"));
          await js("$('profileEngine').querySelector('[data-engine=deepseek]').click()");
          assert.ok(await js("$('engineKey').checkVisibility() && !$('deepseekEndpoint').checkVisibility() && !$('engineFile').checkVisibility()"));
          assert.equal(await js("$('engineKeyLabel').textContent"), 'DeepSeek API Key');
        }
        await js("$('dismissEngine').click()");
        if (!legacyPeer) await js("$('prompt').value=''; $('prompt').dispatchEvent(new Event('input'))");
      }
      if (role === 'A') {
        const originalEngine = await js("$('runEngine').value");
        await js("$('runEngine').value='codex'; $('runEngine').dispatchEvent(new Event('change')); $('codexUsageButton').click()");
        await wait('subscription quota', () => js("$('quotaWindows').innerText.includes('已使用 94%')"));
        assert.match(await js("$('quotaWindows').innerText"), /本周/);
        await js("$('openResetForecast').click()");
        await wait('scheduled reset details', () => js("$('resetForecast').open && $('forecastDetails').innerText.includes('QA scheduled reset')"));
        assert.match(await js("$('forecastDetails').innerText"), /已安排重置/);
        await js("$('forecastDetails').querySelector('button').click()");
        await wait('forecast source', () => fs.existsSync(file('forecast-link')) &&
          fs.readFileSync(file('forecast-link'), 'utf8') === 'https://example.org/reset');
        await js("$('closeForecast').click(); $('runEngine').value='claude'; $('runEngine').dispatchEvent(new Event('change'))");
        assert.equal(await js("$('codexUsageButton').hidden"), true);
        await js("$('runEngine').value=" + JSON.stringify(originalEngine) + "; $('runEngine').dispatchEvent(new Event('change'))");
        await js("$('accountMenu').click()");
        assert.equal(await js("$('accountTitle').textContent"), '账号设置');
        assert.match(await js("$('accountSummary').textContent"), /QA/);
        assert.equal(await js("$('accountProvider').innerText"), 'GitHub 登录');
        await js("$('accountAbout').click()");
        await wait('installed version', () => js("$('appVersion').innerText").then(v => v === app.getVersion()));
        await js("$('checkAppUpdate').click()");
        await wait('manual update check', async () => updateChecks === 2 && await js("!$('checkAppUpdate').disabled"));
        await js("$('openAppRelease').click()");
        await wait('official download page', () => releaseUrl === 'https://github.com/TarsCaseAI/tarscase/releases/tag/v999.0.1');
        await js("$('closeAbout').click()");
        assert.equal(await js("$('accountDialog').open"), true);
        if (fs.existsSync(file('closed'))) {
          assert.equal(await js("$('themeSelect').value"), 'dark');
        } else {
          await js(
            "$('themeSelect').value='dark'; $('themeSelect').dispatchEvent(new Event('change'))",
          );
          await wait('saved theme', () =>
            js("api.getTheme().then(theme => theme === 'dark')"),
          );
        }
        await js("$('accountMachines').click()");
      } else {
        await js("$('machineMenuButton')?.click()");
        assert.ok(await js("$('manageMachines').checkVisibility()"));
        await js("$('manageMachines').click()");
      }
      await wait('settings', () => js("$('machineSettings').open"));
      if (role === 'A') {
        await js("$('machineEngines').click()");
        await wait('machine engine settings', () => js("$('engineSettings').open && $('engineSettingsTitle').textContent==='本机引擎配置'"));
        await js("$('dismissEngine').click()");
      }
      if (role === 'A' && fs.existsSync(file('closed'))) {
        assert.equal(await js("$('prompt').value"), 'draft after restart');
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
        if (!process.env.TARSCASE_PEER_ASAR) {
          await wait('read-only remote worktree', () => js("$('workingFiles').textContent.includes('peer.txt') && $('gitScope').textContent.includes('B')"));
          assert.deepEqual(await gitVisibility(), [true, true], 'explicit remote worktree');
          assert.match(await js("$('gitUpstream').textContent"), /feature\/remote-start/);
          assert.ok(await js("!$('pushBranch').checkVisibility() && !$('gitWrite').checkVisibility() && !$('showHistory').checkVisibility() && !$('workingFiles').querySelector('[data-index-action]')"));
          await js("$('workingFiles').querySelector('.git-file-name').click()");
          await wait('on-demand remote patch', () => js("$('previewPatch').textContent.includes('+remote file')"));
          await js("$('closePreview').click()");
          mark('request-offline');
          await wait('offline composer', async () => {
            await js('machineBrowser.refresh(true)');
            return js("$('dispatchStatus').textContent.includes('离线') && !$('prompt').readOnly");
          });
          const offlineTarget = await js('api.navigation(false, true).then(n => n.newChatTarget)');
          assert.equal(offlineTarget.device.online, false);
          assert.equal(offlineTarget.group.id, await js('remoteView.group.id'));
          assert.ok(await js("$('conversationTurns').textContent.includes('QA task completed')"));
          await js("$('prompt').value='continue after reconnect';controls();$('composer').requestSubmit()");
          assert.ok(await js("$('run').disabled && $('prompt').value==='continue after reconnect'"));
          mark('request-online');
          await wait('online composer', async () => {
            await js('machineBrowser.refresh(true)');
            return js("!$('run').disabled && $('prompt').value==='continue after reconnect'");
          });
          const originalTask = await js('remoteView.task');
          await js("$('composer').requestSubmit()");
          await wait('continuation on original machine', async () => {
            await js('timelineView.refresh()');
            return js("$('conversationTurns').textContent.includes('continue after reconnect') && !$('prompt').value");
          });
          assert.equal(await js('remoteView.task'), originalTask);
          assert.equal(fs.readFileSync(file('effects'), 'utf8'), 'onceonce');
        }
        const lastRemote = await js('({ device: remoteView.device, project: remoteView.group.id })');
        await js("$('newTask').click()");
        await wait('new chat after an accepted remote start', () => js('!busy && !task && !remoteView?.task'));
        assert.deepEqual(await js('remoteView && ({ device: remoteView.device, project: remoteView.group.id })'), lastRemote);
        assert.deepEqual(await gitVisibility(), [false, false], 'remembered remote destination');
        assert.equal(await js("$('prompt').value"), 'draft after restart');
        const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
        win.webContents.reload();
        await reloaded;
        await wait('remote landing after reopening the workspace', () => js('!busy && !!remoteView && !remoteView.task'));
        assert.deepEqual(await js('({ device: remoteView.device, project: remoteView.group.id })'), lastRemote);
        assert.equal(await js("$('prompt').value"), 'draft after restart');
        await js("$('composerDevice').click(); [...$('sidebarMenu').querySelectorAll('button')].find(b => b.textContent.endsWith(' · 本机')).click()");
        await wait('new local chat', () => js('!busy && !task && !remoteView'));
        assert.equal(await js("$('prompt').value"), 'draft after restart');
        const compose = () =>
          js(
            "$('runEngine').value='claude';engineSettings.modelLabel();$('prompt').value='local composer receipt';$('prompt').dispatchEvent(new Event('input'));$('composer').requestSubmit()",
          );
        await compose();
        await wait('lost local reply', () =>
          js("!busy && $('error').textContent.includes('lost local reply')"),
        );
        await compose();
        await wait('recovered local chat', () =>
          js("!busy && !!task && task.title==='local composer receipt'"),
        );
        assert.deepEqual(await gitVisibility(), [false, false], 'ordinary existing conversation');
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
        await js("$('accountMenu').click(); $('accountEngine').click()");
        await wait('default engine settings', () => js("$('engineSettings').open && $('engineSettingsTitle').textContent==='新对话默认引擎' && $('accountDialog').ariaBusy!=='true'"));
        await js(
          "$('profileEngine').querySelector('[data-engine=deepseek]').click()",
        );
        await js(
          "$('deepseekService').value='custom'; $('deepseekService').dispatchEvent(new Event('change')); $('deepseekEndpoint').value='https://qa.example/v1'; $('engineKey').value='qa-only'; $('saveEngine').click()",
        );
        await wait('saved default engine', () =>
          js("api.initialEngine().then(e => e.preferred === 'deepseek')"),
        );
        await wait('saved key action', () => js("$('removeEngineKey')?.checkVisibility() && !$('saveEngine').disabled"));
        await js("$('removeEngineKey').click()");
        await wait('removed only the saved key', () => js("api.engineProfiles().then(ps => ps.some(p => p.id==='deepseek' && !p.hasKey && p.model==='qa-saved'))"));
        await wait('key removal finished', () => js("!$('saveEngine').disabled && $('removeEngineKey').hidden"));
        assert.equal(await js("$('deepseekEndpoint').value"), 'https://qa.example/v1');
        await js("$('engineKey').value='qa-only'; $('saveEngine').click()");
        await wait('replacement key saved', () => js("!$('saveEngine').disabled && api.engineProfiles().then(ps => ps.some(p => p.id==='deepseek' && p.hasKey))"));
        assert.equal(await js("$('runEngine').value"), 'claude');
        await js("$('dismissEngine').click()");
        assert.equal(await js("$('accountDialog').open"), true);
        assert.match(await js("$('accountEngine').innerText"), /DeepSeek/);
        await js("$('closeAccount').click(); $('newTask').click()");
        await wait('new chat uses default', () =>
          js("!task && $('runEngine').value === 'deepseek'"),
        );
        phase = 'packaged Git worker';
        assert.equal(typeof (await js('api.storageUsage()')).trees, 'number');
        const gitTask = await js(
          "api.projects().then(p=>api.create(p[0].id,'review task','main','claude'))",
        );
        const tid = JSON.stringify(gitTask.id);
        const runGit = (cwd, ...args) => require('node:child_process').execFileSync('git', ['-C', cwd, ...args], {
          encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        const bare = file('qa-remote.git');
        runGit(gitTask.folder, 'init', '--bare', bare);
        runGit(gitTask.folder, 'remote', 'add', 'qa', bare);
        const note = path.join(gitTask.folder, 'note.txt');
        fs.writeFileSync(note, 'from the Git panel');
        await js('listTasks(' + tid + ', ' + JSON.stringify(gitTask.project) + ')');
        assert.deepEqual(await gitVisibility(), [true, true], 'explicit local worktree');
        await js("$('closeGit').click()");
        assert.deepEqual(await gitVisibility(), [true, false], 'collapsed worktree');
        await js('listTasks(null, null)');
        assert.deepEqual(await gitVisibility(), [false, false]);
        await js('listTasks(' + tid + ', ' + JSON.stringify(gitTask.project) + ')');
        assert.deepEqual(await gitVisibility(), [true, false], 'worktree stays collapsed when revisited');
        await js("$('toggleGit').click()");
        await wait('local editable Git panel', () => js("!busy && !$('gitWrite').disabled && $('workingFiles').textContent.includes('note.txt')"));
        assert.ok(await js("$('review').checkVisibility() && $('updateTask').checkVisibility()"));
        await js("$('openGitIn').click()");
        assert.match(await js("$('sidebarMenu').textContent"), /资源管理器/);
        await js("$('sidebarMenu').hidePopover(); $('workingFiles').querySelector('[title=\"删除 note.txt\"]').click()");
        await wait('discard confirmation', () => js("$('confirmDialog').open"));
        await js("$('confirmDialog').querySelector('[value=cancel]').click()");
        await wait('discard cancelled', () => js("!busy && !$('confirmDialog').open"));
        assert.equal(fs.readFileSync(note, 'utf8'), 'from the Git panel');
        await js("$('workingFiles').querySelector('[title=\"暂存 note.txt\"]').click()");
        await wait('file staged', () => js("!busy && $('stagedFiles').textContent.includes('note.txt')"));
        await js("$('gitMessage').value='Commit from Git panel'; $('gitMessage').dispatchEvent(new Event('input')); $('commitPush').click()");
        await wait('local push destination', () => js("$('publishDialog').open && !$('submitPublish').disabled && $('publishRemote').value === 'qa'"));
        await js("$('submitPublish').click()");
        await wait('committed and pushed', () => js("$('submitPublish').hidden && $('publishStatus').textContent.includes('已推送')"));
        const branch = runGit(gitTask.folder, 'branch', '--show-current');
        assert.equal(runGit(bare, 'rev-parse', 'refs/heads/' + branch), runGit(gitTask.folder, 'rev-parse', 'HEAD'));
        await js("$('cancelPublish').click()");
        fs.writeFileSync(path.join(gitTask.folder, 'test.txt'), 'reviewed');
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
        phase = 'sidebar menus';
        await js('listTasks(null, ' + JSON.stringify(gitTask.project) + ')');
        const context = selector => js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 180 }));
          [...$('sidebarMenu').querySelectorAll('button')].map(b => b.textContent)`);
        const choose = label => js(`[...$('sidebarMenu').querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)}).click()`);
        const rename = async (selector, label, name) => {
          await context(selector);
          await choose(label);
          await wait(label, () => js("$('renameDialog').open"));
          await js(`$('newTitle').value=${JSON.stringify(name)}; $('renameForm').requestSubmit()`);
          await wait('saved ' + name, () => js("!$('renameDialog').open && !$('renameForm').querySelector('.primary').disabled"));
        };
        assert.deepEqual(await context('#machineName'), ['重命名机器']);
        await rename('#machineName', '重命名机器', 'QA 工作站');
        assert.equal(await js("$('composerMachine').textContent"), 'QA 工作站');
        assert.deepEqual(await context('#projects .project-row'), ['编辑项目…','项目设置','在文件管理器中显示','归档所有对话','移除项目']);
        await rename('#projects .project-row', '编辑项目…', 'QA 项目');
        assert.equal(await js("document.querySelector('#projects .folder-toggle').textContent"), 'QA 项目');
        await context('#projects .project-row');
        await choose('项目设置');
        await wait('project settings', () => js("$('renameDialog').open && !$('settingsBranchField').hidden"));
        await js("$('settingsBranch').value='main'; $('renameForm').requestSubmit()");
        await wait('saved branch', () => js("!$('renameDialog').open && !$('renameForm').querySelector('.primary').disabled"));
        const taskRow = '#projects .nav-task';
        assert.deepEqual(await context(taskRow), ['置顶','标记为未读','重命名','复制会话链接','在新窗口中打开对话','归档会话']);
        await choose('置顶');
        await wait('pinned', () => js("!!document.querySelector('#projects .nav-task.pinned') && !busy"));
        await context(taskRow);
        await choose('标记为未读');
        await wait('unread', () => js("!!document.querySelector('#projects .nav-task.unread') && !busy"));
        await context(taskRow);
        await choose('复制会话链接');
        await wait('copied link', () => copiedLink?.includes(gitTask.id));
        await wait('ready for window', () => js('!busy'));
        await context(taskRow);
        await choose('在新窗口中打开对话');
        let other;
        await wait('same task in a separate window', async () => {
          other = require('electron').BrowserWindow.getAllWindows().find(w => w !== win);
          return other && await other.webContents.executeJavaScript("typeof task !== 'undefined' && !busy && task?.id").catch(() => false) === gitTask.id;
        });
        assert.equal(await js('task?.id || null'), null);
        assert.equal(await js("$('prompt').value"), '');
        const inOther = code => other.webContents.executeJavaScript(code);
        await js("$('prompt').value='two windows'; $('prompt').dispatchEvent(new Event('input'))");
        assert.equal(await inOther("$('prompt').value"), '');
        await inOther("$('newTask').click()");
        await wait('same landing draft in second window', () => inOther("!busy && !task && $('prompt').value==='two windows'"));
        await inOther("$('prompt').value=''; $('prompt').dispatchEvent(new Event('input'))");
        await wait('clearing shared draft in first window', () => js("$('prompt').value===''"));
        other.close();
        await wait('original window remains open', () => require('electron').BrowserWindow.getAllWindows().length === 1);
        const launcher = require('node:child_process').spawn(process.execPath, [app.getAppPath(), copiedLink], {
          stdio: 'ignore', windowsHide: true,
        });
        await wait('opened copied link', async () => {
          const target = require('electron').BrowserWindow.getAllWindows().find(w => w !== win);
          if (!target) return false;
          const opened = await target.webContents.executeJavaScript("typeof task !== 'undefined' && !busy && task?.id").catch(() => false);
          if (opened !== gitTask.id) return false;
          target.close();
          return true;
        });
        await wait('link launcher exited', () => launcher.exitCode !== null);
        for (const [entry, model] of [['#newTask', 'qa-base'], ['.project-compose[title]', 'qa-pro']]) {
          const isProject = entry !== '#newTask';
          await js(`document.querySelector(${JSON.stringify(entry)}).click()`);
          await wait('new conversation', () => js(`!busy && !task && !!project === ${isProject}`));
          await js("$('modelSwitch').click(); $('runEngine').value='claude'; $('runEngine').dispatchEvent(new Event('change'))");
          assert.ok(await js("!$('chooseModel').disabled && !$('runEngine').disabled"));
          await js("$('chooseModel').click()");
          await wait('model choices', () => js("!$('modelChoices').hidden && $('modelList').children.length === 2"));
          await js(`[...$('modelList').children].find(b => b.textContent === ${JSON.stringify(model)}).click()`);
          await js("$('prompt').value='model binding check'; controls(); $('composer').requestSubmit()");
          await wait('first message finished', () => js(`!busy && task?.lastModel === ${JSON.stringify(model)} && api.output(task.id).then(o => o.run?.state === 'done')`));
          const original = await js('api.output(task.id).then(o => ({ task: task.id, thread: o.run.thread, reply: o.run.reply }))');
          assert.ok(original.thread);
          assert.ok(original.reply.endsWith(model));
          await js("$('modelSwitch').click()");
          assert.ok(await js("!$('chooseModel').disabled && $('runEngine').disabled && $('modelChoices').hidden"));
          assert.equal(await js("$('selectedModel').textContent"), model);
          const nextModel = model === 'qa-pro' ? 'qa-base' : 'qa-pro';
          await js("$('chooseModel').click()");
          await js(`[...$('modelList').children].find(b => b.textContent === ${JSON.stringify(nextModel)}).click()`);
          await js("outputCursor = null; refreshOutput()");
          await js("$('modelSwitch').click()");
          assert.equal(await js("$('selectedModel').textContent"), nextModel);
          assert.ok(await js("[...$('effortLevels').children].some(b => b.textContent==='Ultra')"));
          await js("[...$('effortLevels').children].find(b => b.textContent==='Low').click(); $('modelPopover').hidePopover()");
          await js("$('prompt').value='follow-up'; controls(); $('composer').requestSubmit()");
          await wait('new model ran in the original thread', () => js(`!busy && api.output(task.id).then(o =>
            o.run?.state === 'done' && o.run.reply.endsWith(${JSON.stringify(nextModel)}) &&
            o.modelOptions.effort === 'low' && task.id === ${JSON.stringify(original.task)} &&
            o.run.thread === ${JSON.stringify(original.thread)})`));
        }
        await js("$('prompt').value='QA wait for stop'; controls(); $('composer').requestSubmit()");
        await wait('running task can be stopped', () => fs.existsSync(file('running-for-stop')) && js("!busy && $('stop').checkVisibility()"));
        assert.equal(await js(`(() => {
          const icon = document.querySelector('.nav-task[aria-current="page"] #runningModelIcon');
          const ring = icon?.querySelector('circle');
          return icon?.checkVisibility() && !!ring && getComputedStyle(icon.querySelector('use')).animationName === 'none' &&
            getComputedStyle(ring).animationName === (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'none' : 'turn-spinner');
        })()`), true);
        assert.equal(await js(`(() => {
          const previous = window.confirm;
          let confirmations = 0;
          window.confirm = () => { confirmations++; return false; };
          try { $('stop').click(); } finally { window.confirm = previous; }
          return confirmations;
        })()`), 0);
        await wait('stopped run', () => js("!busy && api.output(task.id).then(o => o.run?.state === 'interrupted')"));
        await wait('sidebar running indicator clears', () => js("!runningModelIcon.checkVisibility()"));
        await js("$('newTask').click()");
        await wait('new private draft', () => js('!busy && !task'));
        assert.equal(await js('project?.id'), gitTask.project);
        await js("$('chatMode').value='chat'; $('chatMode').dispatchEvent(new Event('change'))");
        await wait('browsing ordinary chat', () => js('!busy && !project && !remoteView'));
        await js("$('newTask').click()");
        await wait('returning to the last submitted local project', () => js(`!busy && project?.id === ${JSON.stringify(gitTask.project)}`));
        assert.deepEqual(await gitVisibility(), [false, false], 'remembered local destination');
        await js('listTasks()');
        assert.deepEqual(await gitVisibility(), [false, false], 'refresh preserves the current draft');
        await js("$('projects').querySelector('.project-compose[title]').click()");
        await wait('explicitly selected local repository', () => js("!busy && $('gitPanel').checkVisibility()"));
        assert.deepEqual(await gitVisibility(), [true, true]);
        await js("$('prompt').value='private to first account'; $('prompt').dispatchEvent(new Event('input')); $('accountMenu').click(); $('logout').click()");
        await wait('signed out', () =>
          js("!!$('githubLogin') && $('githubLogin').checkVisibility() && !$('workspaceMain').checkVisibility()").catch(() => false),
        );
        assert.deepEqual(await js("[...$('loginScreen').querySelectorAll('button, select')].filter(el=>el.checkVisibility()).map(el=>el.id)"), ['githubLogin']);
        assert.ok(await js("$('accountDialog').contains($('themeSelect')) && !$('themeSelect').checkVisibility() && matchMedia('(prefers-color-scheme: dark)').matches"));
        mark('login-account', '456');
        await js("$('githubLogin').click()");
        await wait('browser device code', () => js("$('deviceCode').checkVisibility() && $('deviceCode').textContent==='QA-1234' && !$('githubLogin').checkVisibility()"));
        await js("$('cancelLogin').click()");
        await wait('cancel returns to sign-in', () => js("$('githubLogin').checkVisibility() && !$('deviceCode').checkVisibility()"));
        await js("$('githubLogin').click()");
        await wait('second device code', () => js("$('deviceCode').checkVisibility()"));
        mark('authorize-login');
        await wait('second workspace', () => js("!busy && composerOwner==='github:456'"));
        assert.ok(await js("$('loginScreen').hidden && !$('engineSettings').open"));
        assert.equal(await js("$('prompt').value"), '');
        assert.ok(await js('!project && !remoteView'));
        mark(
          'verified',
          'Verified remote composer drafts and delivery recovery, local model switches, sidebar actions and Git review/merge.' +
            (process.env.TARSCASE_PEER_ASAR ? ' Existing peer build passed.' : ' Remote Git diffs and offline-to-online continuation passed.'),
        );
        app.quit();
        return;
      }
      async function saveAddress(address) {
        await js("$('deviceUrl').value=" + JSON.stringify(address) +
          "; $('deviceUrl').dispatchEvent(new Event('input')); $('saveDevice').click()");
      }
      if (legacyPeer && await js("!!$('deviceName')")) {
        await js("if ($('acceptJobs')) $('acceptJobs').checked = true; if ($('enableDeviceSync')) $('enableDeviceSync').click()");
        await js("$('deviceName').value=" + JSON.stringify(role));
        await saveAddress(process.env.QA_URL);
      } else {
        await js("$('renameLocalDevice').click(); $('newTitle').value=" + JSON.stringify(role) + "; $('renameForm').requestSubmit()");
        await wait('renamed machine', () => js("!$('renameDialog').open && $('settingsMachineName').textContent===" + JSON.stringify(role)));
        if (!legacyPeer) {
          assert.ok(await js("!$('enableDeviceSync') && !$('disconnectDevice') && !$('deviceUrl').checkVisibility() && !$('connectionDetails').open"));
          assert.equal(await js("$('deviceUrl').value"), '');
        }
        if (role === 'B') {
          await js("if ($('connectionDetails')) $('connectionDetails').open=true");
          await saveAddress(process.env.QA_URL);
        }
      }
      if (role === 'B') {
        await wait('connected to custom directory', () => js("$('deviceStatus').textContent.includes('已连接设备目录')"));
        await wait('resume notification', () =>
          fs.existsSync(file('wake-verified')),
        );
        mark('ready');
        if (!process.env.TARSCASE_PEER_ASAR) {
          await wait('offline requested', () => fs.existsSync(file('request-offline')));
          const originalDevice = await js('api.machineDirectory().then(s => s.localId)');
          await saveAddress('');
          await wait('unavailable default directory', () =>
            js("!$('saveDevice').disabled && api.machineDirectory().then(s => !!s.error)"));
          await wait('online requested', () => fs.existsSync(file('request-online')));
          await saveAddress(process.env.QA_URL + '/');
          await wait('reconnected', () => js("$('deviceStatus').textContent.includes('已连接')"));
          assert.equal(await js('api.deviceSettings().then(s => s.customUrl)'), process.env.QA_URL);
          assert.equal(await js('api.machineDirectory().then(s => s.localId)'), originalDevice);
        }
        await wait('remote run verified', () =>
          fs.existsSync(file('verified')),
        );
        app.quit();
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
      await wait('remote main composer', () => js("!!remoteView && $('prompt').checkVisibility() && !$('machineSettings').open && !busy"));
      assert.deepEqual(await gitVisibility(), [false, false], 'ordinary remote conversation');
      await js("$('prompt').value='remote draft'; $('prompt').dispatchEvent(new Event('input')); $('newTask').click()");
      await wait('local new conversation', () => js("!busy && !remoteView"));
      assert.equal(await js("$('prompt').value"), 'remote draft');
      await js("$('prompt').value='local draft'; $('prompt').dispatchEvent(new Event('input')); $('composerDevice').click()");
      await wait('machine selector', () => js("$('sidebarMenu').matches(':popover-open') && !busy"));
      await js("[...$('sidebarMenu').querySelectorAll('button')].find(b=>b.textContent==='B · 在线').click()");
      await wait('remote new conversation', () => js("!busy && !!remoteView"));
      assert.equal(await js("$('prompt').value"), 'local draft');
      if (!process.env.TARSCASE_PEER_ASAR) {
        await wait('remote projects', () => js("$('remoteProject').options.length > 1"));
        const changeProject = index => js("$('remoteProject').selectedIndex=" + index + ";$('remoteProject').dispatchEvent(new Event('change'))");
        await changeProject(1);
        await wait('remote project', () => js("!busy && remoteView.group.name==='peer-project'"));
        assert.deepEqual(await gitVisibility(), [true, true], 'explicit remote repository');
        assert.equal(await js("$('prompt').value"), 'local draft');
        await js("$('prompt').value='project draft'; $('prompt').dispatchEvent(new Event('input'))");
        await changeProject(0);
        await wait('ordinary remote draft', () => js("!busy && remoteView.group.name==='普通对话' && $('prompt').value==='project draft'"));
        await changeProject(1);
        await wait('restored project draft', () => js("!busy && $('prompt').value==='project draft'"));
        await wait('remote base branches', () => js("$('remoteBranch')?.checkVisibility() && [...$('remoteBranch').options].some(o=>o.value==='feature/remote-start')"));
        await js("$('remoteBranch').value='feature/remote-start'; $('remoteBranch').dispatchEvent(new Event('change'))");
      } else {
        assert.ok(await js("!$('remoteBranch')?.checkVisibility()"));
      }
      await js(
        "$('prompt').value='QA recovery';$('prompt').dispatchEvent(new Event('input'));$('remoteEngine').value='claude';controls();$('composer').requestSubmit()",
      );
      await wait('durable message', () =>
        js("$('dispatchStatus').textContent.includes('已保存在本机')"),
      );
      assert.equal(
        await js('api.machineDirectory().then(s=>s.outbox[0].state)'),
        'unconfirmed',
      );
      await js("$('newTask').click()");
      await wait('another landing', () => js("!busy && !remoteView && !task"));
      await js("$('prompt').value='draft after restart'; $('prompt').dispatchEvent(new Event('input'))");
      app.once('will-quit', () => mark('closed'));
      app.quit();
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
