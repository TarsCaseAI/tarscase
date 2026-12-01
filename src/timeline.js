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
  function updateTools(row, tools, running) {
    if (!tools?.length) return;
    const signature = JSON.stringify(tools);
    if (row.toolSignature === signature) return;
    if (!row.toolSignature) row.tools.open = running;
    row.toolSignature = signature;
    row.tools.hidden = false;
    row.tools.firstChild.textContent = '工具调用 · ' + tools.length;
    const list = node('ol');
    for (const tool of tools) {
      const item = node('li');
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
    if (row.tools.lastElementChild.tagName === 'OL')
      row.tools.lastElementChild.replaceWith(list);
    else row.tools.append(list);
  }
  function updateChanges(s, row, turn) {
    if (turn.state === 'running' || !s.local || row.changesReady) return;
    row.changesReady = true;
    const files = turn.changes || [];
    if (!files.length && !turn.changeNote) return;
    row.changes.hidden = false;
    row.changes.firstChild.textContent = files.length
      ? '本轮改动 · ' + files.length + ' 个文件'
      : '本轮改动';
    row.changes.append(
      node('small', '比较本轮开始和结束时的工作树，包含期间的手动修改。'),
    );
    if (turn.changeNote) row.changes.append(node('p', turn.changeNote));
    for (const file of files) {
      const entry = node('details', '', 'turn-file');
      entry.append(node('summary', file.path));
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
      row.changes.append(entry);
    }
  }
  function insert(s, turn, fragment) {
    const article = node('article', '', 'conversation-turn');
    const stamp = new Date(turn.started).toLocaleString('zh-CN');
    const heading = node('h4', '你');
    heading.append(node('time', stamp));
    const answer = node('div', '', 'reply markdown-body'),
      status = node('small');
    const author = node(
      'h4',
      { codex: 'Codex', claude: 'Claude', deepseek: 'DeepSeek' }[turn.engine] ||
        'Codex',
    );
    author.append(status);
    article.append(heading, node('p', turn.prompt, 'question'));
    if (s.local && turn.imageCount) {
      const strip = node('div', '', 'image-strip');
      article.append(strip);
      chatImages.history(strip, s.local, turn.id, s.urls).catch((e) => {
        if (strip.isConnected) strip.textContent = errorText(e);
      });
    }
    const tools = disclosure('turn-tools'),
      changes = disclosure('turn-changes');
    article.append(author, tools, answer, changes);
    let fork;
    if (s.local) {
      fork = node('button', '从这轮分叉', 'text-button');
      fork.onclick = () => openFork(s.local, turn.id);
      article.append(fork);
    }
    if (turn.truncated)
      article.append(node('small', '此回复仅显示已同步的前 131072 个字符。'));
    fragment.append(article);
    const row = { status, answer, tools, changes, fork };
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
      const reply =
        turn.reply ||
        (turn.state === 'running'
          ? '正在等待回复…'
          : '此轮没有已保存的文本回复。');
      if (row.text !== reply) {
        if (turn.reply) conversationMarkdown.render(row.answer, reply);
        else row.answer.textContent = reply;
        row.text = reply;
      }
      if (row.fork) row.fork.hidden = turn.state !== 'done';
      row.status.textContent =
        (turn.inherited ? '继承 · ' : '') + (labels[turn.state] || turn.state);
      if (
        turn.state === 'interrupted' &&
        turn.detail &&
        turn.detail !== 'cancelled'
      )
        row.status.textContent += ' · ' + turn.detail;
      updateTools(row, turn.tools, turn.state === 'running');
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
  return { select, refresh };
})();
