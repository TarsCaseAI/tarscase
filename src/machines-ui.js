const machineBrowser = (() => {
  let devices = [],
    query = '',
    archive = false,
    request = 0,
    revision = 0;
  const expanded = new Set(),
    folders = new Set(),
    cache = new Map(),
    pending = new Map(),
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
    const fetchCatalog = api.remoteCatalog(id);
    pending.set(id, fetchCatalog);
    try {
      const groups = await fetchCatalog;
      if (pending.get(id) !== fetchCatalog) return;
      cache.set(id, groups);
      if (remoteView?.device === id) {
        const view = remoteView;
        const group = cache.get(id).find(p => p.id === view.group.id);
        if (group) view.group = group;
        view.missing = !group && view.group.id !== deviceSettings.general;
        if (view.task) {
          const latest = group?.tasks.find(t => t.id === view.task);
          if (latest) view.remoteTask = latest;
          else view.remoteTask = { ...view.remoteTask, archived: true };
        }
        if (!view.task) deviceSettings.projectOptions(view, cache.get(id));
        controls();
      }
      errors.delete(id);
    } catch (e) {
      if (pending.get(id) === fetchCatalog) errors.set(id, errorText(e));
    } finally {
      if (pending.get(id) === fetchCatalog) {
        pending.delete(id);
        draw();
      }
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
        const create = () => deviceSettings.openRemote(device, project);
        const compose = navButton('', create);
        compose.className = 'project-compose icon-button';
        compose.title = '在 ' + device.name + ' / ' + project.name + ' 新建任务';
        compose.setAttribute('aria-label', compose.title);
        compose.append($('newTask').querySelector('svg').cloneNode(true));
        row.append(compose);
        sidebarMenu.attach(row, () => [
          ['在此项目新建任务', 'compose', create], ['刷新项目', 'refresh', () => load(device.id)],
        ]);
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
      if (remoteView) deviceSettings.updateDevice(remoteView, devices.find(d => d.id === remoteView.device));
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
      for (const d of devices) if (expanded.has(d.id) || query || remoteView?.device === d.id) load(d.id);
      if (remoteView) {
        await timelineView.refresh();
      }
    } catch (e) {
      if (version === request) {
        if (remoteView) deviceSettings.updateDevice(remoteView, undefined);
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

  function reveal(device, group, task) {
    expanded.add(device);
    folders.add(device + '/' + group.id);
    const groups = cache.get(device);
    if (!groups) load(device);
    else if (task && !groups.find(p => p.id === group.id)?.tasks.some(t => t.id === task.id))
      cache.set(device, [...groups.filter(p => p.id !== group.id), group]);
  }
  function reset() {
    pending.clear();
    errors.clear();
    cache.clear();
    expanded.clear();
    folders.clear();
    devices = [];
    revision = 0;
    request++;
    draw();
  }
  return { filter, refresh, reveal, groups: id => cache.get(id), reset };
})();
