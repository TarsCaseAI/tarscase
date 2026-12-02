const gitSidebar = (() => {
  const drafts = new Map();
  let visible = true;
  let scope = null,
    key = '',
    label = '',
    view = null,
    tab = 'changes';
  let locked = true,
    reads = 0,
    historyVersion = 0,
    historyCount = 0,
    loading = false;
  const limits = { working: 60, staged: 60, conflict: 60 };
  let publishDraft,
    previewNumber = 0;

  function error(message = '') {
    $('gitError').textContent = message;
    $('gitError').hidden = !message;
  }
  function button(text, title, click) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = click;
    return b;
  }
  function setLocked(value) {
    locked = value;
    const disabled = locked || !!scope?.device || !view?.editable;
    for (const b of $('previewPatch').querySelectorAll('button'))
      b.disabled = disabled;
    if ($('gitWrite').disabled !== disabled) {
      $('gitWrite').disabled = disabled;
      for (const b of $('gitChanges').querySelectorAll('[data-index-action]'))
        b.disabled = disabled;
    }
    $('commitIndex').disabled =
      disabled || !$('gitMessage').value.trim() || !view?.files.some((f) => f.staged);
    $('commitPush').disabled = $('commitIndex').disabled || view?.version.branch === '(detached)';
    $('fetchBranch').disabled = disabled;
    $('pullBranch').disabled = disabled || !view?.upstream;
    for (const id of ['pushBranch', 'createPr'])
      $(id).disabled = disabled || view?.version.branch === '(detached)';
  }
  function mutate(change, commit = false) {
    if (!view || scope?.device || locked || !view.editable) return;
    const target = scope,
      version = view.version;
    action(async () => {
      error();
      try {
        await change(target, version);
        if (commit) {
          drafts.delete(key);
          $('gitMessage').value = '';
          if (target.type === 'task') {
            reviewedHere = null;
            diff = '';
            await listTasks(target.id);
          }
        }
      } catch (e) {
        await refresh();
        error(errorText(e));
        return;
      }
      await refresh();
    });
  }
  function changeIndex(path, stage) {
    mutate((target, version) => api.changeIndex(target, version, path, stage));
  }
  function actionButton(icon, title, click) {
    const b = button('', title, (event) => {
      event.preventDefault();
      click();
    });
    b.className = 'git-action';
    b.dataset.indexAction = '';
    b.disabled = locked || !view?.editable;
    b.append(uiIcon(icon));
    return b;
  }
  async function discard(file, count) {
    const name = file?.path.split('/').pop();
    const copy = !file
      ? {
          title: '放弃全部未暂存的改动？',
          detail: count + ' 个文件的未暂存改动将被还原，其中未跟踪的文件会被永久删除。此操作无法撤销。',
          accept: '全部放弃',
        }
      : file.xy === '??'
        ? { title: '删除「' + name + '」？', detail: '这个未跟踪的文件将被永久删除。此操作无法撤销。', accept: '删除' }
        : file.xy[1] === 'D'
          ? { title: '恢复「' + name + '」？', detail: '文件将恢复为暂存区中的版本。此操作无法撤销。', accept: '恢复' }
          : { title: '放弃对「' + name + '」的改动？', detail: '未暂存的改动将被还原。此操作无法撤销。', accept: '放弃改动' };
    mutate(async (target, version) => {
      const path = file?.path ?? null;
      const stamp = await api.previewDiscard(target, version, path);
      if (target !== scope || !await confirmAction({ ...copy, subject: path })) return;
      if (target === scope) await api.discardChanges(target, version, path, stamp);
    });
  }
  let editors = [],
    editorsLoaded = false;
  function loadEditors() {
    api.editors().then((list) => {
      editors = list;
      editorsLoaded = true;
    }, () => {});
  }
  function openEntries(file) {
    const target = scope;
    return [
      ...editors.map((editor) => [
        '在 ' + editor.name + ' 中打开',
        'code',
        () => api.openIn(target, editor.id, file),
      ]),
      [file == null ? '在资源管理器中打开' : '在资源管理器中显示', 'folder-open', () => api.openIn(target, 'explorer', file)],
    ];
  }
  function files(group, stage) {
    const conflictGroup = group === 'conflict';
    const entries = view.files.filter(f => conflictGroup ? f.conflict : f[group] && !f.conflict);
    if (conflictGroup) $('conflictGroup').hidden = !entries.length;
    const container = $(group + 'Files');
    const summary = $(group + 'Summary');
    const label = document.createElement('span');
    label.textContent = conflictGroup ? '冲突' : stage ? '未暂存' : '已暂存';
    const count = document.createElement('span');
    count.className = 'git-count';
    count.textContent = entries.length;
    const actions = document.createElement('span');
    actions.className = 'git-actions';
    summary.replaceChildren(label, count, actions);
    container.replaceChildren();
    if (!entries.length) return;
    if (!scope.device && !conflictGroup) {
      if (stage)
        actions.append(actionButton('undo', '放弃全部未暂存的改动', () => discard(null, entries.length)));
      if (!view.files.some(f => f.conflict)) actions.append(
        stage
          ? actionButton('plus', '全部暂存', () => changeIndex(null, true))
          : actionButton('minus', '全部取消暂存', () => changeIndex(null, false)),
      );
    }
    for (const f of entries.slice(0, limits[group])) {
      const row = document.createElement('div');
      row.className = 'git-file';
      const code = document.createElement('span');
      code.className = 'git-code';
      code.textContent = code.dataset.status = f.conflict ? 'U' : f.xy[stage ? 1 : 0];
      const name = button(
        f.original ? f.original + ' → ' + f.path : f.path,
        '查看' + (stage ? '未暂存' : '已暂存') + '差异 ' + f.path,
        () => preview(f.path, conflictGroup ? 'working' : group),
      );
      name.className = 'git-file-name';
      name.title = name.textContent;
      row.append(code, name);
      if (!scope.device) {
        sidebarMenu.attach(row, () => openEntries(f.path));
        const tools = document.createElement('span');
        tools.className = 'git-actions';
        if (stage && !f.conflict)
          tools.append(
            actionButton(f.xy === '??' ? 'trash' : 'undo', (f.xy === '??' ? '删除 ' : '放弃改动 ') + f.path, () => discard(f)),
          );
        tools.append(
          stage
            ? actionButton('plus', (conflictGroup ? '标记已解决 ' : '暂存 ') + f.path, () => changeIndex(f.path, true))
            : actionButton('minus', '取消暂存 ' + f.path, () => changeIndex(f.path, false)),
        );
        row.append(tools);
      }
      container.append(row);
    }
    if (entries.length > limits[group]) {
      const more = button('显示更多文件', '显示更多文件', () => {
        limits[group] += 60;
        files(group, stage);
      });
      container.append(more);
    }
  }
  async function preview(file, area, refreshStatus = false) {
    const generation = ++previewNumber;
    const target = scope;
    $('previewTitle').textContent = file;
    $('previewArea').textContent =
      area === 'working' ? '未暂存 · 工作区与暂存区' : '已暂存 · 暂存区与 HEAD';
    $('previewNotice').textContent = '';
    if (!$('filePreview').open) $('filePreview').showModal();
    async function reload() {
      if (
        generation === previewNumber &&
        target === scope &&
        $('filePreview').open
      )
        await preview(file, area, true);
      else if (target === scope) await refresh();
    }
    $('refreshPreview').onclick = reload;
    $('previewPatch').textContent = '正在读取差异…';
    if (refreshStatus || !target.device || !view) await refresh();
    if (
      generation !== previewNumber ||
      target !== scope ||
      !$('filePreview').open
    )
      return;
    if (!view?.files.some((f) => f.path === file && f[area])) {
      $('previewPatch').textContent = !view
        ? '无法读取文件状态，请刷新差异。'
        : area === 'working'
          ? '此文件已没有未暂存改动。'
          : '此文件已没有已暂存改动。';
      return;
    }
    const version = view.version;
    try {
      const patch = target.device
        ? await remoteRead(target, { op: 'patch', version, file, area })
        : await api.filePatch(target, version, file, area);
      if (generation !== previewNumber) return;
      const hunkAt = new Map(patch.hunks.map((line, i) => [line, i]));
      function applyHunk(ordinal) {
        if (locked || !view?.editable || generation !== previewNumber) return;
        action(async () => {
          try {
            await api.changeHunk(
              target,
              version,
              file,
              area,
              patch.digest,
              ordinal,
            );
            await reload();
          } catch (e) {
            if (generation !== previewNumber) return;
            $('previewNotice').textContent = errorText(e);
            // Leave the old preview visible for comparison, but require a reload.
            for (const b of $('previewPatch').querySelectorAll('button'))
              b.remove();
            $('refreshPreview').focus();
          }
        });
      }
      const text = patch.text || '此文件没有可显示的文本差异。';
      const lines = text.split(/(?<=\n)/, 4001);
      $('previewPatch').replaceChildren(
        ...lines.slice(0, 4000).map((line, index) => {
          const span = document.createElement('span');
          span.className = line.startsWith('@@')
            ? 'patch-hunk'
            : line.startsWith('+')
              ? 'patch-add'
              : line.startsWith('-')
                ? 'patch-del'
                : '';
          span.textContent = line;
          if (hunkAt.has(index) && view?.editable) {
            const ordinal = hunkAt.get(index);
            const label = area === 'working' ? '暂存此块' : '取消暂存此块';
            const b = button(
              label,
              label + '，第 ' + (ordinal + 1) + ' 块',
              () => applyHunk(ordinal),
            );
            b.className = 'hunk-action';
            b.disabled = locked;
            span.prepend(b);
          }
          return span;
        }),
      );
      if (lines.length > 4000) $('previewPatch').append('\n… 仅显示前 4000 行');
      else if (patch.truncated)
        $('previewPatch').append('\n… 仅显示前 256 KiB');
      if (!patch.hunks.length && view?.editable)
        $('previewNotice').textContent =
          '这项差异可在文件列表中整文件暂存或取消暂存。';
    } catch (e) {
      if (generation === previewNumber)
        $('previewPatch').textContent = errorText(e);
    }
  }
  $('closePreview').onclick = () => $('filePreview').close();
  $('filePreview').onclose = () => {
    if (!$('filePreview').open) previewNumber++;
  };
  async function openPublish(pr, commitMessage = null) {
    if (!view || !scope || scope.device || locked) return;
    const draft = {
      scope,
      version: view.version,
      pr,
      commitMessage,
      remotes: [],
      target: view.target,
    };
    publishDraft = draft;
    $('publishTitle').textContent = pr ? '创建 GitHub PR' : commitMessage ? '提交并推送' : '推送分支';
    $('publishHead').textContent =
      view.branch + ' · ' + (commitMessage || view.version.head.slice(0, 8));
    $('publishRemote').replaceChildren();
    $('prFields').hidden = !pr;
    $('prTitle').value = scope.type === 'task' ? task.title : '';
    $('prBody').value = '';
    $('prBase').value = '';
    $('submitPublish').textContent = pr ? '创建 PR' : commitMessage ? '提交并推送' : '推送';
    $('submitPublish').hidden = false;
    $('submitPublish').disabled = true;
    $('publishStatus').textContent = '正在读取远端…';
    $('publishDialog').showModal();
    try {
      const remotes = await api.publishOptions(draft.scope, draft.version);
      if (publishDraft !== draft) return;
      draft.remotes = remotes;
      $('publishRemote').replaceChildren(
        ...remotes.map(
          (r) => new Option(r.name + (r.repo ? ' · ' + r.repo : ''), r.name),
        ),
      );
      if (remotes.some((r) => r.name === 'origin'))
        $('publishRemote').value = 'origin';
      chooseRemote();
      const last = await api.lastPublication(draft.scope, pr ? 'pr' : 'push');
      if (last && publishDraft === draft)
        $('publishStatus').textContent += ' 上次操作：' + last;
    } catch (e) {
      if (publishDraft === draft) $('publishStatus').textContent = errorText(e);
    }
  }
  function chooseRemote() {
    const d = publishDraft;
    const remote = d?.remotes.find((r) => r.name === $('publishRemote').value);
    const available = remote && !remote.multiple && (!d.pr || remote.repo);
    $('submitPublish').disabled = !available;
    $('prBase').value = d?.target || remote?.base || '';
    $('publishStatus').textContent = !remote
      ? '此仓库尚未配置远端。'
      : remote.multiple
        ? '此远端配置了多个推送地址，请选择单一目标的远端。'
        : !available
          ? '此远端未指向 GitHub 仓库。'
          : d.pr
            ? '使用本机 GitHub CLI 账号创建。'
            : '只推送上方显示的已提交版本。';
  }
  $('publishRemote').onchange = chooseRemote;
  $('pushBranch').onclick = () => openPublish(false);
  $('commitPush').onclick = () => openPublish(false, $('gitMessage').value.trim());
  $('fetchBranch').onclick = () => mutate((target, version) => api.syncBranch(target, version, 'fetch'));
  $('pullBranch').onclick = () => mutate(async (target, version) => {
    await api.syncBranch(target, version, 'pull');
    if (target.type === 'task' && target === scope) await listTasks(target.id);
  });
  $('createPr').onclick = () => openPublish(true);
  $('cancelPublish').onclick = () => $('publishDialog').close();
  $('publishDialog').onclose = () => {
    publishDraft = null;
  };
  $('publishForm').onsubmit = async (e) => {
    e.preventDefault();
    const d = publishDraft;
    if (!d || d.sending || $('submitPublish').disabled) return;
    d.sending = true;
    $('submitPublish').disabled = true;
    $('publishStatus').textContent = d.pr ? '正在检查并创建 PR…' : '正在推送…';
    const remote = d.remotes.find((r) => r.name === $('publishRemote').value);
    try {
      if (d.pr) {
        const url = await api.createPullRequest(d.scope, d.version, {
          remote,
          base: $('prBase').value.trim(),
          title: $('prTitle').value,
          body: $('prBody').value,
        });
        if (publishDraft !== d) return;
        $('publishStatus').replaceChildren(
          url + ' ',
          button('在 GitHub 打开', '在 GitHub 打开', () =>
            api.openPullRequest(url).catch((e) => error(errorText(e))),
          ),
        );
      } else {
        if (d.commitMessage) {
          d.version = await api.commitIndex(d.scope, d.version, d.commitMessage);
          d.commitMessage = null;
          d.committed = true;
          if (d.scope === scope) {
            $('gitMessage').value = '';
            drafts.delete(key);
            if (d.scope.type === 'task') await listTasks(d.scope.id);
          }
          $('publishHead').textContent = d.version.branch + ' · ' + d.version.head.slice(0, 8);
          $('submitPublish').textContent = '推送';
        }
        await api.pushBranch(d.scope, d.version, remote);
        if (publishDraft !== d) return;
        $('publishStatus').textContent =
          '已推送到 ' + remote.name + ' / ' + d.version.branch;
      }
      $('submitPublish').hidden = true;
      refresh();
    } catch (e) {
      if (publishDraft === d) {
        $('publishStatus').textContent = (d.committed ? '已在本地提交。' : '') + errorText(e);
        $('submitPublish').disabled = false;
      }
    } finally {
      d.sending = false;
    }
  };
  function resetHistory() {
    historyVersion++;
    historyCount = 0;
    loading = false;
    $('commitList').replaceChildren();
    $('moreHistory').hidden = true;
  }
  function historyRow(item) {
    const row = document.createElement('details');
    row.className = 'git-commit';
    const summary = document.createElement('summary');
    const subject = document.createElement('strong');
    subject.textContent = item.subject || item.hash.slice(0, 8);
    const meta = document.createElement('small');
    meta.textContent =
      item.hash.slice(0, 8) +
      ' · ' +
      item.author +
      ' · ' +
      new Date(item.time).toLocaleDateString('zh-CN');
    const body = document.createElement('div');
    summary.append(subject, meta);
    row.append(summary, body);
    let loaded = false;
    row.ontoggle = async () => {
      if (!row.open || loaded) return;
      loaded = true;
      body.textContent = '正在读取提交…';
      try {
        const data = await api.gitCommitDetail(scope, item.hash);
        if (!row.isConnected) return;
        const message = document.createElement('p');
        const newline = data.message.indexOf('\n');
        message.textContent =
          data.message.split('\n', 1)[0] === item.subject
            ? newline < 0
              ? ''
              : data.message.slice(newline + 1).trimStart()
            : data.message;
        message.hidden = !message.textContent;
        const paths = document.createElement('div');
        paths.className = 'git-history-paths';
        if (!data.paths.length) paths.textContent = '无文件更改';
        const changes = document.createElement('pre');
        changes.hidden = true;
        let sequence = 0;
        async function showPatch(file) {
          const request = ++sequence;
          try {
            const patch = await api.gitCommitPatch(scope, item.hash, file);
            if (!row.isConnected || request !== sequence) return;
            changes.textContent =
              (patch.text || '无文本差异') +
              (patch.truncated ? '\n… 仅显示前 256 KiB' : '');
            changes.hidden = false;
          } catch (e) {
            if (row.isConnected && request === sequence) error(errorText(e));
          }
        }
        const readPatch = button('完整差异', '查看完整提交差异', () => showPatch(null));
        for (const file of data.paths)
          paths.append(button(file, '查看 ' + file + ' 的提交差异', () => showPatch(file)));
        body.replaceChildren(message, paths, readPatch, changes);
      } catch (e) {
        loaded = false;
        body.textContent = errorText(e);
      }
    };
    return row;
  }
  async function moreHistory() {
    if (!view || scope?.device || loading || historyCount >= view.count) return;
    const request = historyVersion;
    loading = true;
    $('moreHistory').disabled = true;
    try {
      const items = await api.gitHistory(
        scope,
        view.version.head,
        historyCount,
      );
      if (request !== historyVersion) return;
      $('commitList').append(...items.map(historyRow));
      historyCount += items.length;
      $('moreHistory').hidden = historyCount >= view.count || !items.length;
    } catch (e) {
      if (request === historyVersion) {
        error(errorText(e));
        $('moreHistory').hidden = false;
      }
    } finally {
      if (request === historyVersion) {
        loading = false;
        $('moreHistory').disabled = false;
      }
    }
  }
  function showTab(next) {
    if (scope?.device) next = 'changes';
    tab = next;
    const history = next === 'history';
    $('showHistory').setAttribute('aria-pressed', String(history));
    $('showChanges').setAttribute('aria-pressed', String(!history));
    $('gitChanges').hidden = history;
    $('gitHistory').hidden = !history;
    if (history && !historyCount) moreHistory();
  }
  function remoteRead({ device, type, id }, query) {
    return api.remoteGit(device, { ...query, scope: { type, id } });
  }
  async function refresh() {
    if (!visible || !scope || $('workspaceMain').hidden) return;
    const request = ++reads;
    try {
      const next = scope.device ? await remoteRead(scope, { op: 'status' }) : await api.gitPanel(scope);
      if (request !== reads) return;
      if (view?.version.head !== next.version.head) resetHistory();
      view = scope.device ? { ...next, editable: false } : next;
      if (!editorsLoaded && !scope.device) loadEditors();
      error();
      $('gitHint').hidden = true;
      $('gitContent').hidden = false;
      $('gitScope').textContent = label;
      $('gitBranch').textContent = '⑂  ' + view.branch;
      $('gitBranch').title = view.branch;
      $('gitUpstream').hidden = !(view.upstream || view.target);
      $('gitUpstream').textContent = view.upstream
        ? [view.upstream, view.ahead != null && '↑' + view.ahead + ' ↓' + view.behind].filter(Boolean).join(' · ')
        : '目标 · ' + (view.target || '');
      $('gitTotals').textContent =
        view.files.length + ' 个更改文件 · ' + view.count + ' 次提交';
      files('working', true);
      files('staged', false);
      files('conflict', true);
      setLocked(locked);
      showTab(tab);
    } catch (e) {
      if (request !== reads) return;
      view = null;
      $('gitHint').hidden = true;
      $('gitContent').hidden = true;
      error(errorText(e));
      setLocked(locked);
    }
  }
  function select(target, name) {
    const next = target ? [target.device || 'local', target.type, target.id].join('/') : '';
    label = name;
    if (next !== key) {
      if ($('filePreview').open) $('filePreview').close();
      if ($('publishDialog').open) $('publishDialog').close();
      if (key) drafts.set(key, $('gitMessage').value);
      scope = target;
      key = next;
      view = null;
      reads++;
      limits.working = limits.staged = limits.conflict = 60;
      resetHistory();
      error();
      $('gitMessage').value = drafts.get(key) || '';
      $('gitContent').hidden = true;
    }
    $('gitWrite').hidden = $('showHistory').hidden = !!scope?.device;
    $('openGitIn').hidden = !scope || !!scope.device;
    document.querySelector('.publish-actions').hidden = !!scope?.device;
    $('gitHint').textContent = '正在读取 Git 状态…';
    $('gitHint').hidden = !!view;
    $('refreshGit').disabled = !scope;
    renderVisibility();
    refresh();
  }
  function renderVisibility() {
    const open = !!scope && visible;
    $('toggleGit').hidden = !scope;
    $('gitPanel').hidden = !open;
    $('toggleGit').setAttribute('aria-expanded', String(open));
  }
  function toggle(open) {
    if (!scope) return;
    visible = open;
    renderVisibility();
    if (open) refresh();
    else {
      reads++;
      $('toggleGit').focus();
    }
  }
  $('toggleGit').onclick = () => toggle(!visible);
  $('closeGit').onclick = () => toggle(false);
  $('showChanges').onclick = () => showTab('changes');
  $('showHistory').onclick = () => showTab('history');
  $('moreHistory').onclick = moreHistory;
  $('refreshGit').onclick = refresh;
  $('openGitIn').onclick = () => sidebarMenu.open($('openGitIn'), openEntries(null));
  $('gitMessage').oninput = () => setLocked(locked);
  $('gitCommitForm').onsubmit = (e) => {
    e.preventDefault();
    const message = $('gitMessage').value;
    if (!$('commitIndex').disabled)
      mutate(
        (target, version) => api.commitIndex(target, version, message),
        true,
      );
  };
  window.addEventListener('focus', refresh);
  return { select, setLocked, refresh };
})();
