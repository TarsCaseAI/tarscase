const remoteActivity = (() => {
  const toolStates = {
    pending: '待执行',
    in_progress: '执行中',
    completed: '完成',
    failed: '失败',
    unconfirmed: '结果待核实',
  };
  const kinds = {
    read: '读取',
    edit: '编辑',
    execute: '命令',
    search: '搜索',
    fetch: '获取',
    other: '工具',
  };
  function content(id, text) {
    const element = $(id);
    element.hidden = !text;
    element.textContent = text || '';
  }
  function render(view, snapshot, issue = '') {
    if (remoteView !== view) return;
    const { live, decision } = snapshot;
    const choice = view.choice;
    let status = issue;
    if (!status && choice) {
      if (choice.state === 'waiting') status = '决定已提交，等待执行机器确认。';
      if (choice.state === 'applied')
        status = choice.allow
          ? '执行机器已收到「允许本次」。'
          : '执行机器已收到「拒绝」。';
      if (choice.state === 'unconfirmed')
        status = '执行机器已登记决定，处理结果待核对。';
      if (choice.state === 'expired')
        status = '请求已结束，请在执行机器上核对结果。';
      if (choice.state === 'sending') status = '正在提交决定…';
      if (choice.state === 'unknown')
        status = '暂未取得执行机器的回执，可重试同一请求。';
    }
    if (!status && decision === 'waiting')
      status = '已有设备提交决定，等待执行机器确认。';
    if (!status && decision === 'unconfirmed') status = '批准处理结果待核对。';
    if (!status && decision === 'expired')
      status = '远程决定已过期，请在执行机器上核对。';
    $('remoteActivity').hidden = !live && !status;
    $('remoteActivityTitle').textContent = live
      ? '工作中'
      : '远端运行进展';
    content('remoteActivityPrompt', live?.prompt);
    content('remoteActivityReply', live?.reply);
    const list = $('remoteActivityTools');
    const group = $('remoteToolGroup');
    group.hidden = !live?.tools.length;
    const run = live?.run || '';
    if (group.dataset.run !== run) {
      group.open = false;
      group.dataset.run = run;
    }
    const version = JSON.stringify(live?.tools || []);
    if (list.dataset.version !== version) {
      list.dataset.version = version;
      const tools = live?.tools || [];
      group.querySelector('summary').textContent = tools.length === 8 ? '最近 8 次调用' : toolCallSummary(tools);
      list.replaceChildren(
        ...(live?.tools || []).map((tool) => {
          const li = document.createElement('li');
          li.textContent =
            (kinds[tool.kind] || '工具') +
            ' · ' +
            tool.title +
            ' · ' +
            (toolStates[tool.status] || tool.status);
          return li;
        }),
      );
    }
    const approval = live?.approval;
    $('remoteApproval').hidden = !approval;
    content('remoteApprovalTitle', approval?.title);
    content('remoteApprovalDetail', approval?.detail);
    content('remoteDecisionStatus', status);
    for (const [id, allow] of [
      ['remoteAllow', true],
      ['remoteDeny', false],
    ]) {
      const button = $(id);
      button.hidden = !approval?.id;
      button.disabled =
        !!issue ||
        !approval?.id ||
        !!decision ||
        view.sending ||
        (choice?.id === approval?.id &&
          ['waiting', 'applied', 'expired', 'unconfirmed'].includes(
            choice?.state,
          ));
      button.onclick = approval?.id
        ? () => respond(view, snapshot, allow)
        : null;
    }
  }
  async function respond(view, snapshot, allow) {
    if (view !== remoteView || view.sending) return;
    const { run, approval } = snapshot.live;
    const choice = { id: approval.id, allow, state: 'sending' };
    view.choice = choice;
    view.sending = true;
    render(view, snapshot);
    try {
      const result = await api.remoteDecision(
        view.device,
        view.task,
        run,
        choice.id,
        allow,
      );
      choice.state = result.state;
    } catch (error) {
      choice.state = 'unknown';
      render(view, snapshot, errorText(error));
    } finally {
      view.sending = false;
      if (view === remoteView) await refresh();
    }
  }
  async function refresh() {
    const view = remoteView;
    if (!view?.task || view.loadingActivity || view.sending) return;
    const choice = view.choice;
    view.loadingActivity = true;
    try {
      const snapshot = await api.remoteActivity(
        view.device,
        view.task,
        choice?.id,
      );
      if (view !== remoteView || view.choice !== choice || view.sending) return;
      if (choice && snapshot.receipt) Object.assign(choice, snapshot.receipt);
      else if (choice && choice.state === 'waiting') choice.state = 'expired';
      if (
        snapshot.live?.approval?.id &&
        choice &&
        choice.id !== snapshot.live.approval.id
      )
        view.choice = null;
      const finished = view.liveRun && view.liveRun !== snapshot.live?.run;
      view.liveRun = snapshot.live?.run;
      render(
        view,
        snapshot,
        snapshot.unsupported ? '更新设备目录后即可查看运行进展。' : '',
      );
      if (finished) await timelineView.refresh();
    } catch (error) {
      render(view, { live: null }, errorText(error));
    } finally {
      view.loadingActivity = false;
    }
  }
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 2000);
  return { refresh };
})();
