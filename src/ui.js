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
  log = '',
  diff = '',
  tab = 'log',
  busy = false;
let reviewedHere = null;
const drafts = new Map();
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
function buttons(list, container, selected, label, select) {
  const entries = list.map((item) => {
    const b = document.createElement('button');
    b.textContent = label(item);
    b.classList.toggle('sel', item.id === selected);
    if (item.state) {
      const s = document.createElement('small');
      s.textContent = labels[item.state];
      b.append(s);
    }
    b.onclick = () => action(() => select(item));
    return b;
  });
  $(container).replaceChildren(...entries);
}
function controls() {
  if (!task) return;
  const closed = ['merged', 'discarded'].includes(task.state),
    running = runInfo?.state === 'running';
  for (const id of ['run', 'review', 'discard', 'prompt'])
    $(id).disabled = busy || closed || running;
  $('stop').hidden = !running;
  $('merge').disabled =
    busy ||
    closed ||
    running ||
    !reviewedHere ||
    reviewedHere !== task.reviewed;
  $('state').textContent = labels[running ? 'running' : task.state] || '';
}
function display() {
  $('logTab').setAttribute('aria-pressed', String(tab === 'log'));
  $('diffTab').setAttribute('aria-pressed', String(tab === 'diff'));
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
  if ($('output').textContent !== value) $('output').textContent = value;
  controls();
}
async function refreshOutput() {
  if (!task) return;
  const id = task.id,
    data = await api.output(id);
  if (task?.id !== id) return;
  runInfo = data.run;
  log = data.log;
  display();
}
async function listTasks(wanted) {
  const tasks = await api.tasks(project.id);
  const next = tasks.find((t) => t.id === wanted);
  buttons(
    tasks,
    'tasks',
    next?.id,
    (t) => t.title,
    (t) => listTasks(t.id),
  );
  if (next?.id !== task?.id) {
    if (task) drafts.set(task.id, $('prompt').value);
    reviewedHere = null;
    diff = '';
    tab = 'log';
    log = '';
    runInfo = null;
    $('prompt').value = drafts.get(next?.id) || '';
    if (next?.reviewed) {
      const snapshot = await api.savedReview(next.id);
      reviewedHere = snapshot.tip;
      diff = snapshot.diff;
      tab = 'diff';
    }
  }
  task = next;
  $('details').hidden = !task;
  $('pickTask').hidden = !!task;
  if (!task) return;
  $('detailTitle').textContent = task.title;
  $('target').textContent = '目标分支 · ' + task.target;
  await refreshOutput();
}
async function selectProject(p) {
  project = p;
  buttons(
    await api.projects(),
    'projects',
    p?.id,
    (item) => item.folder.split(/[\\/]/).pop(),
    selectProject,
  );
  $('empty').hidden = !!p;
  $('project').hidden = !p;
  if (!p) return;
  $('projectTitle').textContent = p.folder.split(/[\\/]/).pop();
  $('projectPath').textContent = p.folder;
  $('projectLabel').textContent = $('projectTitle').textContent;
  const tasks = await api.tasks(p.id);
  await listTasks(tasks[0]?.id);
}
async function openProject() {
  const p = await api.openProject();
  if (p) await selectProject(p);
}
for (const id of ['openProject', 'firstOpen'])
  $(id).onclick = () => action(openProject);
$('createForm').onsubmit = (e) => {
  e.preventDefault();
  action(async () => {
    const t = await api.create(project.id, $('taskTitle').value);
    $('taskTitle').value = '';
    await listTasks(t.id);
  });
};
$('chooseCodex').onclick = () =>
  action(async () => {
    await api.chooseCodex();
    await cli();
  });
async function cli() {
  const file = await api.codexPath();
  $('cliState').textContent = file ? 'CLI 已就绪' : '尚未选择可执行文件';
  $('cliState').title = file;
}
$('run').onclick = () =>
  action(async () => {
    await api.run(task.id, $('prompt').value);
    reviewedHere = null;
    tab = 'log';
    await listTasks(task.id);
  });
$('stop').onclick = () =>
  action(async () => {
    if (confirm('停止这次 Codex 运行？工作树中的改动将保留。'))
      await api.stop(task.id);
    await refreshOutput();
  });
$('folder').onclick = () => action(() => api.folder(task.id));
$('review').onclick = () =>
  action(async () => {
    const r = await api.review(task.id);
    reviewedHere = r.tip;
    diff = r.diff;
    tab = 'diff';
    await listTasks(task.id);
  });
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
$('logTab').onclick = () => {
  tab = 'log';
  display();
};
$('diffTab').onclick = () => {
  tab = 'diff';
  display();
};
action(async () => {
  await cli();
  const items = await api.projects();
  await selectProject(items[0]);
});
let polling = false;
setInterval(async () => {
  if (!task || busy || polling) return;
  polling = true;
  try {
    await refreshOutput();
  } catch (e) {
    showError(e);
  } finally {
    polling = false;
  }
}, 1200);
