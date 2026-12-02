const api = window.studio;
const $ = (id) => document.getElementById(id);
const runningModelIcon = $('runningModelIcon');
const labels = {
  open: '进行中',
  review: '待合并',
  merged: '已合并',
  discarded: '已放弃',
  running: '运行中',
  done: '已完成',
  failed: '失败',
  interrupted: '已中断',
};
let project,
  task,
  runInfo,
  selectedRun = null,
  running = false,
  log = '',
  diff = '',
  tab = 'chat',
  busy = false;
let reviewedHere = null,
  pairState = null,
  remoteView = null,
  queuedInputs = [];
const drafts = new Map();
let recall = null;
let projects = [];
let chats = [];
let draftKey = 'new:chat';
const lastUsedTarget = Symbol('last used target');
let projectGitSelected = false;
let navigationVersion = 0;
const collapsedProjects = new Set();
const basename = (folder) => folder.split(/[\\/]/).pop() || folder;
let archivedOnly = false;
const projectName = project => project.name || basename(project.folder);
function showMachineName(name) {
  $('machineName').textContent = name;
  $('settingsMachineName').textContent = name;
  $('composerMachine').textContent = remoteView?.name || name;
  $('composerDevice').title = $('composerMachine').textContent + ' · 选择机器';
}
function errorText(e) {
  return String(e.message || e).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );
}
function showError(e) {
  $('error').textContent = errorText(e);
  $('error').hidden = false;
}
function uiIcon(name) {
  const icon = $('openProject').querySelector('svg').cloneNode(true);
  icon.querySelector('use').setAttribute('href', '#ci-' + name);
  return icon;
}
function confirmAction({ title, detail, subject, accept }) {
  const dialog = $('confirmDialog');
  $('confirmTitle').textContent = title;
  $('confirmDetail').textContent = detail;
  $('confirmSubject').textContent = subject || '';
  $('confirmSubject').hidden = !subject;
  $('confirmAccept').textContent = accept;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true }),
  );
}
async function action(fn) {
  if (busy) return;
  busy = true;
  controls();
  $('error').hidden = true;
  try {
    await fn();
  } catch (e) {
    showError(e);
  } finally {
    busy = false;
    controls();
  }
}
function navButton(text, onClick) {
  const button = document.createElement('button');
  button.textContent = text;
  button.onclick = () => action(onClick);
  return button;
}
function projectFolderButton(name, expanded, onClick) {
  const button = navButton('', onClick);
  button.className = 'folder-toggle';
  button.setAttribute('aria-expanded', String(expanded));
  button.setAttribute('aria-label', (expanded ? '折叠 ' : '展开 ') + name);
  const icon = $('openProject').querySelector('svg').cloneNode(true);
  icon.querySelector('use').setAttribute('href', expanded ? '#ci-folder-open' : '#ci-folder');
  const label = document.createElement('span');
  label.textContent = name;
  button.append(icon, label);
  return button;
}
function showRunningModel(engine, model, active) {
  runningModelIcon.toggleAttribute('hidden', !active);
  const title = runningModelIcon.querySelector('title');
  title.textContent = active ? '运行中 · ' + (model || engineNames[engine]) : '';
  if (!active) return;
  const name = model?.split('/').at(-1) || '';
  let brand = engine;
  if (/^(gpt|chatgpt|codex|o[1-9]\d*)\b/i.test(name)) brand = 'codex';
  else if (/^(claude|opus|sonnet|haiku)\b/i.test(name)) brand = 'claude';
  else if (/^deepseek\b/i.test(name)) brand = 'deepseek';
  else if (/^(kimi|moonshot|k[23])\b/i.test(name)) brand = 'kimi';
  runningModelIcon.querySelector('use').setAttribute('href', '#brand-' + brand);
}
function taskButton(t) {
  const button = navButton(t.title, async () => {
    if (t.unread) await api.setTaskFlag(t.id, 'unread', false);
    await listTasks(t.id, t.project);
  });
  button.className = 'nav-task';
  if (t.pinned) button.classList.add('pinned');
  if (t.unread) button.classList.add('unread');
  button.title = [t.title, labels[t.state], t.pinned && '已置顶', t.unread && '未读'].filter(Boolean).join(' · ');
  button.setAttribute('aria-label', button.title);
  sidebarMenu.attach(button, () => sidebarMenu.conversation(t));
  if (t.id === task?.id) {
    button.setAttribute('aria-current', 'page');
    button.setAttribute('aria-describedby', 'runningModelTitle');
    button.append(runningModelIcon);
  }
  return button;
}
const sidebarLimits = new Map();
function taskButtons(scope, rows, query) {
  const key = scope + '|' + query;
  const count = sidebarLimits.get(key) || 80;
  const nodes = rows.slice(0, count).map(taskButton);
  if (rows.length > count)
    nodes.push(
      navButton('显示更多（剩余 ' + (rows.length - count) + '）', () => {
        sidebarLimits.set(key, count + 80);
        renderSidebar();
      }),
    );
  return nodes;
}
function renderSidebar() {
  const query = $('sidebarSearch').value.trim().toLowerCase();
  const groups = [];
  for (const p of projects) {
    const name = projectName(p);
    const matches = name.toLowerCase().includes(query)
      ? p.tasks
      : p.tasks.filter((t) => t.title.toLowerCase().includes(query));
    if (
      (archivedOnly || !name.toLowerCase().includes(query)) &&
      !matches.length
    )
      continue;
    const group = document.createElement('section');
    const row = document.createElement('div');
    row.className = 'project-row';
    const expanded = !!query || !collapsedProjects.has(p.id);
    const toggle = projectFolderButton(name, expanded, () => {
      if (collapsedProjects.has(p.id)) collapsedProjects.delete(p.id);
      else collapsedProjects.add(p.id);
      renderSidebar();
    });
    toggle.title = p.folder;
    const compose = navButton('', async () => {
      archivedOnly = false;
      collapsedProjects.delete(p.id);
      await listTasks(null, p.id);
      $('prompt').focus();
    });
    compose.className = 'project-compose icon-button';
    compose.title = '在 ' + name + ' 新建任务';
    compose.setAttribute('aria-label', compose.title);
    compose.append($('newTask').querySelector('svg').cloneNode(true));
    const more = document.createElement('button');
    more.textContent = '⋯';
    more.className = 'project-compose icon-button';
    more.setAttribute('aria-label', name + ' 项目菜单');
    const menu = () => sidebarMenu.project(p);
    sidebarMenu.attach(row, menu);
    more.onclick = () => sidebarMenu.open(more, menu());
    row.append(toggle, more, compose);
    group.append(row);
    if (expanded) group.append(...taskButtons(p.id, matches, query));
    groups.push(group);
  }
  $('projects').replaceChildren(...groups);
  const matches = chats.filter((c) => c.title.toLowerCase().includes(query));
  $('chatTasks').replaceChildren(...taskButtons('chats', matches, query));
  $('chatSection').hidden = !matches.length;
  machineBrowser.filter(query, archivedOnly);
  $('navigationHint').hidden = !!groups.length || !!matches.length;
  $('navigationHint').textContent = query
    ? '未找到匹配的项目或对话'
    : archivedOnly
      ? '暂无已归档对话'
      : '暂无项目';
  $('taskScope').setAttribute('aria-pressed', String(archivedOnly));
  if (!task && !remoteView && !archivedOnly)
    $('newTask').setAttribute('aria-current', 'page');
  else $('newTask').removeAttribute('aria-current');
}

function controls() {
  const pairLocked = pairPanel.locked(pairState);
  gitSidebar.setLocked(busy || running || pairLocked);
  const closed =
    task && (task.archived || ['merged', 'discarded'].includes(task.state));
  const integrating = !!task?.integrating;
  const locked = busy || !!closed || running || integrating || pairLocked;
  $('prompt').readOnly = !!closed || busy || integrating || pairLocked;
  $('run').disabled =
    busy ||
    !!closed ||
    integrating ||
    pairLocked ||
    (!$('prompt').value.trim() && !chatImages.count());
  $('composerAdd').disabled = busy || !!closed || !!remoteView;
  $('runEngine').disabled = busy || !!closed || task?.lastModel != null || $('pairEnabled').checked;
  $('modelSwitch').disabled = busy || !!closed;
  $('composerPermissions').disabled = busy || !!closed;
  const enqueue = running || queuedInputs.length > 0;
  $('run').title = enqueue ? '加入待发送队列' : '发送消息';
  $('run').setAttribute('aria-label', $('run').title);
  $('run').classList.toggle('enqueue', !!enqueue);
  $('chatMode').disabled = busy || !!task;
  $('run').hidden = false;
  $('stop').hidden = !running;
  $('taskScope').disabled = busy;
  $('baseBranch').disabled = !!task || busy;
  $('projectChoice').disabled = busy;
  $('releaseTree').hidden = !task?.archived || !task.project || !!remoteView;
  if (remoteView) deviceSettings.composerControls(remoteView);
  if (!task) return;
  $('archive').textContent = task.archived ? '恢复任务' : '归档';
  $('archive').disabled = busy || running || integrating || pairPanel.active(pairState);
  $('updateTask').disabled =
    busy || !!closed || running || pairLocked || queuedInputs.length > 0;
  $('updateTask').textContent = integrating ? '处理任务整合' : '更新任务分支';
  for (const id of ['review', 'discard'])
    $(id).disabled = locked || !task.project;
  $('merge').textContent = '合并到 ' + task.target;
  $('merge').disabled =
    locked || !reviewedHere || reviewedHere !== task.reviewed ||
    (pairState?.phase === 'approved' && reviewedHere !== pairState.reviews.at(-1)?.tip);
  const state = (running ? runInfo?.activity || labels.running : labels[task.state]) || '';
  $('detailTitle').title = [task.title, state].filter(Boolean).join(' · ');
  $('detailTitle').classList.toggle('running', running);
  $('state').textContent = state;
  $('state').hidden = !state || state === labels.running || state === labels.open;
}

function display() {
  $('backToChat').hidden = tab === 'chat' || !!remoteView;
  $('chatTab').setAttribute('aria-pressed', String(tab === 'chat'));
  $('logTab').setAttribute('aria-pressed', String(tab === 'log'));
  $('diffTab').setAttribute('aria-pressed', String(tab === 'diff'));
  $('turnPicker').hidden = tab !== 'log' || !runInfo;
  $('chat').hidden = tab !== 'chat';
  $('output').hidden = tab === 'chat';
  const value =
    tab === 'diff'
      ? diff ||
        (reviewedHere
          ? '这个版本没有文件差异。'
          : '生成审阅版本后在此查看差异。')
      : [
          runInfo
            ? labels[runInfo.state] +
              (runInfo.detail ? ' · ' + runInfo.detail : '')
            : '尚无运行记录。',
          log,
        ]
          .filter(Boolean)
          .join('\n\n');
  if (tab !== 'chat' && $('output').textContent !== value)
    $('output').textContent = value;
  controls();
}
async function refreshOutput() {
  if (!task) return;
  const id = task.id,
    turn = selectedRun;
  const version = ++outputVersion;
  const data = await api.output(id, tab === 'log' ? turn : undefined, {
    summary: tab !== 'log',
    cursor: outputCursor,
  });
  if (task?.id !== id || selectedRun !== turn || version !== outputVersion)
    return;
  if (data.unchanged) return;
  pairState = data.pair;
  if (pairState && pairState.owner === id) {
    task.state = pairState.taskState;
    task.reviewed = pairState.savedTip;
    if (!task.reviewed) {
      reviewedHere = null;
      diff = '';
    } else if (reviewedHere !== task.reviewed && pairState.phase === 'approved') {
      const snapshot = await api.savedReview(id);
      if (task?.id !== id || version !== outputVersion) return;
      reviewedHere = snapshot?.tip;
      diff = snapshot?.diff || '';
    }
  }
  pairPanel.render(pairState);
  outputCursor = data.cursor;
  queuedInputs = data.pending || [];
  modelPicker.restore(data.modelOptions, data.lastModel);
  showApproval(id, data.latestId, data.approval);
  questionView.render(id, data.latestId, data.question);
  pendingView.render(id, queuedInputs, data.running ? data.latestId : null, data.queueError);
  runInfo = data.run;
  if (runInfo) runInfo.activity = data.activity;
  const finished = running && !data.running;
  running = data.running;
  showRunningModel(task.engine, data.runningModel, running);
  if (finished) gitSidebar.refresh();
  log = data.log;
  display();
  if (tab === 'chat') await timelineView.refresh(false, data.timelineCursor);
  if (
    tab === 'log' &&
    data.latestId &&
    !Array.from($('turns').options).some(
      (option) => option.value === data.latestId,
    )
  )
    await listTurns();
}
let outputCursor,
  outputVersion = 0,
  queueTask;
let nextHistoryPage;
async function listTurns(more = false) {
  const id = task.id;
  const { rows, remaining, next } = await api.history(
    id,
    more ? nextHistoryPage : Number.MAX_SAFE_INTEGER,
  );
  if (task?.id !== id) return;
  nextHistoryPage = next;
  if (!more) $('turns').replaceChildren();
  else $('turns').querySelector('option[value="more"]')?.remove();
  for (const [index, entry] of rows.entries()) {
    const option = new Option(
      '第 ' + (remaining - index) + ' 轮 · ' + entry.preview,
      entry.id,
    );
    option.title = new Date(entry.started).toLocaleString('zh-CN');
    $('turns').append(option);
  }
  if (
    more ||
    !Array.from($('turns').options).some((o) => o.value === selectedRun)
  )
    selectedRun = rows[0]?.id ?? null;
  if (next) $('turns').append(new Option('加载更早的轮次…', 'more'));
  if (selectedRun) $('turns').value = selectedRun;
}
async function listTasks(wanted = null, projectId, submission = null) {
  const version = ++navigationVersion;
  const restoreTarget = projectId === lastUsedTarget;
  // A remembered send destination can prefill the composer without opening the repository.
  const selectProjectGit = projectId === undefined ? projectGitSelected : !restoreTarget;
  if (projectId === undefined) projectId = project?.id;
  const navigation = await api.navigation(archivedOnly, restoreTarget);
  if (version !== navigationVersion) return;
  remoteView = null;
  projects = navigation.projects;
  chats = navigation.chats;
  showMachineName(navigation.machineName);
  const target = navigation.newChatTarget;
  if (target?.device) return showRemote(target.device, target.group, null, false);
  if (restoreTarget) projectId = target?.project;
  $('remoteActivity').hidden = true;
  document.querySelector('.composer-dock').classList.remove('remote');
  for (const id of ['remoteFeedback', 'remoteEngineChip', 'remoteProjectChip', 'remoteBranchChip']) $(id).hidden = true;
  document.querySelector('.tabs').hidden = false;
  $('rename').hidden = false;
  $('archive').hidden = false;
  $('worktreeRecovery').textContent = navigation.recoveryNotice || '';
  $('worktreeRecovery').hidden = !navigation.recoveryNotice;
  project = projects.find((p) => p.id === projectId);
  const next = (project?.tasks ?? chats).find((t) => t.id === wanted);
  const key = next?.id ?? 'new:' + (project?.id || 'chat');
  selectDraft(key, submission);
  if (project && (next?.id !== task?.id || wanted == null))
    collapsedProjects.delete(project.id);
  if (next?.id !== task?.id) {
    pairState = null;
    pairPanel.render(null);
    outputCursor = null;
    reviewedHere = null;
    diff = '';
    tab = 'chat';
    selectedRun = null;
    running = false;
    log = '';
    runInfo = null;
    if (next?.reviewed) {
      const snapshot = await api.savedReview(next.id);
      if (version !== navigationVersion) return;
      reviewedHere = snapshot.tip;
      diff = snapshot.diff;
      tab = 'diff';
    }
  } else if (reviewedHere && next && !next.reviewed) {
    reviewedHere = null;
    diff = '';
    tab = 'chat';
  }
  task = next;
  void api.viewingTask(task?.id ?? null);
  document.querySelector('.task-header').hidden = !task;
  $('pairBadge').hidden = !$('pairEnabled').checked;
  $('runEngine').value = task
    ? (task.lastModel == null && drafts.get(key)?.agent) || task.engine
    : $('pairEnabled').checked ? 'codex' : engineSettings.preferred();
  engineSettings.modelLabel();
  timelineView.select(
    task
      ? {
          key: 'local/' + task.id,
          local: task.id,
          load: (before) => api.timeline(next.id, before),
        }
      : null,
  );
  if (!task || task.id !== queueTask) {
    queuedInputs = [];
    pendingView.render(null);
    queueTask = task?.id;
  }

  projectGitSelected = !!project && (selectProjectGit || !!task?.project);
  gitSidebar.select(
    task?.project
      ? { type: 'task', id: task.id }
      : projectGitSelected
        ? { type: 'project', id: project.id }
        : null,
    task
      ? '任务工作树 · ' + task.title
      : project
        ? '项目 · ' + projectName(project)
        : '',
  );
  $('empty').hidden = !!task;
  $('details').hidden = !task;
  $('chatMode').value = project ? 'project' : 'chat';
  $('modeChip').hidden = !!task;
  $('firstOpen').hidden = !!task || !!project;
  $('projectChip').hidden = !project;
  $('branchChip').hidden = !project;
  $('pairChoice').hidden = !!task || !project || archivedOnly;
  $('treeKind').textContent = task?.project ? '任务工作树' : '';
  $('branchChip').title = task?.project
    ? '合并目标分支 · ' + task.target
    : '选择任务起点分支';
  $('projectChoice').replaceChildren(
    ...projects.map((p) => new Option(projectName(p), p.id)),
  );
  if (project) {
    $('projectChoice').value = project.id;
    $('projectChip').title = project.folder;
  }
  renderSidebar();
  if (!task) {
    if (project) await loadBranches();
    return;
  }
  if (project)
    $('baseBranch').replaceChildren(
      new Option('→ ' + task.target, task.target),
    );
  $('detailTitle').textContent = task.title;
  $('chatTab').textContent = project ? '任务对话' : '对话记录';
  $('target').textContent = project
    ? '工作树 · ' + task.target
    : '普通对话 · ' + navigation.machineName;
  if (task.forkSource) $('target').textContent += ' · 分叉自「' + task.forkSource + '」';
  $('folder').hidden = !project;
  $('diffTab').hidden = !project;
  $('taskActions').hidden = $('discard').hidden = !project;
  if (tab === 'log') await listTurns();
  await refreshOutput();
}
const isLanding = key => key.startsWith('new:') || key.endsWith('/new');
let landingKey, landingDraft = { text: '' }, landingWriteFailed = false;
function readLanding() {
  if (!landingKey || landingWriteFailed) return landingDraft;
  try {
    const saved = JSON.parse(localStorage.getItem(landingKey));
    landingDraft = typeof saved?.text === 'string' ? saved : { text: '' };
  } catch { /* Keep the in-window draft when storage is unavailable. */ }
  return landingDraft;
}
function writeLanding(text, submission) {
  landingDraft = { text, submission };
  try {
    if (text) localStorage.setItem(landingKey, JSON.stringify(landingDraft));
    else localStorage.removeItem(landingKey);
    landingWriteFailed = false;
  } catch { landingWriteFailed = true; }
}
function markLandingSend(id, prompt) {
  const draft = readLanding();
  if (draft.text.trim() === prompt) writeLanding(draft.text, id);
}
function clearSentLanding(id) {
  if (!landingKey || readLanding().submission !== id) return;
  writeLanding('');
  if (isLanding(draftKey)) $('prompt').value = '';
}
window.addEventListener('storage', event => {
  if (!landingKey || event.key !== landingKey) return;
  landingWriteFailed = false;
  const { text } = readLanding();
  if (isLanding(draftKey) && !$('prompt').readOnly) {
    $('prompt').value = text;
    controls();
  }
});
function selectDraft(key, submission) {
  if (key === draftKey) return;
  showRunningModel(null, null, false);
  if (submission?.creation && !$('prompt').value) drafts.delete(draftKey);
  else drafts.set(draftKey, {
    ...drafts.get(draftKey),
    text: isLanding(draftKey) ? undefined : $('prompt').value,
    permission: permissionMode(),
    agent: draftKey.startsWith('remote/') ? $('remoteEngine').value :
      task && task.lastModel == null ? $('runEngine').value : undefined,
  });
  draftKey = key;
  recall = null;
  const draft = drafts.get(key);
  $('prompt').value = isLanding(key) ? readLanding().text : draft?.text || '';
  $('pairEnabled').checked = false;
  showPermissionMode(draft?.permission ?? submission?.permission);
  $('approvalBox').hidden = true;
  questionView.render(null);
  chatImages.select(key);
}
function showRemote(device, group = deviceSettings.ordinary, remoteTask = null, selectProjectGit = true) {
  ++navigationVersion;
  const key = ['remote', device.id, group.id, remoteTask?.id || 'new'].join('/');
  selectDraft(key);
  remoteView = { key, device: device.id, name: device.name || '远端机器', task: remoteTask?.id, group, remoteTask };
  project = task = pairState = runInfo = selectedRun = reviewedHere = outputCursor = null;
  void api.viewingTask(null);
  running = false;
  queuedInputs = [];
  pendingView.render(null);
  tab = 'chat';
  machineBrowser.reveal(device.id, group, remoteTask);
  deviceSettings.selectComposer(remoteView, device);
  codexUsagePanel.select(null);
  $('newTask').removeAttribute('aria-current');
  $('empty').hidden = !!remoteTask;
  $('details').hidden = !remoteTask;
  document.querySelector('.task-header').hidden = !remoteTask;
  $('backToChat').hidden = true;
  document.querySelector('.composer-dock').classList.add('remote');
  $('remoteActivity').hidden = true;
  $('worktreeRecovery').hidden = true;
  for (const id of [
    'rename',
    'archive',
    'state',
    'folder',
    'turnPicker',
    'output',
  ])
    $(id).hidden = true;
  document.querySelector('.tabs').hidden = true;
  $('taskActions').hidden = $('discard').hidden = true;
  pairPanel.render(null);
  $('detailTitle').textContent = $('detailTitle').title = remoteTask?.title || '';
  $('detailTitle').classList.remove('running');
  deviceSettings.updateDevice(remoteView, device);
  const git = selectProjectGit && group.id !== deviceSettings.general &&
    { device: device.id, type: remoteTask ? 'task' : 'project', id: remoteTask?.id || group.id };
  gitSidebar.select(git, remoteView.name + ' · ' + (remoteTask?.title || group.name) + ' · 只读');
  $('chat').hidden = false;
  timelineView.select(remoteTask ? {
    key: 'remote/' + device.id + '/' + remoteTask.id,
    load: (before) => api.remoteTurns(device.id, remoteTask.id, before),
  } : null);
  renderSidebar();
  timelineView.refresh();
  remoteActivity.refresh();
}
function preferredBaseBranch(names, previous, defaultBranch, current) {
  return [previous, defaultBranch, 'main', 'master', current].find(name => names.includes(name)) || names[0] || '';
}
async function loadBranches() {
  const projectId = project.id;
  const previous =
    $('baseBranch').dataset.project === project.id && $('baseBranch').value;
  $('baseBranch').replaceChildren();
  const { names, current, mainWorktree } = await api.branches(projectId);
  if (project?.id !== projectId || task) return;
  $('treeKind').textContent = mainWorktree ? '主工作树' : '关联工作树';
  $('baseBranch').replaceChildren(
    ...names.map((name) => new Option(name, name)),
  );
  $('baseBranch').dataset.project = project.id;
  $('baseBranch').value = preferredBaseBranch(names, previous, project.defaultBranch, current);
}
async function openProject() {
  const p = await api.openProject();
  if (p) await listTasks(null, p.id);
  return !!p;
}
$('projectChoice').onchange = () =>
  action(() => listTasks(null, $('projectChoice').value));
$('chatMode').onchange = () =>
  action(async () => {
    $('composerActions').hidePopover();
    if ($('chatMode').value === 'chat') await listTasks(null, null);
    else if (projects.length) await listTasks(null, projects[0].id);
    else if (!(await openProject())) $('chatMode').value = 'chat';
  });
$('taskScope').onclick = () =>
  action(async () => {
    archivedOnly = !archivedOnly;
    await listTasks();
  });
$('machineMenu').addEventListener('click', (event) => {
  if (event.target.closest('button')) $('machineMenu').hidePopover();
});
$('newTask').onclick = () =>
  action(async () => {
    archivedOnly = false;
    $('sidebarSearch').value = '';
    await listTasks(null, lastUsedTarget);
    $('prompt').focus();
  });
$('taskMenu').addEventListener('click', (event) => {
  if (event.target.closest('button')) $('taskMenu').hidePopover();
});
$('backToChat').onclick = () => $('chatTab').click();
$('pairEnabled').onchange = () => {
  const enabled = $('pairEnabled').checked;
  $('pairBadge').hidden = !enabled;
  $('runEngine').value = enabled ? 'codex' : engineSettings.preferred();
  engineSettings.modelLabel();
  controls();
};
for (const id of ['openProject', 'firstOpen'])
  $(id).onclick = () => action(openProject);
$('composerActions').addEventListener(
  'click',
  (e) => {
    if (e.target.closest('button')) $('composerActions').hidePopover();
  },
  true,
);
function permissionMode() {
  return $('permissionInfo').querySelector('input:checked').value;
}
function showPermissionMode(mode) {
  const input = $('permissionInfo').querySelector(
    mode ? `input[value="${mode}"]` : 'input[checked]',
  );
  input.checked = true;
  const trigger = $('composerPermissions');
  trigger.dataset.mode = input.value;
  trigger.title = '运行权限 · ' + input.parentElement.textContent.trim();
  trigger.setAttribute('aria-label', trigger.title);
}
showPermissionMode();
function closePermissionMenu() {
  $('permissionInfo').hidePopover();
  $('composerPermissions').focus();
}
$('permissionInfo').onchange = () => showPermissionMode(permissionMode());
$('permissionInfo').onclick = (event) => {
  if (event.target.matches('input') && event.detail) closePermissionMenu();
};
$('permissionInfo').onkeydown = (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    closePermissionMenu();
  }
};
$('permissionInfo').ontoggle = (event) => {
  if (event.newState === 'open')
    $('permissionInfo').querySelector('input:checked').focus();
};
function showApproval(taskId, run, approval) {
  $('approvalBox').hidden = !approval;
  if (!approval) return;
  $('approvalTitle').textContent = approval.title;
  $('approvalDetail').textContent = approval.detail;
  function answer(allow) {
    return action(async () => {
      await api.answerApproval(taskId, run, approval.id, allow);
      await refreshOutput();
    });
  }
  $('allowApproval').onclick = () => answer(true);
  $('denyApproval').onclick = () => answer(false);
}
function search(open) {
  $('searchToggle').setAttribute('aria-expanded', String(open));
  $('sidebarSearch').hidden = !open;
  if (open) $('sidebarSearch').focus();
  else {
    $('sidebarSearch').value = '';
    renderSidebar();
    $('searchToggle').focus();
  }
}
$('searchToggle').onclick = () => search($('sidebarSearch').hidden);
$('sidebarSearch').oninput = renderSidebar;
$('sidebarSearch').onkeydown = (e) => {
  if (e.key === 'Escape') search(false);
};
function collapseRail(collapse) {
  document.body.classList.toggle('compact-rail', collapse);
  $('workspaceRail').inert = collapse;
  $('expandRail').hidden = !collapse;
  $(collapse ? 'expandRail' : 'collapseRail').focus();
}
$('collapseRail').onclick = () => collapseRail(true);
$('expandRail').onclick = () => collapseRail(false);

$('rename').onclick = () => sidebarMenu.renameTask(task);
$('releaseTree').onclick = () =>
  action(async () => {
    if (confirm('回收此归档任务的干净工作树？恢复任务时将从保留的分支重建。')) {
      await api.releaseTree(task.id);
      $('releaseTree').hidden = true;
    }
  });
$('archive').onclick = () =>
  action(async () => {
    const archived = !task.archived;
    await api.setArchived(task.id, archived);
    if (!archived) archivedOnly = false;
    await listTasks(archived ? null : task.id);
  });
let composerOwner, composerDatabase, composerKey;
async function composerRecord(method, value, key = composerKey) {
  composerDatabase ||= await new Promise((resolve, reject) => {
    const open = indexedDB.open('tarscase-composer', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('sending');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return new Promise((resolve, reject) => {
    const tx = composerDatabase.transaction(
      'sending',
      method.startsWith('get') ? 'readonly' : 'readwrite',
    );
    const store = tx.objectStore('sending');
    const op =
      method === 'put'
        ? store.put(value, key)
        : method === 'getAllKeys' ? store.getAllKeys() : store[method](key);
    tx.oncomplete = () => resolve(op.result);
    tx.onabort = () => reject(tx.error || Error('无法保存发送记录。'));
  });
}
async function finishComposer(request, hold, key = composerKey) {
  const result = await api.submitComposer(composerOwner, request, hold);
  await composerRecord('delete', undefined, key);
  if (result.agentFixed) {
    if (task?.id === request.task) await listTasks(task.id, task.project);
    throw Error('该对话已固定 Agent，请核对模型后重新发送。');
  }
  if (request.creation) clearSentLanding(request.id);
  return result;
}
async function sendMessage() {
  const typed = $('prompt').value.trim();
  const message = typed || (chatImages.count() ? '请看图。' : '');
  if (!message || remoteView) return;
  const engine = $('runEngine').value;
  const engineTaskId = task?.engine === engine ? task.id : null;
  const permission = permissionMode();
  if (!(await engineSettings.ready(engine, engineTaskId))) {
    await engineSettings.openForSend(engine, engineTaskId);
    return;
  }
  const paired = !task && !!project && $('pairEnabled').checked;
  if (paired && !(await engineSettings.ready('claude'))) {
    await engineSettings.open('claude');
    return;
  }
  if (engine === 'deepseek' && chatImages.count())
    throw Error('DeepSeek 当前支持文本消息，请先移除图片。');
  const saved = await composerRecord('get');
  const modelOptions = await modelPicker.forSend(saved);
  const id = saved?.id || crypto.randomUUID();
  const request = {
    id,
    task: task?.id || id,
    prompt: message,
    images: await chatImages.bytes(),
    permission,
    options: modelOptions,
    ...(task && (saved ? saved.firstAgent : task.lastModel == null) && { firstAgent: engine }),
    creation: task
      ? null
      : {
          project: project?.id || null,
          branch: project ? $('baseBranch').value : null,
          engine,
          ...(paired && { reviewWithClaude: true }),
        },
  };
  if (!saved) {
    if (request.creation) markLandingSend(id, typed);
    await composerRecord('put', request);
  }
  if (saved) {
    // Resolve the original payload before admitting edits or an intentional second send.
    const same =
      JSON.stringify({ ...request, images: null }) ===
        JSON.stringify({ ...saved, images: null }) &&
      saved.images.length === request.images.length &&
      request.images.every(
        (img, i) =>
          img.length === saved.images[i].length &&
          img.every((v, j) => v === saved.images[i][j]),
      );
    if (same && saved.creation) markLandingSend(saved.id, typed);
    const result = await finishComposer(saved, true);
    if (!same)
      throw Error(
        '原发送编号绑定了不同的内容。原消息已找回，可以单独发送当前草稿。',
      );
    modelPicker.submitted(saved);
    chatImages.clear();
    $('prompt').value = '';
    await listTasks(result.id, result.project, saved);
    return;
  }
  await finishComposer(request, false);
  modelPicker.submitted(request);
  const target = request.task;
  archivedOnly = false;
  selectedRun = null;
  chatImages.clear();
  if ($('prompt').value.trim() === typed) $('prompt').value = '';
  reviewedHere = null;
  diff = '';
  tab = 'chat';
  await listTasks(target, project?.id, request);
  $('prompt').focus();
}
$('prompt').oninput = () => {
  if (landingKey && isLanding(draftKey)) writeLanding($('prompt').value);
  controls();
};
$('composer').onsubmit = (e) => {
  e.preventDefault();
  if ($('run').disabled) return;
  if (remoteView) deviceSettings.send(remoteView);
  else action(sendMessage);
};
$('prompt').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229)
    return;
  e.preventDefault();
  $('composer').requestSubmit();
};
$('prompt').addEventListener('keydown', (e) => {
  if (!['ArrowUp', 'ArrowDown'].includes(e.key) || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
  const prompt = $('prompt');
  if (recall?.text !== prompt.value) recall = null;
  if (!recall && (e.key !== 'ArrowUp' || prompt.value || prompt.readOnly || chatImages.count())) return;
  const prompts = timelineView.prompts();
  const index = (recall?.index ?? -1) + (e.key === 'ArrowUp' ? 1 : -1);
  if (recall || index < prompts.length) e.preventDefault();
  if (index >= prompts.length) return;
  recall = index < 0 ? null : { index, text: prompts[index] };
  prompt.value = recall?.text ?? '';
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  controls();
});

$('stop').onclick = () =>
  action(async () => {
    await api.stop(task.id);
    await refreshOutput();
  });
$('folder').onclick = () => action(() => api.folder(task.id));
api.onOpenTask(url => {
  if (busy) return api.openConversationWindow(url).catch(showError);
  return action(() => sidebarMenu.follow(url));
});
$('merge').onclick = () =>
  action(async () => {
    await api.merge(task.id);
    await listTasks(task.id);
  });
$('discard').onclick = () =>
  action(async () => {
    if (confirm('放弃这个任务？工作树和分支会保留，原项目不会合并这些改动。')) {
      await api.discard(task.id);
      await listTasks(task.id);
    }
  });
for (const name of ['chat', 'log', 'diff']) {
  $(name + 'Tab').onclick = () => {
    tab = name;
    display();
    if (name === 'log')
      action(async () => {
        await listTurns();
        await refreshOutput();
      });
    if (name === 'chat') timelineView.refresh();
  };
}
$('turns').onchange = () => {
  if ($('turns').value === 'more')
    return action(async () => {
      await listTurns(true);
      await refreshOutput();
    });
  selectedRun = $('turns').value;
  refreshOutput().catch(showError);
};
window.addEventListener(
  'workspaceOpened',
  () =>
    action(async () => {
      await engineSettings.loadModels();
      const { account } = await api.accountStatus();
      composerOwner = account.provider + ':' + account.id;
      landingKey = 'tarscase:landingDraft:' + composerOwner;
      $('prompt').value = readLanding().text;
      const view = await api.windowConversation?.();
      composerKey = view?.slot ? [composerOwner, view.epoch, view.slot] : composerOwner;
      if (view && !view.slot) {
        for (const key of await composerRecord('getAllKeys'))
          if (Array.isArray(key) && key[0] === composerOwner && key[1] !== view.epoch) {
            const pending = await composerRecord('get', undefined, key);
            if (pending) await finishComposer(pending, true, key).catch(showError);
          }
      }
      const saved = await composerRecord('get');
      let previous;
      try {
        previous = saved
          ? await finishComposer(saved, true)
          : !view?.target && await api.reconnectTask();
      } catch (error) {
        showError(error);
      }
      if (view?.target) {
        try { await sidebarMenu.follow(view.target); }
        catch (error) { await listTasks(); showError(error); }
      } else if (previous) await listTasks(previous.id, previous.project, saved);
      else await listTasks(null, lastUsedTarget);
      if (document.activeElement === document.body) $('prompt').focus();
    }),
  { once: true },
);
let polling = false;
setInterval(async () => {
  if (!task || (!running && !queuedInputs.length && !pairPanel.active(pairState)) || busy || polling) return;
  if (running && tab === 'chat') timelineView.tick();
  polling = true;
  try {
    await refreshOutput();
  } catch (e) {
    showError(e);
  } finally {
    polling = false;
  }
}, 1200);
