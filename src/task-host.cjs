const { app, dialog, shell, safeStorage, powerMonitor, Tray, Menu } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { desktopLink } = require('./desktop-link.cjs');
const { Workspace, field } = require('./workspace.cjs');
const { sessionLink, parseSessionLink, launchLink } = require('./session-link.cjs');
const { Accounts } = require('./accounts.cjs');
const {
  AccountSpaces,
  MachineClient,
  accountKey,
  deviceSettings,
  endpoint,
  newChatTarget,
} = require('./machines.cjs');
const engines = require('./engines.cjs');
const { CodexLogin, verificationUrl } = require('./codex-login.cjs');
const codexLogin = new CodexLogin();
const providerLogin = new (require('./provider-login.cjs').ProviderLogin)();
const { modelCatalog } = require('./acp-client.cjs');
const { codexUsage } = require('./model-catalog.cjs');
const { randomBytes, createHash } = require('node:crypto');

const profile = app.getPath('userData');
const handlers = new Map();
let desktop, tray,
  idleTimer,
  activeCalls = 0;
let accounts,
  hostStore,
  spaces,
  machines,
  machineSession,
  syncError = '';
function updateMachines(force = false) {
  const state = accounts.status();
  const serial = state.workspaceOpen
    ? hostStore.getSetting('oauth.session')
    : null;
  if (serial === machineSession && !force) return;
  if (serial !== machineSession) spaces?.pauseQueues();
  machines?.disconnect();
  machines = null;
  machineSession = serial;
  syncError = '';
  if (!serial || !desktop) return;
  try {
    const owner = accountKey(state.account);
    const { store, runner } = spaces.get(state.account);
    const settings = deviceSettings(store);
    if (!settings.url) return;
    const address = endpoint(settings.url);
    const keyName = 'machine.key.' + createHash('sha256').update(owner + '|' + address).digest('hex');
    let key = accounts.read(keyName);
    if (!key) {
      const legacy = settings.defaultUrl && address === endpoint(settings.defaultUrl) && accounts.read('machine.key');
      key = legacy || randomBytes(32).toString('hex');
      hostStore.setSetting(keyName, accounts.seal(key));
    }
    machines = new MachineClient({
      url: address,
      key,
      name: settings.name,
      store,
      runner,
      engines: async (taskId) => {
        if (!desktop) return [];
        const profiles = engines.kinds
          .map((id) => engines.profile(store, id))
          .filter((p) => p.ready);
        const codex = profiles.find((p) => p.managed);
        if (codex) {
          const task =
            taskId &&
            store.db
              .prepare('SELECT id,engine FROM tasks WHERE id=?')
              .get(taskId);
          const status = await codexLogin
            .status(store, task?.engine === 'codex' ? task.id : null)
            .catch(() => null);
          if (!status?.method)
            return profiles.filter((p) => p !== codex).map((p) => p.id);
        }
        return profiles.map((p) => p.id);
      },
      proof: () => {
        const proof = accounts.syncProof();
        if (proof.owner !== owner || machineSession !== serial)
          throw Error('账号已切换。');
        return proof;
      },
    });
    machines.start();
  } catch (e) {
    syncError = e.message;
  }
}
function requireSameSession(serial) {
  accounts.requireWorkspace();
  if (hostStore.getSetting('oauth.session') !== serial)
    throw Error('账号已切换，请重试。');
}
function quitWhenIdle() {
  if (desktop || activeCalls || spaces?.running()) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (desktop || activeCalls || spaces.running()) return;
    const client = machines;
    if (client) {
      // A previous upload may have captured the turn before it ended.
      await client.inFlight?.catch(() => {});
      if (desktop || activeCalls || spaces.running() || client !== machines)
        return;
      await client.sync().catch(() => {});
    }
    if (!desktop && !activeCalls && !spaces.running()) app.quit();
  }, 1200);
}
function startDesktop(target) {
  clearTimeout(idleTimer);
  const args = [
    ...(process.defaultApp ? [app.getAppPath()] : []),
    '--tarscase-desktop',
    ...(tray ? ['--tarscase-tray'] : []),
    ...(target ? [target] : []),
  ];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const connection = { child, ready: false, closing: false };
  desktop = connection;
  connection.link = desktopLink(
    child,
    async (method, args) => {
      const fn = handlers.get(method);
      if (desktop !== connection || !fn) throw Error('未知桌面请求。');
      activeCalls++;
      try {
        return await fn(...args);
      } finally {
        activeCalls--;
        quitWhenIdle();
      }
    },
    (message) => {
      if (desktop !== connection) return;
      if (message === 'ready') connection.ready = true;
      if (message === 'closing') connection.closing = true;
      if (message === 'releaseEditors') spaces.releaseEditors();
    },
  );
  function detach() {
    if (desktop !== connection) return;
    desktop = null;
    accounts.cancel();
    codexLogin.cancelAll();
    providerLogin.cancelAll();
    spaces.detachDesktop();
    machines?.sync().catch(() => {});
    quitWhenIdle();
  }
  connection.detach = detach;
  child.once('disconnect', detach);
  child.once('exit', detach);
  child.once('error', (error) => {
    detach();
    dialog.showErrorBox('无法打开 tarscase', error.message);
  });
  updateMachines(!machines);
  return connection;
}
async function openWindow(target, devTools = false) {
  const current = desktop;
  if (current && !current.closing && current.child.connected) {
    if (!target && !devTools && !current.ready) return;
    if (await current.link.call('focus', target, devTools).catch(() => false)) return;
  }
  if (desktop && desktop !== current) return;
  current?.detach();
  const connection = startDesktop(target);
  if (devTools) {
    await connection.link.call('focus', undefined, true)
      .catch(error => console.warn('无法打开开发者工具。', error.message));
  }
}
function chooseFile(options) {
  if (!desktop) throw Error('桌面窗口已关闭。');
  return desktop.link.call('openDialog', options);
}
function bindAccount(name, fn) {
  handlers.set(name, fn);
}
function bind(name, fn) {
  bindAccount(name, async (...args) => {
    const session = accounts.requireWorkspace();
    const serial = hostStore.getSetting('oauth.session');
    const result = await fn(spaces.get(session), ...args);
    requireSameSession(serial);
    return result;
  });
}
function gitOperation({ store, runner }, method, task, ...args) {
  const serial = hostStore.getSetting('oauth.session');
  return require('./git-worker.cjs').execute(
    store,
    method === 'forkConversation' ? args[1] : task,
    method,
    [task, ...args],
    () => {
      requireSameSession(serial);
      if (method === 'merge' || method === 'integrate')
        runner.ensureSettled(task);
      else if (
        !['savedReview', 'previewFork', 'forkConversation'].includes(method)
      )
        runner.ensureIdle(task);
    },
  );
}
const vault = {
  seal: (value) => accounts.seal(value),
  open: (sealed) =>
    JSON.parse(safeStorage.decryptString(Buffer.from(sealed, 'base64'))),
};
if (!app.requestSingleInstanceLock()) app.quit();
else {
  let initialLink = launchLink(process.argv);
  app.on('second-instance', (_event, argv) => {
    const target = launchLink(argv);
    if (app.isReady() && hostStore) openWindow(target);
    else if (target) initialLink = target;
  });
  app.whenReady().then(() => {
    powerMonitor.on('resume', () => machines?.wake().catch(() => {}));
    hostStore = new Workspace(profile);
    accounts = new Accounts({
      store: hostStore,
      safeStorage,
      open: (url) => shell.openExternal(url),
      defaults: require('../package.json').tarscaseOAuth,
      googleClientFile: process.env.TARSCASE_GOOGLE_CLIENT_FILE,
      changed: () => {
        updateMachines();
        desktop?.link.notify('accountChanged');
      },
    });
    let previous;
    try {
      previous = accounts.read('oauth.session')?.account;
    } catch {}
    spaces = new AccountSpaces(
      hostStore,
      previous,
      (store, id, model, task) =>
        engines.command(store, vault, id, model, task),
      process.env.TARSCASE_LEGACY_OWNER,
      (key) => {
        const state = accounts.status();
        return state.workspaceOpen && accountKey(state.account) === key;
      },
      quitWhenIdle,
    );
    spaces.onAttention = event => desktop?.link.notify({ attention: event });

    bindAccount('accountStatus', () => accounts.status());
    bindAccount('enterWorkspace', async () => {
      const result = await accounts.enterWorkspace();
      spaces.get(accounts.requireWorkspace()).runner.pair.recover();
      return result;
    });
    bindAccount('verifyAccount', () => accounts.verify());
    bindAccount('signIn', (provider) => accounts.login(provider));
    bindAccount('signOut', () => {
      codexLogin.cancelAll();
      providerLogin.cancelAll();
      return accounts.logout();
    });
    bindAccount('cancelSignIn', () => accounts.cancel());
    bind('projects', ({ store }) => store.projects());
    bind('navigation', async (space, archived, useLastTarget) => {
      const navigation = space.store.navigation(archived);
      if (useLastTarget === true) navigation.newChatTarget = await newChatTarget(space, machines);
      return navigation;
    });
    bind('updateProject', ({ store }, id, changes) => store.updateProject(id, changes));
    bind('removeProject', ({ store }, id) => store.removeProject(id));
    bind('archiveProject', ({ store, runner }, id) => store.archiveProject(id, task => {
      runner.ensureSettled(task);
      runner.dropIdleCodex(task);
    }));
    bind('showProject', async ({ store }, id) => {
      const error = await shell.openPath(store.project(id).folder);
      if (error) throw Error(error);
    });
    bind('setTaskFlag', ({ store }, id, flag, value) => store.setTaskFlag(id, flag, value));
    bind('conversationLink', ({ store }, id, device) => {
      if (!device) store.task(id);
      return sessionLink(id, device || machines?.id);
    });
    bind('locateConversation', async ({ store }, url) => {
      const { task, device } = parseSessionLink(url);
      if (!device || device === machines?.id || !machines) {
        const row = store.task(task);
        if (row.project && store.project(row.project).removed) throw Error('请先重新添加此会话所属项目。');
        return { id: task, project: row.project, archived: !!row.archived, unread: !!row.unread };
      }
      const client = machines;
      const groups = await client.catalog(device);
      const group = groups.find(group => group.tasks.some(t => t.id === task));
      if (!group) throw Error('这台机器上找不到该会话。');
      return { device: client.state().devices.find(d => d.id === device) || { id: device }, group,
        remoteTask: group.tasks.find(t => t.id === task) };
    });
    bind('machineDirectory', async ({ store }, refresh) => {
      updateMachines();
      if (refresh === true && machines) await machines.wake().catch(() => {});
      return (
        machines?.state() || {
          configured: !!deviceSettings(store).url,
          error: syncError,
          devices: [],
        }
      );
    });
    bind('revokeDevice', async (_space, id) => {
      const client = machines;
      if (!client?.capabilities?.includes('device-revoke'))
        throw Error('设备目录需要升级。');
      await client.read('/v1/machines/' + encodeURIComponent(id), 'DELETE');
      await client.sync();
      return client.state();
    });
    bind('storageUsage', ({ store }) =>
      require('./maintenance.cjs').backgroundUsage(store.data),
    );
    bind('capabilityReport', ({ store }) => ({
      desktop: require('../package.json').version,
      schema: store.db.prepare('PRAGMA user_version').get().user_version,
      directory: machines?.capabilities || [],
      engines: Object.fromEntries(
        engines.kinds.map((e) => [
          e,
          JSON.parse(store.getSetting('engine.capabilities.' + e) || 'null'),
        ]),
      ),
    }));
    bind('exportDiagnostics', async ({ store }, id) => {
      const serial = hostStore.getSetting('oauth.session');
      const report = require('./maintenance.cjs').diagnose(store.db, id);
      const client = machines;
      if (client?.capabilities.includes('diagnostics')) {
        try {
          const stages = await client.read(
            '/v1/diagnostics/' + encodeURIComponent(id),
          );
          for (const item of stages) {
            if (
              ![
                'directory',
                'engine-active',
                'waiting-approval',
                'result-synced',
              ].includes(item.stage)
            )
              continue;
            report.stages.push({
              stage: item.stage,
              ...(['accepted', 'failed', 'waiting'].includes(item.state) && {
                state: item.state,
              }),
              time: Number(item.seen || item.created),
            });
          }
        } catch {
          report.directoryUnavailable = true;
        }
      }
      requireSameSession(serial);
      const save = await desktop.link.call('saveDialog', {
        defaultPath: 'tarscase-' + id + '.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      requireSameSession(serial);
      if (!save.canceled)
        require('node:fs').writeFileSync(
          save.filePath,
          JSON.stringify(report, null, 2),
          { flag: 'wx' },
        );
    });
    bind('deviceSettings', ({ store }) => deviceSettings(store));
    bind('renameMachine', async ({ store }, id, value) => {
      const name = field(value, 100);
      if (id) {
        if (!machines) throw Error('尚未连接设备目录。');
        return machines.renameDevice(id, name);
      }
      store.setSetting('machine.pendingName', name);
      store.setSetting('machine.name', name);
      if (machines) {
        machines.name = name;
        machines.sync().catch(() => {});
      }
    });
    bind('saveDevice', async ({ store }, input) => {
      const previous = deviceSettings(store);
      if (input.enabled === false) return previous;
      const address = input.url.trim();
      const customUrl = address ? endpoint(address) : '';
      const url = customUrl || (previous.defaultUrl && endpoint(previous.defaultUrl));
      if (!url) throw Error('请填写设备目录地址。');
      const name = input.name === undefined ? previous.name : input.name.trim();
      if (!name || name.length > 100)
        throw Error('请填写有效的设备名称。');
      store.db.exec('BEGIN IMMEDIATE');
      try {
        store.setSetting('machine.url', url);
        store.setSetting('machine.customUrl', customUrl);
        store.db.prepare("DELETE FROM settings WHERE name='machine.restoreOffline'").run();
        if (previous.name !== name) store.setSetting('machine.pendingName', name);
        store.setSetting('machine.name', name);
        store.db.exec('COMMIT');
      } catch (e) {
        store.db.exec('ROLLBACK');
        throw e;
      }
      updateMachines(true);
      if (machines) await machines.sync();
      else if (syncError) throw Error(syncError);
      return deviceSettings(store);
    });
    bind('remoteDispatch', (_space, target, job) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.dispatch(target, job);
    });
    bind('remoteReceipt', (_space, id, localOnly) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.receipt(id, localOnly);
    });
    bind('engineProfiles', ({ store }) =>
      engines.kinds.map((id) => engines.profile(store, id)),
    );
    bind('initialEngine', ({ store }) => engines.initialEngine(store));
    bind('codexConnection', ({ store }, taskId) =>
      codexLogin.status(store, taskId),
    );
    bind('connectCodex', ({ store }, taskId, method, key, baseUrl) =>
      codexLogin.start(store, taskId, method, key, baseUrl, vault),
    );
    bind('cancelCodexConnection', ({ store }) => codexLogin.cancel(store));
    bind('openCodexVerification', () => shell.openExternal(verificationUrl));
    bind('providerLogin', async ({ store }, id, action, value) => {
      if (action === 'start') return providerLogin.start(store, id, value);
      if (action === 'code') return providerLogin.submit(store, value);
      if (action === 'cancel') return providerLogin.cancel(store);
      const view = providerLogin.status(store, id);
      if (action === 'open' && view.url) return shell.openExternal(view.url);
      if (id === 'claude' && (action === 'ready' || (action === 'status' && !view.state))) {
        const profile = engines.profile(store, id);
        const ready = await engines.claudeSignedIn(profile.program, profile.auth === 'login');
        return { state: ready ? 'connected' : 'idle', message: ready ? '已使用本机 Claude Code 登录。' : '' };
      }
      return view;
    });
    bind('modelPreview', ({ store }, engine, taskId) => engines.modelPreview(store, engine, taskId));
    bind('codexUsage', ({ store }, taskId) => {
      const task = taskId ? store.task(taskId) : null;
      if (task && task.engine !== 'codex') throw Error('此对话使用其他引擎。');
      return codexUsage(engines.command(store, vault, 'codex', undefined, task), task?.folder || store.data);
    });
    bind('modelCatalog', ({ store }, engine, taskId, projectId) => {
      const task = taskId ? store.task(taskId) : null;
      const cwd = task?.folder || (projectId ? store.project(projectId).folder : store.data);
      return modelCatalog(
        engines.command(
          store,
          vault,
          engine,
          undefined,
          task?.engine === engine ? task : null,
        ),
        cwd,
      );
    });
    bind('saveEngine', async ({ store }, id, input) => {
      if (id === 'deepseek' && input.baseUrl !== undefined) {
        await engines.verifyDeepSeek(store, input);
      }
      if (input.makeDefault || (id === 'claude' && input.auth)) await engines.checkDefault(store, id, input);
      if (
        input.makeDefault &&
        id === 'codex' &&
        engines.profile(store, id).managed &&
        !(await codexLogin.status(store)).method
      )
        throw Error('请先连接 ChatGPT、使用 API Key，或选择本机已有登录。');
      const p = engines.saveProfile(store, vault, id, input);
      if (input.makeDefault && p.ready)
        store.setSetting('engine.preferred', id);
      machines?.sync().catch(() => {});
      return p;
    });
    bind('removeEngineKey', ({ store }, id, account) => {
      const profile = engines.removeKey(store, id, account);
      machines?.sync().catch(() => {});
      return profile;
    });
    bind('chooseEngineFile', async () => {
      const r = await chooseFile({
        title: '选择引擎可执行文件',
        properties: ['openFile'],
        filters: [{ name: 'CLI', extensions: ['exe'] }],
      });
      return r.canceled ? null : r.filePaths[0];
    });
    bind('remoteGit', (_space, device, query) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.remoteGit(device, query);
    });
    bind('remoteCatalog', (_space, id) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.catalog(id);
    });
    bind('remoteTurns', (_space, id, task, before) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.turns(id, task, before);
    });
    bind('remoteActivity', (_space, device, task, request) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.activity(device, task, request);
    });
    bind('remoteDecision', (_space, device, task, run, id, allow) => {
      if (!machines) throw Error('尚未连接设备目录。');
      return machines.decide(device, task, run, id, allow);
    });
    bind('openProject', async ({ store }) => {
      const serial = hostStore.getSetting('oauth.session');
      const r = await chooseFile({
        title: '打开 Git 项目',
        properties: ['openDirectory'],
      });
      if (r.canceled) return null;
      requireSameSession(serial);
      return store.openProject(r.filePaths[0]);
    });
    bind('chooseCodex', async ({ store }) => {
      const profile = engines.profile(store, 'codex');
      if (profile.managed) return profile.program;
      const serial = hostStore.getSetting('oauth.session');
      const r = await chooseFile({
        title: '选择 Codex CLI',
        properties: ['openFile'],
        filters: [{ name: 'Codex CLI', extensions: ['exe'] }],
      });
      requireSameSession(serial);
      if (!r.canceled) store.setSetting('codex', r.filePaths[0]);
      return store.getSetting('codex') || '';
    });
    bind('codexPath', ({ store }) => {
      try {
        return engines.profile(store, 'codex').program;
      } catch {
        return '';
      }
    });
    bind('tasks', ({ store }, project, archived) =>
      store.tasks(project, archived),
    );
    bind('gitPanel', ({ store }, scope) => store.gitPanel(scope));
    bind('gitHistory', ({ store }, scope, head, skip) =>
      store.gitHistory(scope, head, skip),
    );
    bind('gitCommitDetail', ({ store }, scope, hash) =>
      store.gitCommitDetail(scope, hash),
    );
    bind('gitCommitPatch', ({ store }, scope, hash, file) =>
      store.gitCommitPatch(scope, hash, file),
    );
    bind('filePatch', ({ store }, scope, version, file, area) =>
      store.filePatch(scope, version, file, area),
    );
    bind('publishOptions', ({ store }, scope, version) =>
      store.publishOptions(scope, version),
    );
    bind('lastPublication', ({ store }, scope, kind) =>
      store.lastPublication(scope, kind),
    );
    bind('pushBranch', ({ store, runner }, scope, version, remote) => {
      if (scope?.type === 'task') runner.ensureIdle(scope.id);
      return store.pushBranch(scope, version, remote);
    });
    bind('createPullRequest', ({ store, runner }, scope, version, draft) => {
      if (scope?.type === 'task') runner.ensureIdle(scope.id);
      return store.createPullRequest(scope, version, draft);
    });
    bind('openPullRequest', (_space, url) => {
      if (
        typeof url !== 'string' ||
        !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/i.test(url)
      )
        throw Error('无效的 PR 链接。');
      return shell.openExternal(url);
    });
    bind('openWebLink', (_space, href) => {
      const url = new URL(href);
      if (!['https:', 'http:'].includes(url.protocol))
        throw Error('无效的网页链接。');
      return shell.openExternal(url.href);
    });
    bind('changeIndex', ({ store, runner }, scope, version, file, stage) => {
      if (scope?.type === 'task') runner.ensureIdle(scope.id);
      store.changeIndex(scope, version, file, stage);
    });
    bindAccount('editors', () => require('./external-editors.cjs').available());
    bind('openIn', async ({ store }, scope, app, file) => {
      const { folder } = store.gitContext(scope);
      const editors = require('./external-editors.cjs');
      const target = editors.resolveTarget(folder, file);
      if (app !== 'explorer') return editors.open(app, target);
      if (file != null) return shell.showItemInFolder(target);
      const error = await shell.openPath(folder);
      if (error) throw Error(error);
    });
    bind('previewDiscard', ({ store }, scope, version, file) => store.previewDiscard(scope, version, file));
    bind('syncBranch', ({ store, runner }, scope, version, operation) => {
      if (scope?.type === 'task') runner.ensureIdle(scope.id);
      return store.syncBranch(scope, version, operation);
    });
    bind('discardChanges', ({ store, runner }, scope, version, file, stamp) => {
      if (scope?.type === 'task') runner.ensureIdle(scope.id);
      store.discardChanges(scope, version, file, stamp);
    });
    bind(
      'changeHunk',
      ({ store, runner }, scope, version, file, area, digest, ordinal) => {
        if (scope?.type === 'task') runner.ensureIdle(scope.id);
        store.changeHunk(scope, version, file, area, digest, ordinal);
      },
    );
    bind('commitIndex', ({ store, runner }, scope, version, message) => {
      if (scope?.type === 'task') runner.ensureIdle(scope.id);
      return store.commitIndex(scope, version, message);
    });
    bind('branches', ({ store }, project) => store.branches(project));
    bind('create', ({ store }, project, title, branch, engine) =>
      store.createTask(project, title, branch, engine),
    );
    bind('renameTask', ({ store }, task, title) =>
      store.renameTask(task, title),
    );
    bind('releaseTree', ({ store, runner }, id) => {
      runner.ensureSettled(id);
      runner.dropIdleCodex(id);
      return store.releaseArchivedTree(id);
    });
    bind('setArchived', ({ store, runner }, task, value) => {
      if (value) runner.ensureSettled(task);
      else runner.ensureIdle(task);
      store.setArchived(task, value);
      if (value) runner.dropIdleCodex(task);
    });
    bind('createChat', ({ store }, title, engine) =>
      store.createChat(title, engine),
    );
    bind('submitComposer', ({ runner }, owner, request, hold = false) => {
      if (owner !== accountKey(accounts.requireWorkspace()))
        throw Error('账号已切换。');
      const { task, id, prompt, images, permission, options, creation } =
        request;
      try {
        runner.submit(task, prompt, images, id, permission, options, creation, hold === true, request.firstAgent);
      } catch (error) {
        if (error.code === 'AGENT_FIXED') return { agentFixed: true };
        throw error;
      }
      return { id: task, project: runner.workspace.task(task).project };
    });
    bind('runImages', ({ runner }, task, run) => runner.images(task, run));
    bind(
      'run',
      ({ runner }, task, prompt, images, requestId, permission, modelOptions) =>
        runner.submit(
          task,
          prompt,
          images,
          requestId,
          permission,
          modelOptions,
        ),
    );
    bind('answerApproval', ({ runner }, task, run, id, allow) =>
      runner.answerApproval(task, run, id, allow),
    );
    bind('answerQuestion', ({ runner }, task, run, id, values, followUp, permission, options) =>
      runner.answerQuestion(task, run, id, values, followUp, permission, options),
    );
    bind('timeline', ({ runner }, task, before) =>
      runner.timeline(task, before),
    );
    bind('turnPatch', ({ runner }, task, run, file) =>
      runner.turnPatch(task, run, file),
    );
    bind('beginQueueEdit', ({ runner }, task, id) =>
      runner.beginEdit(task, id),
    );
    bind('releaseQueueEditors', ({ runner }, ids) => runner.releaseEditors(ids));
    bind('endQueueEdit', ({ runner }, task, id, text) =>
      runner.endEdit(task, id, text),
    );
    bind('withdrawInput', ({ runner }, task, id) => runner.withdraw(task, id));
    bind('steerInput', ({ runner }, task, id, run, mode) => runner.steerInput(task, id, run, mode));
    bind('resumeQueue', ({ runner }, task) => runner.resumeQueue(task));
    bind('retryPair', ({runner},task) => runner.pair.retry(task));
    bind('stopPair', ({runner},task) => runner.pair.stop(task));
    bind('stop', ({ runner }, task) => runner.stop(task));
    bind('savedReview', (space, task) =>
      gitOperation(space, 'savedReview', task),
    );
    bind('reconnectTask', ({ runner }) => runner.reconnectTask());
    bind('history', ({ runner }, task, before) =>
      before === undefined
        ? runner.history(task)
        : runner.historyPage(task, before),
    );
    bind('output', ({ runner }, task, runId, view) =>
      runner.output(task, runId, view),
    );
    bind('previewReview', (space, task, mode) =>
      gitOperation(space, 'previewReview', task, mode),
    );
    bind('review', (space, task, plan) => {
      if (!plan) throw Error('请先确认审阅文件清单。');
      return gitOperation(space, 'review', task, plan);
    });
    bind('merge', (space, task) => gitOperation(space, 'merge', task));
    bind('previewFork', (space, task, run) =>
      gitOperation(space, 'previewFork', task, run),
    );
    bind('forkConversation', (space, task, run, id, expected) =>
      gitOperation(space, 'forkConversation', task, run, id, expected),
    );
    bind('integrationStatus', (space, task) =>
      gitOperation(space, 'integrationStatus', task),
    );
    bind('integrate', (space, task, action, expected, file, choice) =>
      gitOperation(space, 'integrate', task, action, expected, file, choice),
    );
    bind('discard', ({ store, runner }, task) => {
      runner.ensureSettled(task);
      runner.dropIdleCodex(task);
      store.discard(task);
    });
    bind('folder', async ({ store }, id) => {
      const task = store.task(id);
      store.checkTree(task);
      const error = await shell.openPath(task.folder);
      if (error) throw new Error(error);
    });
    if (app.isPackaged && !process.env.TARSCASE_PROFILE) app.setAsDefaultProtocolClient('tarscase');
    if (process.platform === 'win32') {
      try {
        tray = new Tray(path.join(__dirname, 'icon.png'));
        const showWorkspace = () => openWindow();
        tray.setToolTip('tarscase');
        tray.on('click', showWorkspace);
        tray.setContextMenu(Menu.buildFromTemplate([
          { label: '打开 tarscase', click: showWorkspace },
          { label: '打开开发者工具', click: () => openWindow(undefined, true) },
          { type: 'separator' },
          { label: '退出 tarscase', click: () => app.quit() },
        ]));
      } catch (error) {
        tray?.destroy();
        tray = null;
        console.warn('无法创建 Windows 托盘图标。', error.message);
      }
    }
    openWindow(initialLink);
  });
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    clearTimeout(idleTimer);
    accounts?.cancel();
    codexLogin.cancelAll();
    providerLogin.cancelAll();
    machines?.disconnect();
  });
  app.on('will-quit', () => {
    tray?.destroy();
    if (hostStore && !spaces?.running()) {
      spaces?.close();
      hostStore.close();
    }
  });
}
