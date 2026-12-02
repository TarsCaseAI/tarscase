const sidebarMenu = (() => {
  const menu = $('sidebarMenu'), dialog = $('renameDialog'), field = $('newTitle');
  let saveEdit;
  function open(anchor, entries, pointer) {
    if (menu.matches(':popover-open')) menu.hidePopover();
    menu.replaceChildren();
    for (const item of entries) {
      if (!item) {
        menu.append(document.createElement('hr'));
        continue;
      }
      const [label, iconName, run] = item;
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      const icon = $('openProject').querySelector('svg').cloneNode(true);
      icon.querySelector('use').setAttribute('href', '#ci-' + iconName);
      button.append(icon, label);
      button.onclick = () => { menu.hidePopover(); action(run); };
      menu.append(button);
    }
    menu.showPopover({ source: anchor });
    const rect = anchor.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(pointer?.x ?? rect.left, innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(pointer?.y ?? rect.bottom, innerHeight - menu.offsetHeight - 4)) + 'px';
    menu.querySelector('button').focus({ preventScroll: true });
  }
  menu.onkeydown = event => {
    const buttons = [...menu.querySelectorAll('button')];
    const i = buttons.indexOf(document.activeElement);
    const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length].focus();
  };
  function attach(element, entries) {
    element.setAttribute('aria-haspopup', 'menu');
    element.oncontextmenu = event => {
      event.preventDefault();
      open(element, entries(), event.detail || event.clientX || event.clientY
        ? { x: event.clientX, y: event.clientY } : undefined);
    };
    element.addEventListener('keydown', event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      open(element, entries());
    });
  }
  async function refresh() {
    if (!remoteView) return listTasks(task?.id, project?.id);
    const nav = await api.navigation(archivedOnly);
    projects = nav.projects;
    chats = nav.chats;
    showMachineName(nav.machineName);
    renderSidebar();
    await machineBrowser.refresh();
  }
  function edit(title, value, save, { branches, max = 180 } = {}) {
    saveEdit = save;
    $('renameTitle').textContent = title;
    field.hidden = field.disabled = !!branches;
    field.maxLength = max;
    field.value = branches ? '' : value;
    field.setAttribute('aria-label', title);
    $('settingsBranchField').hidden = !branches;
    if (branches) {
      $('settingsBranch').replaceChildren(new Option('跟随当前分支', ''), ...branches.map(b => new Option(b, b)));
      $('settingsBranch').value = branches.includes(value) ? value : '';
    }
    $('sidebarEditError').hidden = true;
    dialog.showModal();
    if (branches) $('settingsBranch').focus();
    else { field.focus(); field.select(); }
  }
  $('cancelRename').onclick = () => dialog.close();
  $('renameForm').onsubmit = async event => {
    event.preventDefault();
    const value = field.disabled ? $('settingsBranch').value : field.value.trim();
    if (!field.disabled && !value) { field.focus(); return; }
    const submit = dialog.querySelector('.primary');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      await saveEdit(value);
      dialog.close();
      await refresh();
    } catch (error) {
      if (!dialog.open) return showError(error);
      $('sidebarEditError').textContent = errorText(error);
      $('sidebarEditError').hidden = false;
    } finally { submit.disabled = false; }
  };
  function renameTask(t) {
    edit('重命名会话', t.title, name => api.renameTask(t.id, name));
  }
  function renameMachine(device) {
    edit('重命名机器', device?.name || $('machineName').textContent,
      async name => {
        await api.renameMachine(device?.id || null, name);
        if (device) await machineBrowser.refresh();
        else showMachineName(name);
      }, { max: 100 });
  }
  $('renameLocalDevice').onclick = () => renameMachine();
  function machine(device) {
    return [['重命名机器', 'compose', () => renameMachine(device)]];
  }
  function projectItems(p) {
    const name = projectName(p);
    return [
      ['编辑项目…', 'folder', () => edit('编辑项目名称', name, value => api.updateProject(p.id, { name: value }))],
      ['项目设置', 'sliders', async () => {
        const { names } = await api.branches(p.id);
        edit('项目设置', p.defaultBranch, async branch => {
          await api.updateProject(p.id, { defaultBranch: branch });
          if (project?.id === p.id) delete $('baseBranch').dataset.project;
        }, { branches: names });
      }],
      ['在文件管理器中显示', 'folder-open', () => api.showProject(p.id)],
      ['归档所有对话', 'archive', async () => {
        if (!confirm('归档「' + name + '」中的所有对话？')) return;
        await api.archiveProject(p.id);
        await refresh();
      }],
      null,
      ['移除项目', 'trash', async () => {
        if (!confirm('从侧栏移除「' + name + '」？项目文件和对话记录会保留。')) return;
        await api.removeProject(p.id);
        await refresh();
      }],
    ];
  }
  function links(t, device) {
    return [
      ['复制会话链接', 'link', () => api.copyConversationLink(t.id, device)],
      null,
      ['在新窗口中打开对话', 'window', async () => api.openConversationWindow(await api.conversationLink(t.id, device))],
    ];
  }
  function conversation(t, device) {
    if (device) return links(t, device);
    const flag = key => async () => {
      await api.setTaskFlag(t.id, key, !t[key]);
      await refresh();
    };
    return [
      [t.pinned ? '取消置顶' : '置顶', 'pin', flag('pinned')],
      [t.unread ? '标记为已读' : '标记为未读', 'mail', flag('unread')],
      ['重命名', 'compose', () => renameTask(t)],
      null, ...links(t), null,
      [t.archived ? '恢复会话' : '归档会话', 'archive', async () => {
        await api.setArchived(t.id, !t.archived);
        await refresh();
      }],
    ];
  }
  async function follow(url) {
    const dest = await api.locateConversation(url);
    if (dest.device) {
      if (!projects.length && !chats.length && !remoteView) await listTasks(null, null);
      return showRemote(dest.device, dest.group, dest.remoteTask);
    }
    archivedOnly = dest.archived;
    if (dest.unread) await api.setTaskFlag(dest.id, 'unread', false);
    return listTasks(dest.id, dest.project);
  }
  attach($('machineName'), () => machine());
  let pendingRefresh;
  api.onSidebarChanged?.(() => {
    clearTimeout(pendingRefresh);
    function update() {
      if ($('workspaceMain').hidden) return;
      if (busy) pendingRefresh = setTimeout(update, 150);
      else refresh().catch(showError);
    }
    pendingRefresh = setTimeout(update, 50);
  });
  return { open, attach, machine, project: projectItems, conversation, renameTask, follow };
})();
