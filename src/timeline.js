function toolCallSummary(tools) {
  if (!tools.length) return '';
  const commands = tools.filter((tool) => tool.kind === 'execute' || tool.kind === 'bash').length;
  const other = tools.length - commands;
  return '调用了 ' + [commands && commands + ' 个命令', other && other + ' 次工具'].filter(Boolean).join('、');
}

const timelineView = (() => {
  let source = null;
  function node(tag, text = '', css = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    if (css) element.className = css;
    return element;
  }
  function select(next) {
    if (source?.key === next?.key) return;
    if (source) source.urls.forEach(URL.revokeObjectURL);
    source = next && {
      ...next,
      rows: new Map(),
      urls: [],
      oldest: Infinity,
      newest: 0,
      more: false,
    };
    $('conversationTurns').replaceChildren();
    $('olderTurns').hidden = true;
    $('timelineStatus').textContent = '';
  }
  function disclosure(css) {
    const box = node('details', '', css);
    box.hidden = true;
    box.append(node('summary'));
    return box;
  }
  const toolKinds = {
    read: '读取',
    edit: '编辑',
    execute: '命令',
    search: '搜索',
    fetch: '获取',
    delete: '删除',
    move: '移动',
    other: '工具',
  };
  const toolStates = {
    pending: '待执行',
    in_progress: '执行中',
    completed: '完成',
    failed: '失败',
    unconfirmed: '未收到结果',
  };
  const decisions = {
    waiting: '等待批准',
    allowed: '已允许',
    denied: '已拒绝',
    cancelled: '批准已取消',
  };
  function workedFor(started, ended) {
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return '';
    const seconds = Math.floor((ended - started) / 1000);
    const minutes = Math.floor(seconds / 60);
    return '工作了' + (minutes ? minutes + '分' : '') + seconds % 60 + '秒';
  }
  function showElapsed(element, start, end) {
    const duration = workedFor(start, end);
    const text = duration ? '（' + duration + '）' : '';
    if (element.textContent !== text) element.textContent = text;
  }
  function tick() {
    for (const element of $('conversationTurns').querySelectorAll('[data-live-start]'))
      showElapsed(element, Number(element.dataset.liveStart), Date.now());
  }
  function updateTools(row, tools, timing) {
    const { started, ended, state } = timing || {};
    if (state === 'running') row.elapsed.dataset.liveStart = started;
    else delete row.elapsed.dataset.liveStart;
    showElapsed(row.elapsed, started, state === 'running' ? Date.now() : ended);
    const signature = JSON.stringify(tools);
    if (row.toolSignature === signature) return;
    row.toolSignature = signature;
    row.element.firstChild.replaceChildren(toolCallSummary(tools), row.elapsed);
    const list = node('ol');
    for (const tool of tools) {
      const item = node('li', '', 'tool-' + (tool.approval === 'waiting' ? 'waiting' : tool.status || 'pending'));
      const state = toolStates[tool.status];
      const status =
        tool.approval === 'waiting'
          ? decisions.waiting
          : [decisions[tool.approval], state, tool.detail]
              .filter(Boolean)
              .join(' · ');
      item.append(
        node('small', toolKinds[tool.kind] || '工具'),
        node('span', tool.title || '调用工具'),
        node('small', status, 'tool-status'),
      );
      list.append(item);
    }
    if (row.element.lastElementChild.tagName === 'OL')
      row.element.lastElementChild.replaceWith(list);
    else row.element.append(list);
  }
  const planStates = { pending: '待执行', in_progress: '进行中', completed: '已完成' };
  function planItem(tag, entry, prefix = '') {
    const item = node(tag, '', 'plan-' + entry.status);
    item.append(node('span', '', 'plan-mark'), node('span', prefix + entry.content, 'plan-text'));
    return item;
  }
  function updatePlan(row, entries) {
    const signature = JSON.stringify(entries || []);
    if (row.planSignature === signature) return;
    row.planSignature = signature;
    row.plan.hidden = !entries?.length;
    if (!entries?.length) return;
    const current =
      entries.find((entry) => entry.status === 'in_progress') ||
      entries.find((entry) => entry.status === 'pending') ||
      entries.at(-1);
    const done = entries.filter((entry) => entry.status === 'completed').length;
    const summary = planItem('summary', current, planStates[current.status] + '：');
    summary.append(node('small', done + '/' + entries.length, 'plan-count'));
    const list = node('ol');
    list.append(...entries.map((entry) => planItem('li', entry)));
    row.plan.replaceChildren(summary, list);
  }
  function updateContent(row, turn) {
    const text = turn.reply || '';
    const split = turn.finalReplyStart;
    const fold = turn.state === 'done' && Number.isInteger(split) &&
      !!text.slice(split).trim() && (split > 0 || !!turn.tools?.length);
    if (fold && row.toggle.hidden) {
      const open = !!row.content.querySelector('details[open]');
      row.toggle.setAttribute('aria-expanded', String(open));
      row.content.hidden = !open;
    }
    if (!fold) row.content.hidden = false;
    row.toggle.hidden = !fold;
    row.status.hidden = fold;
    row.final.hidden = !fold;
    if (fold) {
      const answer = text.slice(split);
      if (row.finalText !== answer) conversationMarkdown.render(row.final, answer);
      row.finalText = answer;
    }
    const reply = fold ? text.slice(0, split) : text;
    const sections = [];
    let offset = 0;
    let lastGroup;
    for (const tool of turn.tools || []) {
      const end = Math.min(tool.replyOffset ?? reply.length, reply.length);
      if (end > offset) {
        sections.push({ text: reply.slice(offset, end) });
        offset = end;
      }
      if (!sections.at(-1)?.tools) {
        lastGroup = { tools: [] };
        sections.push(lastGroup);
      }
      lastGroup.tools.push(tool);
    }
    if (offset < reply.length) sections.push({ text: reply.slice(offset) });
    if (!sections.length && !fold)
      sections.push({ text: turn.state === 'running' ? '正在等待回复…' : '此轮没有已保存的文本回复。' });

    for (const [index, section] of sections.entries()) {
      const isTools = !!section.tools;
      let view = row.sections[index];
      if (!view || view.isTools !== isTools) {
        const element = isTools ? node('details', '', 'turn-tools') : node('div', '', 'reply markdown-body');
        if (isTools) element.append(node('summary'));
        if (view) view.element.replaceWith(element);
        else row.content.append(element);
        view = { element, isTools, elapsed: isTools && node('span') };
        row.sections[index] = view;
      }
      if (isTools) updateTools(view, section.tools, !fold && section === lastGroup && turn);
      else if (view.text !== section.text) {
        conversationMarkdown.render(view.element, section.text);
        view.text = section.text;
      }
    }
    while (row.sections.length > sections.length) row.sections.pop().element.remove();
  }
  function updateChanges(s, row, turn) {
    if (turn.state === 'running' || !s.local || row.changesReady) return;
    row.changesReady = true;
    const files = turn.changes || [];
    if (!files.length && !turn.changeNote) return;
    row.changes.hidden = false;
    const summary = row.changes.firstChild;
    summary.textContent = files.length ? files.length + ' 个文件有改动' : '本轮改动';
    summary.title = '比较本轮开始和结束时的工作树';
    summary.hidden = files.length === 1 && !turn.changeNote;
    row.changes.open = true;
    const totals = { added: 0, removed: 0 };
    if (turn.changeNote) row.changes.append(node('p', turn.changeNote));
    const previewCount = 4;
    const extraFiles = node('div');
    for (const [index, file] of files.entries()) {
      const entry = node('details', '', 'turn-file');
      const fileRow = node('summary');
      fileRow.title = file.path;
      const split = file.path.lastIndexOf('/');
      const name = node('span', file.path.slice(split + 1), 'change-name');
      fileRow.append(name);
      if (split >= 0) fileRow.append(node('small', file.path.slice(0, split), 'change-dir'));
      totals.added += file.added;
      totals.removed += file.removed;
      showLineCounts(fileRow, file);
      entry.append(fileRow);
      const preview = node('pre', '读取中…');
      entry.append(preview);
      let loaded = false;
      entry.ontoggle = async () => {
        if (!entry.open || loaded) return;
        loaded = true;
        try {
          const patch = await api.turnPatch(s.local, turn.id, file.path);
          if (source !== s) return;
          const lines = document.createDocumentFragment();
          let group, previous;
          for (const line of patch.match(/[^\n]+\n?|\n/g) || []) {
            const kind = line.startsWith('@@')
              ? 'patch-range'
              : line.startsWith('+') && !line.startsWith('+++ ')
                ? 'patch-add'
                : line.startsWith('-') && !line.startsWith('--- ')
                  ? 'patch-del'
                  : '';
            if (kind !== previous) {
              group = node('span', '', kind);
              lines.append(group);
              previous = kind;
            }
            group.append(line);
          }
          preview.replaceChildren(lines);
        } catch (error) {
          loaded = false;
          preview.textContent = errorText(error);
        }
      };
      const parent = index < previewCount ? row.changes : extraFiles;
      parent.append(entry);
    }
    if (files.length && !summary.hidden) showLineCounts(summary, totals);
    if (files.length > previewCount) {
      extraFiles.hidden = true;
      extraFiles.id = 'turn-extra-files-' + turn.seq;
      const showMore = '再显示 ' + (files.length - previewCount) + ' 个';
      const button = node('button', showMore, 'turn-file-toggle');
      button.type = 'button';
      button.setAttribute('aria-controls', extraFiles.id);
      button.setAttribute('aria-expanded', 'false');
      button.onclick = () => {
        extraFiles.hidden = !extraFiles.hidden;
        button.setAttribute('aria-expanded', String(!extraFiles.hidden));
        button.textContent = extraFiles.hidden ? showMore : '收起';
      };
      row.changes.append(extraFiles, button);
    }
  }
  function showLineCounts(parent, { added, removed }) {
    if (!Number.isFinite(added) || !Number.isFinite(removed) || !(added || removed)) return;
    const counts = node('span', '', 'line-counts');
    counts.append(node('span', '+' + added, 'patch-add'), node('span', '−' + removed, 'patch-del'));
    counts.title = '新增 ' + added + ' 行，删除 ' + removed + ' 行';
    parent.append(counts);
  }
  function insert(s, turn, fragment) {
    const article = node('article', '', 'conversation-turn');
    const date = new Date(turn.started);
    const userRow = node('div', '', 'user-row');
    const stack = node('div', '', 'user-stack');
    const time = node('time', date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
    time.title = date.toLocaleString('zh-CN');
    const avatar = node('account-avatar', '', 'turn-avatar');
    avatar.setAttribute('role', 'img');
    avatar.setAttribute('aria-label', '你');
    stack.append(time);
    userRow.append(stack, avatar);
    article.append(userRow);
    const content = node('div', '', 'turn-content'),
      status = node('small');
    const final = node('div', '', 'reply markdown-body final-reply');
    final.hidden = true;
    const toggle = node('button', '', 'work-toggle');
    toggle.type = 'button';
    toggle.hidden = true;
    content.id = 'turn-work-' + turn.seq;
    toggle.setAttribute('aria-controls', content.id);
    toggle.onclick = () => {
      content.hidden = !content.hidden;
      toggle.setAttribute('aria-expanded', String(!content.hidden));
    };
    const author = node('h4');
    author.title = engineNames[turn.engine] || 'Codex';
    author.append(status, toggle);
    if (s.local && turn.imageCount) {
      const strip = node('div', '', 'image-strip');
      stack.append(strip);
      chatImages.history(strip, s.local, turn.id, s.urls).catch((e) => {
        if (strip.isConnected) strip.textContent = errorText(e);
      });
    }
    if (turn.prompt) stack.append(node('p', turn.prompt, 'question'));
    const changes = disclosure('turn-changes');
    const plan = disclosure('turn-plan');
    article.append(author, plan, content, final, changes);
    let fork;
    if (s.local) {
      fork = node('button', '', 'text-button turn-fork');
      fork.title = '从这轮分叉';
      fork.setAttribute('aria-label', fork.title);
      fork.append($('branchChip').querySelector('svg').cloneNode(true));
      fork.onclick = () => openFork(s.local, turn.id);
      article.append(fork);
    }
    if (turn.truncated)
      article.append(node('small', '此回复仅显示已同步的前 131072 个字符。'));
    fragment.append(article);
    const row = { article, status, toggle, content, final, sections: [], changes, plan, fork, stack, steerCount: 0, prompts: [turn.prompt] };
    s.rows.set(turn.seq, row);
    return row;
  }
  async function read(s, older) {
    const page = await s.load(
      older && Number.isFinite(s.oldest) ? s.oldest : undefined,
    );
    if (s !== source) return;
    const items = page.items ?? page;
    const hasMore = page.items ? !!page.hasMore : items.length === 10;
    const scroller = $('details');
    const height = scroller.scrollHeight,
      top = scroller.scrollTop;
    const follow = !s.rows.size || height - top - scroller.clientHeight < 90;
    // If the source advanced by a whole page, fetch missing history on demand.
    if (
      !older &&
      s.rows.size &&
      hasMore &&
      items.at(-1).seq > s.newest
    ) {
      s.rows.clear();
      s.urls.forEach(URL.revokeObjectURL);
      s.urls.length = 0;
      s.oldest = Infinity;
      s.newest = 0;
      $('conversationTurns').replaceChildren();
    }
    const extend = older || !s.rows.size;
    const fragment = document.createDocumentFragment();
    for (const turn of items.slice().reverse()) {
      const row = s.rows.get(turn.seq) || insert(s, turn, fragment);
      for (const steer of (turn.steers || []).slice(row.steerCount)) {
        row.stack.append(node('p', '引导：' + steer.prompt, 'question'));
        row.prompts.push(steer.prompt);
        if (steer.images) {
          const strip = node('div', '', 'image-strip');
          row.stack.append(strip);
          chatImages.history(strip, s.local, steer.id, s.urls).catch(error => {
            if (strip.isConnected) strip.textContent = errorText(error);
          });
        }
        row.steerCount++;
      }
      row.article.dataset.state = turn.state;
      updatePlan(row, turn.plan);
      updateContent(row, turn);
      if (row.fork) row.fork.hidden = turn.state !== 'done';
      let status = turn.state === 'running' ? '工作中' : labels[turn.state] || turn.state;
      if (turn.state === 'done')
        status = workedFor(turn.started, turn.ended) || status;
      const label = (turn.inherited ? '继承 · ' : '') + status;
      row.status.textContent = row.status.hidden ? '' : label;
      row.toggle.textContent = row.toggle.hidden ? '' : label;
      if (
        turn.state === 'interrupted' &&
        turn.detail &&
        turn.detail !== 'cancelled'
      )
        row.status.textContent += ' · ' + turn.detail;
      updateChanges(s, row, turn);
      s.oldest = Math.min(s.oldest, turn.seq);
      s.newest = Math.max(s.newest, turn.seq);
    }
    if (older) $('conversationTurns').prepend(fragment);
    else $('conversationTurns').append(fragment);
    if (extend) s.more = hasMore;
    $('olderTurns').hidden = !s.more;
    $('olderTurns').textContent = '加载更早的消息';
    $('timelineStatus').textContent = s.rows.size
      ? ''
      : s.local
        ? '发送第一条消息，开始这个对话。'
        : '暂无已同步的消息。';
    if (older) scroller.scrollTop = top + scroller.scrollHeight - height;
    else if (follow && !$('chat').hidden)
      scroller.scrollTop = scroller.scrollHeight;
  }
  async function refresh(older = false, cursor) {
    const s = source;
    if (!s) return;
    if (s.loading) {
      await s.loading;
      if (s !== source || older) return;
    }
    if (!older && cursor && cursor === s.cursor) return;
    $('olderTurns').disabled = true;
    s.loading = read(s, older)
      .then(() => {
        if (!older) s.cursor = cursor;
      })
      .catch((e) => {
        if (source !== s) return;
        $('timelineStatus').textContent = errorText(e);
        $('olderTurns').hidden = false;
        $('olderTurns').textContent = '重试';
        s.retryOlder = older;
      })
      .finally(() => {
        s.loading = null;
        if (source === s) $('olderTurns').disabled = false;
      });
    await s.loading;
  }
  $('olderTurns').onclick = () =>
    refresh(
      $('olderTurns').textContent === '重试' ? !!source?.retryOlder : true,
    );
  const toolDisplay = $('toolDisplay');
  function showToolDisplay(value) {
    toolDisplay.value = value || 'all';
    if (!toolDisplay.value) toolDisplay.value = 'all';
    document.body.dataset.tools = toolDisplay.value;
  }
  showToolDisplay(localStorage.getItem('tarscase:toolDisplay'));
  toolDisplay.onchange = () => {
    localStorage.setItem('tarscase:toolDisplay', toolDisplay.value);
    showToolDisplay(toolDisplay.value);
  };
  window.addEventListener('storage', (event) => {
    if (event.key === 'tarscase:toolDisplay') showToolDisplay(event.newValue);
  });
  function prompts() {
    if (!source) return [];
    return [...source.rows.entries()]
      .sort(([a], [b]) => b - a)
      .flatMap(([, row]) => row.prompts.filter(Boolean).reverse());
  }
  return { select, refresh, tick, prompts };
})();
