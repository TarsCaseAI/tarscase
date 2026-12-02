let forkDraft;
function openFork(source, run) {
  action(async () => {
    const plan = await api.previewFork(source, run);
    if (task?.id !== source) return;
    forkDraft = { source, run, id: crypto.randomUUID(), plan };
    $('forkHistory').textContent =
      '保留截至 ' +
      new Date(plan.started).toLocaleString('zh-CN') +
      ' 这轮回复的对话。新会话使用原引擎，首次发送时带上已保存的提问和回复文本。';
    $('forkCode').hidden = !plan.head;
    if (plan.head)
      $('forkCode').textContent =
        '独立工作树从源任务当前已提交的 ' +
        plan.head.slice(0, 8) +
        ' 开始，合并目标为 ' +
        plan.target +
        '。' +
        (plan.dirty ? '源工作树有未提交改动，这些改动会留在原处。' : '');
    $('forkError').hidden = true;
    $('createFork').disabled = false;
    $('forkDialog').showModal();
  });
}
$('closeFork').onclick = () => $('forkDialog').close();
$('createFork').onclick = () =>
  action(async () => {
    const { source, run, id, plan } = forkDraft;
    $('createFork').disabled = true;
    try {
      const child = await api.forkConversation(source, run, id, plan);
      $('forkDialog').close();
      archivedOnly = false;
      await listTasks(child.id, child.project);
      $('prompt').focus();
    } catch (e) {
      if (!$('forkDialog').open) throw e;
      $('forkError').hidden = false;
      $('forkError').textContent = errorText(e);
    } finally {
      $('createFork').disabled = false;
    }
  });

const pendingView = (() => {
  let editing = null,
    previous = '';
  const button = (text, click) => {
    const b = document.createElement('button');
    b.title = text;
    b.setAttribute('aria-label', text);
    b.className = 'icon-button';
    if (text === '编辑') b.append($('newTask').querySelector('svg').cloneNode(true));
    else b.textContent = '×';
    b.onclick = () => action(click);
    return b;
  };
  function render(taskId, items = [], activeRun = null, issue = '') {
    $('pendingBox').hidden = !taskId || !items.length;
    $('pendingCount').textContent = items.length + ' 条待发送';
    $('resumeQueue').hidden = !!activeRun || !!items[0]?.steer_run;
    $('queueIssue').hidden = !issue;
    $('queueIssue').textContent = issue || '';
    const version = JSON.stringify([taskId, activeRun, items]);
    if (version === previous) return;
    previous = version;
    $('pendingRows').replaceChildren(
      ...items.map((item) => {
        const li = document.createElement('li'),
          text = document.createElement('span');
        text.textContent =
          item.prompt + (item.images ? ' · ' + item.images + ' 张图片' : '');
        text.title = item.prompt;
        li.append(text);
        if (item.steerMode || item.steering || item.steer_run) {
          const steer = document.createElement('button');
          steer.type = 'button';
          steer.className = 'queue-steer';
          steer.disabled = !item.steerMode || item.steering;
          steer.textContent = item.steering ? '引导中…' : item.steer_run ? '引导待核实' : '引导';
          steer.title = item.steer_run && !item.steering ? '请核对回复，确认后可撤回这条待发送消息'
            : item.steerMode === 'interrupt' ? '停止当前回复，接着发送这条消息' : '用这条消息引导当前回复';
          steer.onclick = () => action(async () => {
            try { await api.steerInput(taskId, item.id, activeRun, item.steerMode); }
            finally { await refreshOutput(); }
          });
          li.append(steer);
        }
        const edit = button('编辑', async () => {
          const row = await api.beginQueueEdit(taskId, item.id);
          editing = { taskId, id: item.id };
          $('queueText').value = row.prompt;
          $('queueImages').hidden = !row.images;
          $('queueImages').textContent =
            '随消息发送的图片 · ' + row.images + ' 张';
          $('queueEditor').showModal();
          $('queueText').focus();
        });
        const withdraw = button('撤回', async () => {
          await api.withdrawInput(taskId, item.id);
          await refreshOutput();
        });
        edit.disabled = !!item.steer_run || item.steering;
        withdraw.disabled = item.steering;
        li.append(edit, withdraw);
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
      const hasChanges = plan.files.length > 0 || plan.changed.length > 0;
      $('reviewStatus').textContent = hasChanges
        ? '审阅版本相对任务起点涉及 ' +
          plan.files.length +
          ' 个文件，本次提交涉及 ' +
          plan.changed.length +
          ' 个文件。'
        : plan.mode === 'staged'
          ? '当前范围没有改动。可暂存文件，或选择全部工作区改动，核对任务是否与目标一致。'
          : '工作树内容与任务起点一致。可以确认这个无文件差异的审阅版本。';
      $('confirmReview').disabled = !hasChanges && plan.mode === 'staged';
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
