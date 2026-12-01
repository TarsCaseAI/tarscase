const api = window.studio;
const $ = (id) => document.getElementById(id);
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
let projects = [];
let chats = [];
let draftKey = 'new:chat';
const expandedProjects = new Set();
const basename = (folder) => folder.split(/[\\/]/).pop() || folder;
let archivedOnly = false;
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
function taskButton(t) {
  const button = navButton(t.title, () => listTasks(t.id, t.project));
  button.className = 'nav-task';
  button.title = t.title + ' · ' + labels[t.state];
  if (t.id === task?.id) button.setAttribute('aria-current', 'page');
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
  const recent = [];
  for (const p of projects) {
    const name = basename(p.folder);
    const matches = name.toLowerCase().includes(query)
      ? p.tasks
      : p.tasks.filter((t) => t.title.toLowerCase().includes(query));
    if (
      (archivedOnly || !name.toLowerCase().includes(query)) &&
      !matches.length
    )
      continue;
    recent.push(...matches);
    const group = document.createElement('section');
    const row = document.createElement('div');
    row.className = 'project-row';
    const expanded = !!query || expandedProjects.has(p.id);
    const toggle = navButton('', () => {
      if (expandedProjects.has(p.id)) expandedProjects.delete(p.id);
      else expandedProjects.add(p.id);
      renderSidebar();
    });
    toggle.className = 'folder-toggle';
    const icon = $('openProject').querySelector('svg').cloneNode(true);
    icon.querySelector('use').setAttribute('href', expanded ? '#ci-folder-open' : '#ci-folder');
    toggle.append(icon);
    toggle.setAttribute('aria-label', (expanded ? '折叠 ' : '展开 ') + name);
    toggle.setAttribute('aria-expanded', String(expanded));
    const label = navButton(name, () => listTasks(null, p.id));
    label.title = p.folder;
    row.append(toggle, label);
    group.append(row);
    if (expanded) group.append(...taskButtons(p.id, matches, query));
    groups.push(group);
  }
  $('projects').replaceChildren(...groups);
  const matches = chats.filter((c) => c.title.toLowerCase().includes(query));
  $('chatTasks').replaceChildren(...taskButtons('chats', matches, query));
  $('chatSection').hidden = !matches.length;
  machineBrowser.filter(query, archivedOnly);
  recent.sort((a, b) => b.created - a.created);
  $('recentTasks').replaceChildren(
    ...recent.slice(0, 5).map((t) => {
      const button = taskButton(t);
      const title = document.createElement('span');
      title.textContent = t.title;
      const date = document.createElement('time');
      date.dateTime = new Date(t.created).toISOString();
      date.textContent = new Date(t.created).toLocaleDateString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
      });
      button.replaceChildren(title, date);
      return button;
    }),
  );
  $('recentSection').hidden = !recent.length || !!query;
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
function activitySummary() {
  const tasks = [...chats, ...projects.flatMap((p) => p.tasks)];
  const today = new Date();
  const buckets = new Map();
  for (let offset = 6; offset >= 0; offset--) {
    const day = new Date(today);
    day.setDate(day.getDate() - offset);
    buckets.set(day.toDateString(), 0);
  }
  for (const t of tasks) {
    const day = new Date(t.created).toDateString();
    if (buckets.has(day)) buckets.set(day, buckets.get(day) + 1);
  }
  const counts = [...buckets.values()];
  $('homeCounts').textContent =
    projects.length +
    ' 个项目 · ' +
    tasks.length +
    (archivedOnly ? ' 个已归档对话' : ' 个对话');
  $('activityDays').replaceChildren(
    ...counts.map((count) => {
      const dot = document.createElement('i');
      if (count) dot.className = 'active';
      return dot;
    }),
  );
  $('weekTotal').textContent =
    counts.reduce((total, n) => total + n, 0) + ' 个新对话';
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
  $('composerAdd').disabled = busy || !!closed;
  $('runEngine').disabled = busy || !!task || $('pairEnabled').checked;
  $('modelSwitch').disabled = busy || !!closed;
  $('composerPermissions').disabled = busy || !!closed;
  $('voiceInput').disabled = busy || !!closed;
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
  if (!task) return;
  $('archive').textContent = task.archived ? '恢复任务' : '归档';
  $('archive').disabled = busy || running || integrating || pairPanel.active(pairState);
  $('updateTask').disabled =
    busy || !!closed || running || pairLocked || queuedInputs.length > 0;
  $('updateTask').textContent = integrating ? '处理任务整合' : '更新任务分支';
  for (const id of ['review', 'discard'])
    $(id).disabled = locked || !task.project;
  $('merge').disabled =
    locked || !reviewedHere || reviewedHere !== task.reviewed ||
    (pairState?.phase === 'approved' && reviewedHere !== pairState.reviews.at(-1)?.tip);
  $('state').textContent =
    (running ? runInfo?.activity || labels.running : labels[task.state]) || '';
  $('state').hidden = task.project === null && !running;
}

function display() {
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
  modelPicker.restore(data.modelOptions);
  showApproval(id, data.latestId, data.approval);
  pendingView.render(id, queuedInputs, data.running, data.queueError);
  runInfo = data.run;
  if (runInfo) runInfo.activity = data.activity;
  const finished = running && !data.running;
  running = data.running;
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
async function listTasks(wanted = null, projectId = project?.id) {
  remoteView = null;
  $('remoteActivity').hidden = true;
  document.querySelector('.composer-dock').hidden = false;
  document.querySelector('.tabs').hidden = false;
  $('rename').hidden = false;
  $('archive').hidden = false;
  const navigation = await api.navigation(archivedOnly);
  $('worktreeRecovery').textContent = navigation.recoveryNotice || '';
  $('worktreeRecovery').hidden = !navigation.recoveryNotice;
  projects = navigation.projects;
  chats = navigation.chats;
  $('machineName').textContent = navigation.machineName;
  $('composerMachine').textContent = navigation.machineName;
  $('composerDevice').title = navigation.machineName + ' · 管理机器';
  project = projects.find((p) => p.id === projectId);
  const next = (project?.tasks ?? chats).find((t) => t.id === wanted);
  const key = next?.id ?? 'new:' + (project?.id || 'chat');
  if (key !== draftKey) {
    $('pairEnabled').checked = false;
    drafts.set(draftKey, {
      text: $('prompt').value,
      permission: permissionMode(),
    });
    draftKey = key;
    const draft = drafts.get(key);
    $('prompt').value = draft?.text || '';
    showPermissionMode(draft?.permission || 'ask');
    $('approvalBox').hidden = true;
    chatImages.select(key);
  }
  if (project) expandedProjects.add(project.id);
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
  $('remoteContinue').hidden = true;
  $('runEngine').value = task?.engine || ($('pairEnabled').checked ? 'codex' : engineSettings.preferred());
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

  gitSidebar.select(
    task?.project
      ? { type: 'task', id: task.id }
      : project
        ? { type: 'project', id: project.id }
        : null,
    task
      ? '任务工作树 · ' + task.title
      : project
        ? '项目 · ' + basename(project.folder)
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
    ...projects.map((p) => new Option(basename(p.folder), p.id)),
  );
  if (project) {
    $('projectChoice').value = project.id;
    $('projectChip').title = project.folder;
  }
  renderSidebar();
  activitySummary();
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
  $('taskActions').hidden = !project;
  if (tab === 'log') await listTurns();
  await refreshOutput();
}
async function showRemote(device, group, remoteTask) {
  await listTasks(null, null);
  remoteView = { device: device.id, task: remoteTask.id, group, remoteTask };
  $('newTask').removeAttribute('aria-current');
  $('empty').hidden = true;
  $('details').hidden = false;
  document.querySelector('.composer-dock').hidden = true;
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
  $('taskActions').hidden = true;
  pairPanel.render(null);
  $('detailTitle').textContent = remoteTask.title;
  machineBrowser.remoteControls(device);
  $('chat').hidden = false;
  timelineView.select({
    key: 'remote/' + device.id + '/' + remoteTask.id,
    load: (before) => api.remoteTurns(device.id, remoteTask.id, before),
  });
  renderSidebar();
  await timelineView.refresh();
  await remoteActivity.refresh();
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
  if (names.includes(previous)) $('baseBranch').value = previous;
  else if (names.includes(current)) $('baseBranch').value = current;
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
$('newTask').onclick = () =>
  action(async () => {
    archivedOnly = false;
    $('sidebarSearch').value = '';
    await listTasks(null, null);
    $('prompt').focus();
  });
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
  const input = $('permissionInfo').querySelector(`input[value="${mode}"]`);
  input.checked = true;
  const trigger = $('composerPermissions');
  trigger.dataset.mode = mode;
  trigger.title = '运行权限 · ' + input.parentElement.textContent.trim();
  trigger.setAttribute('aria-label', trigger.title);
}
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
$('voiceHelp').addEventListener('toggle', (e) => {
  if (e.newState === 'open') $('prompt').focus({ preventScroll: true });
});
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

$('rename').onclick = () => {
  $('newTitle').value = task.title;
  $('renameDialog').showModal();
  $('newTitle').select();
};
$('cancelRename').onclick = () => $('renameDialog').close();
$('renameForm').onsubmit = (event) => {
  event.preventDefault();
  action(async () => {
    const title = $('newTitle').value.trim();
    if (!title) {
      $('newTitle').focus();
      return;
    }
    await api.renameTask(task.id, title);
    $('renameDialog').close();
    await listTasks(task.id);
  });
};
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
let composerOwner, composerDatabase;
async function composerRecord(method, value) {
  composerDatabase ||= await new Promise((resolve, reject) => {
    const open = indexedDB.open('tarscase-composer', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('sending');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return new Promise((resolve, reject) => {
    const tx = composerDatabase.transaction(
      'sending',
      method === 'get' ? 'readonly' : 'readwrite',
    );
    const store = tx.objectStore('sending');
    const op =
      method === 'put'
        ? store.put(value, composerOwner)
        : store[method](composerOwner);
    tx.oncomplete = () => resolve(op.result);
    tx.onabort = () => reject(tx.error || Error('无法保存发送记录。'));
  });
}
async function finishComposer(request, hold) {
  const result = await api.submitComposer(composerOwner, request, hold);
  await composerRecord('delete');
  return result;
}
async function sendMessage() {
  const typed = $('prompt').value.trim();
  const message = typed || (chatImages.count() ? '请看图。' : '');
  if (!message || remoteView) return;
  const engine = task?.engine || $('runEngine').value;
  const permission = permissionMode();
  const modelOptions = modelPicker.snapshot();
  if (!(await engineSettings.ready(engine, task?.id))) {
    await engineSettings.open(engine, task?.id);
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
  const id = saved?.id || crypto.randomUUID();
  const request = {
    id,
    task: task?.id || id,
    prompt: message,
    images: await chatImages.bytes(),
    permission,
    options: modelOptions,
    creation: task
      ? null
      : {
          project: project?.id || null,
          branch: project ? $('baseBranch').value : null,
          engine,
          ...(paired && { reviewWithClaude: true }),
        },
  };
  if (!saved) await composerRecord('put', request);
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
    const result = await finishComposer(saved, true);
    if (!same)
      throw Error(
        '原发送编号绑定了不同的内容。原消息已找回，可以单独发送当前草稿。',
      );
    chatImages.clear();
    $('prompt').value = '';
    await listTasks(result.id, result.project);
    return;
  }
  await finishComposer(request, false);
  const target = request.task;
  archivedOnly = false;
  selectedRun = null;
  chatImages.clear();
  if ($('prompt').value.trim() === typed) $('prompt').value = '';
  reviewedHere = null;
  diff = '';
  tab = 'chat';
  await listTasks(target, project?.id);
  $('prompt').focus();
}
$('prompt').oninput = controls;
$('composer').onsubmit = (e) => {
  e.preventDefault();
  if (!$('run').disabled) action(sendMessage);
};
$('prompt').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229)
    return;
  e.preventDefault();
  $('composer').requestSubmit();
};

$('stop').onclick = () =>
  action(async () => {
    if (confirm('停止这次运行？工作树中的改动将保留。'))
      await api.stop(task.id);
    await refreshOutput();
  });
$('folder').onclick = () => action(() => api.folder(task.id));
$('merge').onclick = () =>
  action(async () => {
    if (confirm('将已审阅的版本合并到 ' + task.target + '？')) {
      await api.merge(task.id);
      await listTasks(task.id);
    }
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
      const saved = await composerRecord('get');
      let previous;
      try {
        previous = saved
          ? await finishComposer(saved, true)
          : await api.reconnectTask();
      } catch (error) {
        showError(error);
      }
      await listTasks(previous?.id, previous?.project);
      await engineSettings.openFirstRun();
      if (document.activeElement === document.body) $('prompt').focus();
    }),
  { once: true },
);
let polling = false;
setInterval(async () => {
  if (!task || (!running && !queuedInputs.length && !pairPanel.active(pairState)) || busy || polling) return;
  polling = true;
  try {
    await refreshOutput();
  } catch (e) {
    showError(e);
  } finally {
    polling = false;
  }
}, 1200);
