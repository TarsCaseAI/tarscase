(() => {
  const dialog = $('integrationDialog');
  let selected,
    taskId,
    diffRequest = 0;

  function message(id, text) {
    $(id).textContent = text;
    $(id).hidden = !text;
  }
  function button(label, click) {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = click;
    return b;
  }
  async function showFile(path) {
    const seq = ++diffRequest;
    message('conflictDiff', '正在读取差异…');
    try {
      const patch = await api.filePatch(
        { type: 'task', id: taskId },
        selected,
        path,
        'working',
      );
      if (seq === diffRequest)
        message(
          'conflictDiff',
          path +
            '\n' +
            (patch.text || '此文件没有可显示的文本差异。') +
            (patch.truncated ? '\n… 仅显示前 256 KiB' : ''),
        );
    } catch (e) {
      if (seq === diffRequest) message('conflictDiff', errorText(e));
    }
  }
  function conflictRow(file) {
    const li = document.createElement('li');
    li.append(button(file, () => showFile(file)));
    for (const [choice, label] of [
      ['task', '采用任务版'],
      ['target', '采用目标版'],
      ['edited', '标记手动解决'],
    ]) {
      li.append(
        button(label, () => {
          const question =
            choice === 'edited'
              ? '确认已手动处理冲突，并暂存工作树中此文件的结果？'
              : label + '将替换此文件当前的内容，包括可能的删除。继续？';
          if (confirm(file + '\n' + question)) run('resolve', file, choice);
        }),
      );
    }
    return li;
  }
  function render(state, result = '') {
    selected = state;
    ++diffRequest;
    message('conflictDiff', '');
    const paused = !!state.operation;
    const latest = state.base === state.target;
    const canStart = !latest && !state.dirty;
    const target = task.target + '（' + state.target.slice(0, 8) + '）';
    $('integrationConflicts').replaceChildren(
      ...state.conflicts.map(conflictRow),
    );
    $('integrationFolder').hidden = !paused && !state.dirty;
    $('abortIntegration').hidden = !paused;
    const apply = $('applyIntegration');
    apply.hidden = !paused && !canStart && !(result === 'updated' && latest);
    apply.disabled = paused && state.conflicts.length > 0;
    if (paused) {
      message(
        'integrationStatus',
        '正在整合 ' +
          target +
          '。' +
          (state.conflicts.length
            ? '还有 ' +
              state.conflicts.length +
              ' 个冲突文件。点击文件名查看差异，也可打开工作树手动编辑。'
            : '冲突已解决，可以提交暂存的整合结果。'),
      );
      apply.textContent = '继续整合';
      apply.onclick = () => run('continue');
    } else if (result === 'updated' && latest) {
      message(
        'integrationStatus',
        '任务已更新到 ' + target + '。请重新核对改动并生成审阅版本。',
      );
      apply.textContent = '重新审阅';
      apply.onclick = () => {
        dialog.close();
        $('review').click();
      };
    } else {
      const prefix = result === 'aborted' ? '整合已中止。' : '';
      message(
        'integrationStatus',
        prefix +
          (latest
            ? '任务起点已与 ' + target + ' 一致。'
            : state.dirty
              ? '目标为 ' +
                target +
                '。请先提交或自行保存工作树的改动，再刷新。'
              : '将 ' +
                target +
                ' 合入当前任务分支。已有任务提交会保留，完成后需要重新审阅。'),
      );
      apply.textContent = '合入目标分支';
      apply.onclick = () => run('start');
    }
  }
  function run(operation, file, choice) {
    const id = taskId;
    action(async () => {
      $('integrationControls').disabled = true;
      message('integrationError', '');
      try {
        const state =
          operation === 'refresh'
            ? await api.integrationStatus(id)
            : await api.integrate(id, operation, selected, file, choice);
        if (task?.id !== id) return;
        if (
          operation !== 'refresh' ||
          !!task.integrating !== !!state.operation
        ) {
          await listTasks(id);
          await gitSidebar.refresh();
        }
        if (!dialog.open || task?.id !== id) return;
        const updated =
          (operation === 'start' || operation === 'continue') &&
          !state.operation;
        render(
          state,
          updated ? 'updated' : operation === 'abort' ? 'aborted' : '',
        );
      } catch (e) {
        if (task?.id !== id) return;
        if (operation !== 'refresh') {
          await listTasks(id);
          await gitSidebar.refresh();
        }
        if (!dialog.open) throw e;
        selected = null;
        ++diffRequest;
        $('integrationConflicts').replaceChildren();
        for (const key of [
          'applyIntegration',
          'abortIntegration',
          'conflictDiff',
        ])
          $(key).hidden = true;
        message('integrationStatus', '刷新后可查看当前整合状态。');
        message('integrationError', errorText(e));
      } finally {
        $('integrationControls').disabled = false;
      }
    });
  }
  $('updateTask').onclick = () => {
    taskId = task.id;
    selected = null;
    $('integrationTitle').textContent = '更新任务分支 · ' + task.target;
    for (const key of [
      'applyIntegration',
      'abortIntegration',
      'integrationFolder',
      'conflictDiff',
    ])
      $(key).hidden = true;
    $('integrationConflicts').replaceChildren();
    message('integrationStatus', '正在核对任务和目标分支…');
    dialog.showModal();
    run('refresh');
  };
  $('refreshIntegration').onclick = () => run('refresh');
  $('integrationFolder').onclick = () => action(() => api.folder(taskId));
  $('abortIntegration').onclick = () => {
    if (confirm('中止这次整合？Git 会撤销这次整合中的冲突处理。')) run('abort');
  };
  $('closeIntegration').onclick = () => dialog.close();
  dialog.onclose = () => {
    ++diffRequest;
  };
})();
