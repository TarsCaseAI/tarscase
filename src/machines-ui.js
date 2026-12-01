const machineBrowser = (() => {
  let devices = [],
    query = '',
    archive = false,
    request = 0,
    revision = 0;
  const expanded = new Set(),
    folders = new Set(),
    cache = new Map(),
    pending = new Set(),
    errors = new Map();
  function node(tag, text) {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  }
  function toggle(set, key) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  }
  function actionButton(text, handler) {
    const b = node('button', text);
    b.type = 'button';
    b.onclick = handler;
    return b;
  }
  function presence(d) {
    return d.online == null ? '状态未知' : d.online ? '在线' : '离线';
  }
  async function load(id) {
    if (pending.has(id)) return;
    pending.add(id);
    try {
      cache.set(id, await api.remoteCatalog(id));
      errors.delete(id);
    } catch (e) {
      errors.set(id, errorText(e));
    } finally {
      pending.delete(id);
      draw();
    }
  }
  function draw() {
    const sections = devices.map((device) => {
      const section = document.createElement('section');
      const show = expanded.has(device.id) || !!query;
      const title = actionButton('', () => {
        toggle(expanded, device.id);
        if (expanded.has(device.id)) load(device.id);
        draw();
      });
      title.className = 'remote-machine';
      sidebarMenu.attach(title, () => sidebarMenu.machine(device));
      title.setAttribute('aria-expanded', String(show));
      title.append(node('span', device.name), node('small', presence(device)));
      title.title =
        '最近在线 · ' + new Date(device.seen).toLocaleString('zh-CN');
      section.append(title);
      if (!show) return section;
      if (device.online && device.engines?.length)
        section.append(
          actionButton('在此机器新建任务', () =>
            action(() => deviceSettings.openRemote(device)),
          ),
        );
      if (errors.has(device.id))
        section.append(node('p', errors.get(device.id)));
      const projects = cache.get(device.id);
      if (!projects) {
        if (!errors.has(device.id)) section.append(node('p', '正在读取项目…'));
        return section;
      }
      if (!projects.length) section.append(node('p', '暂无项目'));
      for (const project of projects) {
        const match = project.name.toLowerCase().includes(query);
        const tasks = project.tasks.filter(
          (t) =>
            t.archived === archive &&
            (match || t.title.toLowerCase().includes(query)),
        );
        if ((archive || !match) && !tasks.length) continue;
        const key = device.id + '/' + project.id,
          open = folders.has(key) || !!query;
        const row = node('div', '');
        row.className = 'project-row';
        row.append(projectFolderButton(project.name, open, () => {
          toggle(folders, key);
          draw();
        }));
        sidebarMenu.attach(row, () => {
          const entries = [['刷新项目', 'refresh', () => load(device.id)]];
          if (device.online && device.engines?.length)
            entries.unshift(['在此项目新建任务', 'compose', () => deviceSettings.openRemote(device, project)]);
          return entries;
        });
        section.append(row);
        if (open)
          for (const task of tasks) {
            const b = actionButton(task.title, () =>
              action(() => showRemote(device, project, task)),
            );
            b.className = 'nav-task';
            sidebarMenu.attach(b, () => sidebarMenu.conversation(task, device.id));
            if (remoteView?.device === device.id && remoteView.task === task.id)
              b.setAttribute('aria-current', 'page');
            section.append(b);
          }
      }
      return section;
    });
    $('remoteMachines').replaceChildren(...sections);
  }
  async function refresh(sync = false) {
    if ($('workspaceMain').hidden) return;
    const version = ++request;
    try {
      const state = await api.machineDirectory(sync);
      if (version !== request) return;
      devices = state.devices.filter((d) => d.id !== state.localId);
      deviceSettings.render(state);
      $('syncInfo').textContent = state.error
        ? '连接异常'
        : state.configured ? state.devices.length + ' 台' : '';
      $('machineNotice').hidden = !state.error;
      $('machineNotice').textContent = state.error || '';
      draw();
      if (
        !remoteView &&
        !busy &&
        state.revision !== undefined &&
        state.revision !== revision
      ) {
        revision = state.revision;
        await listTasks(task?.id || null);
      }
      if (state.error) return;
      for (const d of devices) if (expanded.has(d.id) || query) load(d.id);
      if (remoteView) {
        remoteControls(devices.find((d) => d.id === remoteView.device));
        await timelineView.refresh();
      }
    } catch (e) {
      if (version === request) {
        $('syncInfo').textContent = '连接异常';
        $('machineNotice').hidden = false;
        $('machineNotice').textContent = errorText(e);
      }
    }
  }
  function filter(text, archived) {
    query = text;
    archive = archived;
    draw();
    if (query) for (const d of devices) if (!cache.has(d.id)) load(d.id);
  }
  $('refreshMachines').onclick = () => refresh(true);
  window.addEventListener(
    'workspaceOpened',
    () => {
      refresh(true);
      const wake = () => {
        if (!document.hidden)
          refresh(true).then(() => remoteActivity.refresh());
      };
      window.addEventListener('online', wake);
      window.addEventListener('focus', wake);
      document.addEventListener('visibilitychange', wake);
      setInterval(() => refresh(), 20000);
    },
    { once: true },
  );
  function remoteControls(device) {
    if (!remoteView) return;
    const { group, remoteTask } = remoteView;
    const can =
      !!device?.online &&
      device.engines?.includes(remoteTask.engine || 'codex') &&
      !remoteTask.archived &&
      ['open', 'review'].includes(remoteTask.state);
    $('target').textContent = (device?.name || '远端机器') + ' / ' + group.name;
    $('remoteContinue').hidden = !can;
    $('remoteContinue').onclick = () =>
      action(() => deviceSettings.openRemote(device, group, remoteTask));
  }
  function reset() {
    cache.clear();
    expanded.clear();
    folders.clear();
    devices = [];
    revision = 0;
    request++;
    draw();
  }
  return { filter, refresh, remoteControls, reset };
})();
