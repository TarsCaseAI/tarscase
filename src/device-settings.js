const engineNames = { codex: 'Codex', deepseek: 'DeepSeek', claude: 'Claude', kimi: 'Kimi' };
for (const close of document.querySelectorAll('[data-close]'))
  close.onclick = () => close.closest('dialog').close();
const engineSettings = (() => {
  let profiles = [],
    defaultEngine = 'codex',
    draftEngine;
  let selected = 'codex',
    purpose = 'configure',
    firstRun = false;
  let loginTask = null,
    generation = 0,
    poll;
  const editorLabels = {
    configure: { title: '本机引擎配置', save: '保存引擎' },
    firstRun: { title: '选择并配置模型', save: '保存并进入工作区' },
    default: { title: '新对话默认引擎', save: '设为默认引擎' },
  };
  function stopPolling() {
    generation++;
    clearTimeout(poll);
  }
  function connection(view, version) {
    if (generation !== version) return;
    const pending = view.state === 'pending';
    $('codexConnectionStatus').textContent =
      view.message ||
      (pending
        ? view.code
          ? '等待你在 OpenAI 完成验证。'
          : '正在连接 Codex…'
        : view.method
          ? '已连接 ' + view.method + (view.local ? '（本机登录）' : '')
          : '尚未连接 Codex');
    $('codexCode').textContent = view.code || '';
    if (loginTask && view.local)
      $('engineHint').textContent =
        '此对话沿用本机 Codex 登录。重新连接会更新本机 Codex 的凭据。';
    $('codexVerification').hidden = !view.code;
    $('cancelCodex').hidden = !pending;
    for (const id of [
      'connectChatGPT',
      'connectKey',
      'connectLocal',
      'codexKey',
    ])
      $(id).disabled = pending;
    if (pending) poll = setTimeout(() => refreshConnection(version), 1200);
  }
  async function refreshConnection(version) {
    try {
      connection(await api.codexConnection(loginTask), version);
    } catch (err) {
      connection({ message: errorText(err) }, version);
    }
  }
  async function connect(method) {
    stopPolling();
    const version = generation;
    const key = $('codexKey').value.trim();
    $('codexKey').value = '';
    connection({ state: 'pending' }, version);
    clearTimeout(poll);
    try {
      connection(
        await api.connectCodex(
          loginTask,
          method,
          method === 'key' ? key : undefined,
        ),
        version,
      );
    } catch (err) {
      connection({ message: errorText(err) }, version);
    }
  }
  $('connectChatGPT').onclick = () => connect('chatgpt');
  $('connectLocal').onclick = () => connect('local');
  $('connectKey').onclick = () => connect('key');
  $('visitCodex').onclick = () => action(() => api.openCodexVerification());
  $('cancelCodex').onclick = () =>
    action(async () => {
      stopPolling();
      const version = generation;
      await api.cancelCodexConnection();
      await refreshConnection(version);
    });
  function modelLabel() {
    const id = $('runEngine').value;
    codexUsagePanel.select(id);
    modelPicker.select(profiles.find((p) => p.id === id));
  }
  function setDefault(id) {
    defaultEngine = id;
    draftEngine = null;
    $('accountDefaultEngine').textContent = engineNames[id];
    if (!task && !$('pairEnabled').checked) $('runEngine').value = id;
  }
  async function loadModels() {
    const [available, initial] = await Promise.all([
      api.engineProfiles(),
      api.initialEngine(),
    ]);
    profiles = available;
    setDefault(initial.preferred);
    firstRun = initial.firstRun;
  }
  function fields() {
    stopPolling();
    const p = profiles.find((p) => p.id === selected);
    for (const button of $('profileEngine').querySelectorAll('[data-engine]'))
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.engine === selected),
      );
    $('codexConnect').hidden = !p.managed;
    $('engineFileField').hidden = $('browseEngine').hidden = !!(p.managed || p.bundled);
    $('kimiAccountField').hidden = p.id !== 'kimi';
    $('kimiAccount').value = p.account || 'coding';
    $('connectLocal').hidden = !!loginTask;
    $('codexKey').value = '';
    if (p.managed) {
      connection({}, generation);
      refreshConnection(generation);
    }
    $('engineFile').value = p.file;
    $('engineFile').placeholder =
      p.program || (p.id === 'codex' ? 'codex.exe' : 'claude.exe');
    $('engineModel').value = p.model;
    $('engineKey').value = '';
    $('engineKey').placeholder = p.hasKey ? '已保存，留空保留' : '';
    $('clearEngineKey').checked = false;
    $('clearKeyField').hidden = !p.hasKey;
    $('keyField').hidden = p.id === 'codex';
    $('engineHint').textContent = {
      codex: p.managed
        ? loginTask
          ? '此连接用于当前对话原来的 Codex 配置。'
          : 'Codex 随应用安装。新的连接用于之后创建的对话。'
        : '使用本机已登录的 Codex CLI。',
      claude: '使用本机 Claude Code 登录，或填写 Anthropic API Key。',
      deepseek: '填写 DeepSeek 开放平台的 API Key。',
      kimi: '填写所选平台的 API Key。',
    }[p.id];
    $('engineStatus').textContent = '';
  }
  async function open(id, taskId = null, origin = 'configure') {
    const available = await api.engineProfiles();
    if (origin === 'default' && !$('accountDialog').open) return;
    purpose = origin;
    const first = purpose === 'firstRun';
    $('engineSettingsTitle').textContent = editorLabels[purpose].title;
    $('saveEngine').textContent = editorLabels[purpose].save;
    $('dismissEngine').textContent = first ? '稍后配置' : '关闭';
    loginTask = taskId;
    profiles = available;
    selected = id;
    fields();
    $('engineSettings').showModal();
  }
  $('profileEngine').onclick = (event) => {
    const button = event.target.closest('[data-engine]');
    if (
      button &&
      !$('saveEngine').disabled &&
      button.dataset.engine !== selected
    ) {
      selected = button.dataset.engine;
      fields();
    }
  };
  $('runEngine').onchange = () => {
    if (task) drafts.set(task.id, { ...drafts.get(task.id), agent: $('runEngine').value });
    else draftEngine = $('runEngine').value;
    modelLabel();
  };
  $('kimiAccount').onchange = () => {
    $('engineKey').value = '';
    $('engineKey').placeholder = '';
    $('engineModel').value = '';
  };
  $('configureEngine').onclick = () => action(() => open($('runEngine').value));
  $('browseEngine').onclick = async () => {
    try {
      const file = await api.chooseEngineFile();
      if (file) $('engineFile').value = file;
    } catch (e) {
      $('engineStatus').textContent = errorText(e);
    }
  };
  $('engineForm').onsubmit = async (e) => {
    e.preventDefault();
    $('saveEngine').disabled = true;
    try {
      const id = selected;
      const makeDefault = purpose !== 'configure' || (!task && !loginTask);
      const p = await api.saveEngine(id, {
        file: $('engineFile').value,
        model: $('engineModel').value,
        key: $('engineKey').value.trim(),
        account: id === 'kimi' ? $('kimiAccount').value : undefined,
        clearKey: $('clearEngineKey').checked,
        makeDefault,
      });
      profiles = profiles.map((item) => (item.id === id ? p : item));
      if (p.ready && makeDefault) {
        setDefault(id);
        firstRun = false;
      }
      if ($('runEngine').value === id) modelPicker.reset(id);
      modelLabel();
      if (id !== selected || !$('engineSettings').open) return;
      fields();
      $('engineStatus').textContent = p.ready
        ? makeDefault
          ? '已保存为新对话的默认引擎。'
          : '已保存，可使用此引擎。'
        : p.bundled ? '请填写 API Key。' : '已保存，请补全程序或 API Key。';
      if (purpose === 'firstRun' && p.ready) $('engineSettings').close();
    } catch (err) {
      $('engineStatus').textContent = errorText(err);
    } finally {
      $('saveEngine').disabled = false;
    }
  };
  $('engineSettings').onclose = () => {
    stopPolling();
    $('codexKey').value = '';
    $('engineKey').value = '';
  };
  return {
    open,
    modelLabel,
    loadModels,
    openFirstRun: () =>
      firstRun ? open(defaultEngine, null, 'firstRun') : undefined,
    openDefault: () => open(defaultEngine, null, 'default'),
    preferred: () => draftEngine || defaultEngine,
    ready: async (id, taskId) => {
      const profile = (await api.engineProfiles()).find((p) => p.id === id);
      return (
        profile?.ready &&
        (!profile.managed || !!(await api.codexConnection(taskId)).method)
      );
    },
  };
})();

const deviceSettings = (() => {
  const general = '00000000-0000-4000-8000-000000000000';
  let state = { devices: [] },
    draft = null;
  function button(text, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.onclick = () => action(fn);
    return b;
  }
  async function showResult(device, taskId) {
    const groups = await api.remoteCatalog(device.id);
    for (const group of groups) {
      const task = group.tasks.find((t) => t.id === taskId);
      if (task) {
        $('remoteDialog').close();
        $('machineSettings').close();
        $('accountDialog').close();
        await showRemote(device, group, task);
        return true;
      }
    }
    return false;
  }
  function render(next) {
    state = next;
    if (!$('machineSettings').open) return;
    $('deviceList').replaceChildren(
      ...state.devices.map((device) => {
        const li = document.createElement('li');
        li.append(
          device.name +
            (device.id === state.localId
              ? ' · 本机'
              : device.online === true
                ? ' · 在线'
                : device.online === false
                  ? ' · 离线'
                  : ' · 状态未知'),
        );
        if (
          device.id !== state.localId &&
          device.online &&
          device.engines?.length
        )
          li.append(button('新建任务', () => openRemote(device)));
        if (
          device.id !== state.localId &&
          state.capabilities?.includes('device-revoke')
        )
          li.append(
            button('撤销设备', async () => {
              if (
                confirm('撤销 ' + device.name + ' 的设备授权并取消待投递任务？')
              )
                render(await api.revokeDevice(device.id));
            }),
          );
        return li;
      }),
    );
    $('remoteOutbox').replaceChildren(
      ...(state.outbox || []).map((item) => {
        const device = state.devices.find((d) => d.id === item.target);
        const row = document.createElement('p');
        row.append(
          (device?.name || '目标机器') +
            ' · ' +
            new Date(item.created).toLocaleTimeString() +
            ' · ' +
            {
              accepted: '已接收',
              unconfirmed: '已保存在本机，等待核对回执',
              failed: item.detail || '发送失败',
              waiting: '等待接收',
            }[item.state],
        );
        if (item.preview) row.append(' · ' + item.preview);
        if (device && item.state === 'accepted')
          row.append(
            button('打开对话', async () => {
              if (!(await showResult(device, item.task)))
                $('deviceStatus').textContent = '对话正在同步，请稍后重试。';
            }),
          );
        row.append(button('导出诊断', () => api.exportDiagnostics(item.id)));
        return row;
      }),
    );
  }
  async function open(fromAccount = false) {
    const info = await api.deviceSettings();
    if (fromAccount && !$('accountDialog').open) return;
    $('deviceUrl').value = info.url;
    $('deviceName').value = info.name;
    $('deviceStatus').textContent = '';
    $('machineSettings').showModal();
    render(state);
    await machineBrowser.refresh(true);
    const report = await api.capabilityReport();
    const features = {
      'history-check': '历史修复',
      'approval-receipts': '批准回执',
      'device-revoke': '撤销设备',
      'delivery-grants': '投递核对',
      diagnostics: '跨机诊断',
    };
    const supported = report.directory.map((k) => features[k]).filter(Boolean);
    const engineReport = Object.entries(report.engines)
      .filter(([, caps]) => caps)
      .map(
        ([engine, caps]) =>
          engine +
          ' ACP ' +
          caps.protocol +
          '（' +
          [
            caps.image && '图片',
            caps.resume && '续聊',
            caps.models && '模型选择',
          ]
            .filter(Boolean)
            .join('、') +
          '）',
      );
    $('capabilityReport').textContent =
      '桌面 ' +
      report.desktop +
      ' · 数据库 v' +
      report.schema +
      (supported.length ? ' · ' + supported.join('、') : '') +
      (engineReport.length ? ' · ' + engineReport.join(' · ') : '');
  }
  $('storageUsage').onclick = () =>
    action(async () => {
      const sizes = await api.storageUsage(),
        names = {
          logs: '日志',
          images: '图片',
          diffs: '差异',
          trees: '工作树',
        };
      $('storageSizes').textContent = Object.entries(sizes)
        .map(
          ([key, bytes]) =>
            names[key] + ' ' + (bytes / (1024 * 1024)).toFixed(2) + ' MiB',
        )
        .join(' · ');
    });
  $('manageMachines').onclick = $('composerDevice').onclick = () =>
    action(open);
  $('machineForm').onsubmit = async (event) => {
    event.preventDefault();
    $('saveDevice').disabled = true;
    $('deviceStatus').textContent = '正在保存…';
    try {
      const settings = await api.saveDevice({
        name: $('deviceName').value,
        url: $('deviceUrl').value,
      });
      machineBrowser.reset();
      await listTasks(task?.id || null);
      await machineBrowser.refresh(true);
      $('deviceStatus').textContent = settings.url
        ? '已连接设备目录。'
        : '已切换为仅本机使用。';
    } catch (e) {
      machineBrowser.reset();
      await machineBrowser.refresh();
      $('deviceStatus').textContent = errorText(e);
    } finally {
      $('saveDevice').disabled = false;
    }
  };
  async function openRemote(device, group, existing) {
    const [groups, directory] = await Promise.all([
      api.remoteCatalog(device.id),
      api.machineDirectory(),
    ]);
    const prior = directory.outbox?.find(
      (row) =>
        row.state === 'unconfirmed' &&
        row.target === device.id &&
        (existing
          ? row.task === existing.id
          : row.task === row.id &&
            (!group ||
              row.project === (group.id === general ? null : group.id))),
    );
    draft = { device, existing, group, request: null };
    $('remoteTitle').textContent = existing ? '继续远程任务' : '新建远程任务';
    $('remoteDestination').textContent =
      existing ? device.name + ' · ' + existing.title : device.name;
    $('remoteProject').replaceChildren(
      new Option('普通对话', ''),
      ...groups
        .filter((p) => p.id !== general)
        .map((p) => new Option(p.name, p.id)),
    );
    $('remoteProject').value = group && group.id !== general ? group.id : '';
    $('remoteEngine').replaceChildren(
      ...device.engines.map((id) => new Option(engineNames[id], id)),
    );
    if (existing) $('remoteEngine').value = existing.engine || 'codex';
    $('remoteProject').disabled = $('remoteEngine').disabled = !!existing;
    $('remotePrompt').value = '';
    $('remotePrompt').readOnly = false;
    $('sendRemote').disabled = false;
    $('dispatchStatus').textContent = '';
    $('newRemoteRequest').hidden = !prior;
    if (prior) {
      $('sendRemote').disabled = true;
      $('remotePrompt').readOnly = true;
      $('dispatchStatus').textContent =
        '上次发送仍在核对回执：' +
        (prior.preview || prior.id) +
        '。进度可在「我的机器」查看。';
    }
    $('newRemoteRequest').onclick = () => {
      $('newRemoteRequest').hidden = true;
      $('sendRemote').disabled = false;
      $('remotePrompt').readOnly = false;
      $('dispatchStatus').textContent = '';
      $('remotePrompt').focus();
    };
    $('remoteDialog').showModal();
    $('remotePrompt').focus();
  }
  $('remoteDialog').onclose = () => {
    draft = null;
  };
  $('remoteForm').onsubmit = async (e) => {
    e.preventDefault();
    const d = draft;
    if (!d) return;
    const prompt = $('remotePrompt').value.trim();
    if (!prompt) return;
    const body = {
      engine: $('remoteEngine').value,
      project: $('remoteProject').value || null,
      task: d.existing?.id || null,
      prompt,
    };
    const fingerprint = JSON.stringify(body);
    if (d.request?.fingerprint !== fingerprint)
      d.request = { id: crypto.randomUUID(), fingerprint };
    $('sendRemote').disabled = true;
    $('dispatchStatus').textContent = '正在发送…';
    try {
      const { id, task, state } = await api.remoteDispatch(d.device.id, {
        ...body,
        id: d.request.id,
      });
      if (d !== draft) return;
      $('remotePrompt').readOnly = true;
      $('remoteProject').disabled = $('remoteEngine').disabled = true;
      $('dispatchStatus').textContent =
        state === 'unconfirmed'
          ? '已保存在本机，恢复连接后会核对回执。可在「我的机器」查看进度。'
          : '已发送，等待目标机器接收。也可在「我的机器」查看进度。';
      for (let n = 0; n < 35 && d === draft; n++) {
        const item = await api.remoteReceipt(id);
        if (d !== draft) return;
        if (item.state === 'failed') {
          d.request = null;
          throw Error(item.detail);
        }
        if (item.state === 'accepted' && (await showResult(d.device, task)))
          return;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (err) {
      if (d !== draft) return;
      $('dispatchStatus').textContent = errorText(err);
      if ($('remotePrompt').readOnly && d.request) {
        $('dispatchStatus').textContent += '。可在「我的机器」核对这次请求。';
        return;
      }
      d.request = null;
      $('sendRemote').disabled = false;
      $('remotePrompt').readOnly = false;
      $('remoteEngine').disabled = $('remoteProject').disabled = !!d.existing;
    }
  };
  return { open, openRemote, render };
})();
