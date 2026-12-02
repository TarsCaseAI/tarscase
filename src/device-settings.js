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
    firstRun: { title: '选择并配置模型', save: '保存并返回对话' },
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
  function keyField(profile) {
    const account = $('kimiAccount').value;
    const hasKey = profile.hasKey && (profile.id !== 'kimi' || profile.account === account);
    $('keyField').hidden = profile.id === 'codex';
    $('engineKeyLabel').textContent = {
      claude: 'Anthropic API Key',
      deepseek: 'DeepSeek API Key',
      kimi: account === 'coding' ? 'Kimi Code API Key' : 'Moonshot API Key',
    }[profile.id] || 'API Key';
    $('engineKey').placeholder = hasKey ? '已保存' : '';
    $('removeEngineKey').hidden = !hasKey;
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
    keyField(p);
    $('engineHint').textContent = {
      codex: p.managed
        ? loginTask
          ? '此连接用于当前对话原来的 Codex 配置。'
          : 'Codex 随应用安装。新的连接用于之后创建的对话。'
        : '使用本机已登录的 Codex CLI。',
      claude: '也可使用本机 Claude Code 登录。',
    }[p.id] || '';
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
    const profile = profiles.find(p => p.id === 'kimi');
    $('engineKey').value = '';
    $('engineModel').value = profile.account === $('kimiAccount').value ? profile.model : '';
    keyField(profile);
    $('engineStatus').textContent = '';
  };
  $('removeEngineKey').onclick = async () => {
    if ($('saveEngine').disabled) return;
    const id = selected;
    $('saveEngine').disabled = $('removeEngineKey').disabled = true;
    try {
      const p = await api.removeEngineKey(id, id === 'kimi' ? $('kimiAccount').value : undefined);
      profiles = profiles.map(item => item.id === id ? p : item);
      modelLabel();
      if (selected === id && $('engineSettings').open) {
        keyField(p);
        $('engineStatus').textContent = '已移除密钥。';
      }
    } catch (err) {
      $('engineStatus').textContent = errorText(err);
    } finally {
      $('saveEngine').disabled = $('removeEngineKey').disabled = false;
    }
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
    if ($('saveEngine').disabled) return;
    $('saveEngine').disabled = $('removeEngineKey').disabled = true;
    try {
      const id = selected;
      const makeDefault = purpose !== 'configure' || (!task && !loginTask);
      const p = await api.saveEngine(id, {
        file: $('engineFile').value,
        model: $('engineModel').value,
        key: $('engineKey').value.trim(),
        account: id === 'kimi' ? $('kimiAccount').value : undefined,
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
      $('saveEngine').disabled = $('removeEngineKey').disabled = false;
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
    openForSend: (id, taskId) => open(id, taskId, firstRun && !taskId ? 'firstRun' : 'configure'),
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
  const ordinary = { id: general, name: '普通对话', tasks: [] };
  let state = { devices: [] };
  let savedAddress = '';
  const deliveries = new Map(), dismissed = new Set();
  function button(text, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.onclick = () => action(fn);
    return b;
  }
  async function findResult(device, taskId) {
    const groups = await api.remoteCatalog(device);
    for (const group of groups) {
      const task = group.tasks.find((t) => t.id === taskId);
      if (task) return { group, task };
    }
    return null;
  }
  function directoryActions() {
    const changed = $('deviceUrl').value.trim() !== savedAddress;
    $('disconnectDevice').hidden = !state.configured;
    $('saveDevice').hidden = state.configured && !changed && !state.error;
    $('saveDevice').textContent = !state.configured ? '连接设备目录' : changed ? '连接新地址' : '重试连接';
    $('syncDisclosure').hidden = $('saveDevice').hidden;
  }
  $('deviceUrl').oninput = () => {
    $('deviceStatus').textContent = '';
    directoryActions();
  };
  function render(next) {
    state = next;
    if (landingDraft.submission && state.outbox?.some(row => row.id === landingDraft.submission && row.state === 'accepted'))
      clearSentLanding(landingDraft.submission);
    if (remoteView) resumeDelivery(remoteView);
    if (!$('machineSettings').open) return;
    directoryActions();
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
              const result = await findResult(device.id, item.task);
              if (!result) {
                $('deviceStatus').textContent = '对话正在同步，请稍后重试。';
                return;
              }
              $('machineSettings').close();
              $('accountDialog').close();
              await showRemote(device, result.group, result.task);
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
    showMachineName(info.name);
    savedAddress = info.customUrl;
    $('deviceUrl').value = savedAddress;
    $('deviceUrl').placeholder = info.defaultUrl || 'https://…';
    $('deviceUrl').required = !info.defaultUrl;
    $('connectionDetails').open = false;
    $('deviceStatus').textContent = '';
    $('machineSettings').showModal();
    render({ ...state, configured: !!info.url });
    await machineBrowser.refresh(true);
    if (state.error) $('deviceStatus').textContent = state.error;
  }
  async function connectionReport() {
    const report = await api.capabilityReport();
    const features = {
      'history-check': '历史修复',
      'approval-receipts': '批准回执',
      'device-revoke': '撤销设备',
      'delivery-grants': '投递核对',
      diagnostics: '跨机诊断',
      'remote-git': '远端 Git',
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
  $('connectionDetails').ontoggle = () => {
    if ($('connectionDetails').open) connectionReport().catch(showError);
  };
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
  $('manageMachines').onclick = () => action(open);
  $('composerDevice').setAttribute('aria-haspopup', 'menu');
  $('composerDevice').onclick = () => {
    const peers = state.devices.filter(d => d.id !== state.localId);
    if (!peers.length) return action(open);
    sidebarMenu.open($('composerDevice'), [
      [($('machineName').textContent || '本机') + ' · 本机', 'device', () => listTasks(null, null)],
      ...peers.map(d => [d.name + ' · ' + (d.online ? '在线' : d.online === false ? '离线' : '状态未知'), 'device', () => openRemote(d)]),
      null, ['管理机器', 'device', open],
    ]);
  };
  async function saveConnection(enabled) {
    if ($('saveDevice').disabled || (enabled && $('saveDevice').hidden)) return;
    $('saveDevice').disabled = $('disconnectDevice').disabled = $('deviceUrl').disabled = true;
    $('deviceStatus').textContent = enabled ? '正在连接…' : '正在断开连接…';
    try {
      const settings = await api.saveDevice({ url: $('deviceUrl').value, enabled });
      savedAddress = settings.customUrl;
      $('deviceUrl').value = savedAddress;
      machineBrowser.reset();
      await listTasks(task?.id || null);
      await machineBrowser.refresh(true);
      if ($('connectionDetails').open) connectionReport().catch(showError);
      $('deviceStatus').textContent = settings.url
        ? '已连接设备目录。'
        : '已切换为仅本机使用。';
    } catch (e) {
      machineBrowser.reset();
      await machineBrowser.refresh();
      $('deviceStatus').textContent = errorText(e);
      if (state.configured) {
        const settings = await api.deviceSettings().catch(() => null);
        if (settings) {
          savedAddress = settings.customUrl;
          directoryActions();
        }
      }
    } finally {
      $('saveDevice').disabled = $('disconnectDevice').disabled = $('deviceUrl').disabled = false;
    }
  }
  $('machineForm').onsubmit = event => {
    event.preventDefault();
    saveConnection(true);
  };
  $('disconnectDevice').onclick = () => saveConnection(false);
  function openRemote(device, group) {
    $('machineSettings').close();
    $('accountDialog').close();
    showRemote(device, group);
    $('prompt').focus();
  }
  function selectOptions(select, options, chosen) {
    const entries = Array.from(options);
    if (select.length !== entries.length || entries.some(([id, name], i) =>
      select.options[i].value !== id || select.options[i].text !== name))
      select.replaceChildren(...entries.map(([id, name]) => new Option(name, id)));
    if (chosen && select.value !== chosen) select.value = chosen;
  }
  function projectOptions(view, groups) {
    const options = new Map([ordinary, ...(groups || []), view.group].map(g => [g.id, g.name]));
    selectOptions($('remoteProject'), options, view.group.id);
  }
  function selectComposer(view, device) {
    $('remoteEngineChip').hidden = $('remoteProjectChip').hidden = false;
    const groups = machineBrowser.groups(device.id);
    projectOptions(view, groups);
    resumeDelivery(view);
  }
  async function loadRemoteBranches(view) {
    if (view.branchLoad === 'loading') return;
    view.branchLoad = 'loading';
    view.branchIssue = '';
    const select = $('remoteBranch');
    if (!view.branch) select.replaceChildren(new Option('正在读取分支…', ''));
    controls();
    try {
      const { names, current, defaultBranch } = await api.remoteGit(view.device, {
        op: 'branches', scope: { type: 'project', id: view.group.id },
      });
      if (remoteView !== view) return;
      if (!Array.isArray(names) || !names.length) throw Error('项目没有可选的本地分支。');
      view.branch = preferredBaseBranch(names, view.branch || drafts.get(view.key)?.branch, defaultBranch, current);
      selectOptions(select, names.map(name => [name, name]), view.branch);
      view.branchLoad = 'ready';
    } catch (error) {
      if (remoteView !== view) return;
      view.branchLoad = 'failed';
      view.branchIssue = errorText(error);
      select.replaceChildren(new Option('重新读取分支', ''));
    } finally {
      if (remoteView === view) controls();
    }
  }
  function resumeDelivery(view) {
    const prior = deliveries.get(view.key) || state.outbox?.find(row =>
      ['unconfirmed', 'waiting'].includes(row.state) && row.target === view.device &&
      !dismissed.has(row.id) && (view.task ? row.task === view.task :
        row.task === row.id && row.project === view.group.id));
    if (prior) {
      deliveries.set(view.key, prior);
      watch(view, prior);
    }
  }
  function updateDevice(view, device) {
    view.peer = device;
    const ids = new Set(device?.engines || []);
    const chosen = view.remoteTask?.engine || view.engine || drafts.get(view.key)?.agent;
    if (chosen) ids.add(chosen);
    const options = Array.from(ids, id => [id, engineNames[id] || id]);
    selectOptions($('remoteEngine'), options, chosen || options[0]?.[0]);
    view.engine = $('remoteEngine').value || chosen;
    if (device?.name) view.name = device.name;
    $('composerMachine').textContent = view.name;
    $('composerDevice').title = view.name + ' · 选择机器';
    $('target').textContent = view.name + ' / ' + view.group.name;
    const chooseBranch = !view.task && view.group.id !== general && (device?.projectBranches || !!view.branch);
    $('remoteBranchChip').hidden = !chooseBranch;
    if (chooseBranch && device?.online && device.projectBranches && view.branchLoad !== 'ready')
      loadRemoteBranches(view);
    controls();
  }
  function composerControls(view) {
    const delivery = deliveries.get(view.key);
    const closed = view.remoteTask && (view.remoteTask.archived || !['open', 'review'].includes(view.remoteTask.state));
    const unavailable = view.missing ? '此项目已从执行机器移除' :
      !view.peer?.online ? (view.peer?.online === false ? '执行机器离线' : '正在等待设备连接') :
      !view.peer.engines?.includes($('remoteEngine').value) ? '执行机器尚未配置此引擎' :
      view.branch && !view.peer.projectBranches ? '请更新执行机器以使用所选分支' : '';
    const progress = { sending: '正在发送…', waiting: '已发送，等待执行机器接收。',
      unconfirmed: '已保存在本机，恢复连接后会核对回执。', accepted: '机器已接收，正在同步对话。' };
    const status = view.issue || (delivery && progress[delivery.state]) || view.branchIssue ||
      (closed ? '此远端任务已结束。' : unavailable && unavailable + '，可继续编辑草稿。');
    $('dispatchStatus').textContent = status || '';
    $('remoteFeedback').hidden = !status;
    $('newRemoteRequest').hidden = !delivery || delivery.state === 'sending';
    $('remoteProject').disabled = !!view.task || busy;
    $('remoteEngine').disabled = !!view.task || !!delivery || busy;
    const branchPending = !$('remoteBranchChip').hidden && view.branchLoad !== 'ready';
    $('remoteBranch').disabled = busy || !!delivery || !view.peer?.online || view.branchLoad === 'loading';
    $('prompt').readOnly = !!closed || !!delivery || busy;
    $('run').disabled = busy || !!closed || !!delivery || !!unavailable || branchPending || !$('prompt').value.trim();
    $('run').title = '发送到 ' + view.name;
    $('run').setAttribute('aria-label', $('run').title);
  }
  $('remoteProject').onchange = () => {
    const view = remoteView;
    if (!view || view.task) return;
    const group = machineBrowser.groups(view.device)?.find(p => p.id === $('remoteProject').value) || ordinary;
    action(() => openRemote(view.peer || { id: view.device, name: view.name }, group));
  };
  $('remoteEngine').onchange = () => {
    if (remoteView) remoteView.engine = $('remoteEngine').value;
    controls();
  };
  $('remoteBranch').onfocus = () => {
    if (remoteView?.branchLoad === 'failed') loadRemoteBranches(remoteView);
  };
  $('remoteBranch').onchange = () => {
    if (remoteView?.branchLoad !== 'ready') return;
    remoteView.branch = $('remoteBranch').value;
    drafts.set(remoteView.key, { ...drafts.get(remoteView.key), branch: remoteView.branch });
  };
  $('newRemoteRequest').onclick = () => {
    if (!remoteView) return;
    const delivery = deliveries.get(remoteView.key);
    if (!delivery || delivery.state === 'sending') return;
    dismissed.add(delivery.id);
    deliveries.delete(remoteView.key);
    if (!remoteView.task) clearSentLanding(delivery.id);
    $('prompt').value = remoteView.task ? '' : readLanding().text;
    remoteView.issue = '';
    controls();
    $('prompt').focus();
  };
  async function watch(view, delivery) {
    const current = () => remoteView === view && deliveries.get(view.key) === delivery;
    const canOpen = () => current() && !busy && !document.querySelector('dialog[open]');
    if (delivery.state === 'sending' || view.watching === delivery) return;
    view.watching = delivery;
    try {
      while (current()) {
        try {
          const receipt = await api.remoteReceipt(delivery.id);
          if (!current()) return;
          Object.assign(delivery, receipt);
          view.issue = '';
          if (receipt.state === 'failed') {
            view.issue = receipt.detail || '发送失败，请重试。';
            deliveries.delete(view.key);
            dismissed.add(delivery.id);
            if (view.branch && view.peer?.online && view.peer.projectBranches) loadRemoteBranches(view);
            return;
          }
          if (receipt.state === 'accepted' && canOpen()) {
            const peer = view.peer || { id: view.device, name: view.name };
            const result = await findResult(view.device, receipt.task);
            if (result && canOpen()) {
              deliveries.delete(view.key);
              dismissed.add(delivery.id);
              if (!view.task) clearSentLanding(delivery.id);
              else $('prompt').value = '';
              await showRemote(peer, result.group, result.task);
              return;
            }
          }
        } catch (error) {
          if (current()) view.issue = errorText(error) + '。正在核对回执。';
        }
        if (current()) controls();
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    } finally {
      if (view.watching === delivery) view.watching = null;
      if (remoteView === view) controls();
    }
  }
  async function send(view) {
    if (view !== remoteView || $('run').disabled) return;
    const prompt = $('prompt').value.trim();
    const body = { engine: $('remoteEngine').value, project: view.group.id === general ? null : view.group.id, task: view.task || null, prompt };
    if (view.branch) body.branch = view.branch;
    const delivery = { id: crypto.randomUUID(), state: 'sending' };
    if (!view.task) markLandingSend(delivery.id, prompt);
    deliveries.set(view.key, delivery);
    view.issue = '';
    controls();
    try {
      const receipt = await api.remoteDispatch(view.device, { ...body, id: delivery.id });
      Object.assign(delivery, receipt);
    } catch (error) {
      // A lost desktop reply can follow a durable save. Reconcile the original ID first.
      try {
        const saved = await api.remoteReceipt(delivery.id, true);
        if (saved) Object.assign(delivery, saved);
        else {
          deliveries.delete(view.key);
          if (remoteView?.key === view.key) remoteView.issue = errorText(error);
        }
      } catch { delivery.state = 'unconfirmed'; }
    }
    if (remoteView?.key !== view.key) return;
    controls();
    if (deliveries.get(view.key) === delivery) watch(remoteView, delivery);
  }
  return { open, openRemote, render, general, ordinary, selectComposer, updateDevice, projectOptions, composerControls, send };
})();
