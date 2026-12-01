(() => {
  const panel = $('pairPanel');
  const status = $('pairStatus');
  const rounds = $('pairRounds');
  const peer = $('pairPeer');
  const retry = $('pairRetry');
  const stop = $('pairStop');
  const phaseLabels = {
    implementing: 'Codex 正在实现',
    preparing: '正在准备复核版本',
    reviewing: 'Claude 正在复核',
    approved: '复核已通过',
    stopped: '协作已结束',
  };
  const verdictLabels = {
    pass: '通过',
    changes_requested: '要求修改',
    inconclusive: '依据不足',
  };
  const testLabels = { passed: '通过', failed: '失败', not_run: '未运行' };
  let state = null;

  function render(next) {
    state = next;
    panel.hidden = !next;
    rounds.replaceChildren();
    if (!next) return;
    let text = phaseLabels[next.phase] || next.phase;
    if (next.phase === 'reviewing' && next.approval)
      text += ' · 等待批准';
    if (next.issue) text += ' · ' + next.issue;
    status.textContent = text;
    for (const review of next.reviews || []) {
      const li = document.createElement('li');
      const verdict = review.report
        ? verdictLabels[review.report.verdict] || review.report.verdict
        : '复核中';
      li.textContent =
        '复核 ' + (review.tip || '').slice(0, 8) + ' · ' + verdict;
      const report = review.report;
      if (report?.summary) {
        const p = document.createElement('p');
        p.textContent = report.summary;
        li.append(p);
      }
      if (report?.tests?.length) {
        const ul = document.createElement('ul');
        for (const test of report.tests) {
          const item = document.createElement('li');
          item.textContent =
            (testLabels[test.status] || test.status) + ' · ' + test.command;
          ul.append(item);
        }
        li.append(ul);
      }
      rounds.append(li);
    }
    peer.hidden = task?.id === next.owner || next.phase === 'stopped';
    retry.hidden = !(next.issue || next.phase === 'approved');
    stop.hidden = ['approved', 'stopped'].includes(next.phase);
  }

  peer.onclick = () => {
    if (!state) return;
    archivedOnly = false;
    listTasks(state.owner);
  };
  retry.onclick = () =>
    action(async () => {
      if (!state) return;
      await api.retryPair(state.owner);
      await refreshOutput();
    });
  stop.onclick = () =>
    action(async () => {
      if (!state) return;
      const question = '结束协作会停止复核对话。实现任务的改动和工作树会保留。继续？';
      if (!confirm('独立复核\n' + question)) return;
      await api.stopPair(state.owner);
      await refreshOutput();
    });

  window.pairPanel = {
    locked(current) {
      if (!current) return false;
      if (task?.id !== current.owner) return current.phase !== 'stopped';
      return ['implementing', 'preparing', 'reviewing'].includes(
        current.phase,
      );
    },
    active(current) {
      return (
        !!current &&
        ['implementing', 'preparing', 'reviewing'].includes(current.phase) &&
        !current.issue
      );
    },
    render,
  };
})();
