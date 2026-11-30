const pendingView = (() => {
  let editing = null,
    previous = '';
  const button = (text, click) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.className = 'text-button';
    b.onclick = () => action(click);
    return b;
  };
  function render(taskId, items = [], active = false, issue = '') {
    $('pendingBox').hidden = !taskId || !items.length;
    $('queueCount').textContent = '待发送 · ' + items.length;
    $('resumeQueue').hidden = active;
    $('queueIssue').hidden = !issue;
    $('queueIssue').textContent = issue || '';
    const version = JSON.stringify([taskId, items]);
    if (version === previous) return;
    previous = version;
    $('pendingRows').replaceChildren(
      ...items.map((item) => {
        const li = document.createElement('li'),
          text = document.createElement('span');
        text.textContent =
          item.prompt + (item.images ? ' · ' + item.images + ' 张图片' : '');
        text.title = item.prompt;
        li.append(
          text,
          button('编辑', async () => {
            const row = await api.beginQueueEdit(taskId, item.id);
            editing = { taskId, id: item.id };
            $('queueText').value = row.prompt;
            $('queueImages').hidden = !row.images;
            $('queueImages').textContent =
              '随消息发送的图片 · ' + row.images + ' 张';
            $('queueEditor').showModal();
            $('queueText').focus();
          }),
          button('撤回', async () => {
            await api.withdrawInput(taskId, item.id);
            await refreshOutput();
          }),
        );
        return li;
      }),
    );
  }
  $('queueEditForm').onsubmit = (e) => {
    e.preventDefault();
    const text = $('queueText').value.trim();
    if (!editing || !text) return;
    action(async () => {
      await api.endQueueEdit(editing.taskId, editing.id, text);
      editing = null;
      $('queueEditor').close();
      await refreshOutput();
    });
  };
  $('cancelQueueEdit').onclick = () => $('queueEditor').close();
  $('queueEditor').onclose = async () => {
    const row = editing;
    editing = null;
    if (row)
      try {
        await api.endQueueEdit(row.taskId, row.id, null);
        await refreshOutput();
      } catch (e) {
        showError(e);
      }
  };
  $('resumeQueue').onclick = () =>
    action(async () => {
      await api.resumeQueue(task.id);
      await refreshOutput();
    });
  return { render };
})();

(() => {
  let selection = null,
    generation = 0;
  async function preview() {
    const seq = ++generation;
    selection = null;
    $('confirmReview').disabled = true;
    $('reviewFiles').replaceChildren();
    $('reviewStatus').textContent = '正在核对 Git 文件…';
    const id = task.id;
    try {
      const plan = await api.previewReview(id, $('reviewMode').value);
      if (seq !== generation || task?.id !== id) return;
      selection = { id, plan };
      const changed = new Set(plan.changed);
      $('reviewFiles').replaceChildren(
        ...[...new Set([...plan.files, ...plan.changed])].map((file) => {
          const li = document.createElement('li');
          li.textContent = file;
          const label = document.createElement('small');
          label.textContent = changed.has(file) ? '本次提交' : '此前已提交';
          li.append(label);
          return li;
        }),
      );
      $('reviewStatus').textContent =
        plan.files.length || plan.changed.length
          ? '审阅版本相对任务起点涉及 ' +
            plan.files.length +
            ' 个文件，本次提交涉及 ' +
            plan.changed.length +
            ' 个文件。'
          : plan.mode === 'staged'
            ? '当前范围没有改动。可先在 Git 面板暂存文件，或切换到全部工作区改动。'
            : '当前范围没有可审阅的改动。';
      $('confirmReview').disabled = !plan.files.length && !plan.changed.length;
    } catch (e) {
      if (seq === generation) $('reviewStatus').textContent = errorText(e);
    }
  }
  $('review').onclick = () => {
    $('reviewMode').value = 'staged';
    $('reviewDialog').showModal();
    preview();
  };
  $('reviewMode').onchange = preview;
  $('refreshReview').onclick = preview;
  $('cancelReview').onclick = () => $('reviewDialog').close();
  $('reviewDialog').onclose = () => {
    generation++;
    selection = null;
  };
  $('confirmReview').onclick = () =>
    action(async () => {
      if (!selection) return;
      const { id, plan } = selection;
      $('confirmReview').disabled = true;
      try {
        const r = await api.review(id, plan);
        $('reviewDialog').close();
        reviewedHere = r.tip;
        diff = r.diff;
        tab = 'diff';
        await listTasks(id);
        await gitSidebar.refresh();
      } catch (e) {
        selection = null;
        $('reviewStatus').textContent = errorText(e);
      }
    });
})();
