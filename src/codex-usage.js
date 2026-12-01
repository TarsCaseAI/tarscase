const codexUsagePanel = (() => {
  const panel = $('codexUsagePanel'), dialog = $('resetForecast');
  let context, quotaRequest = 0, forecastRequest = 0;
  let forecast, forecastFailed = false, clock;
  const element = (tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  function localTime(time) {
    const date = new Date(time), today = new Date(), tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const day = date.toDateString() === today.toDateString() ? '今天'
      : date.toDateString() === tomorrow.toDateString() ? '明天' : date.toLocaleDateString('zh-CN');
    return day + ' ' + date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  function relative(time, now) {
    const minutes = Math.ceil((time - now) / 60000);
    if (minutes <= 0) return '';
    return minutes < 60 ? '约 ' + minutes + ' 分钟后' : '约 ' + Math.round(minutes / 60) + ' 小时后';
  }
  function windowLabel(minutes) {
    if (minutes === 10080) return '本周';
    if (!minutes) return '额度窗口';
    if (minutes % 1440 === 0) return minutes / 1440 + ' 天';
    return minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟';
  }
  async function loadQuota() {
    const request = ++quotaRequest;
    const list = $('quotaWindows');
    $('refreshCodexUsage').disabled = true;
    list.textContent = '正在读取账号额度…';
    try {
      const { account, limits } = await api.codexUsage(task?.engine === 'codex' ? task.id : null);
      if (request !== quotaRequest) return;
      const rows = [];
      for (const bucket of limits) {
        rows.push(element('strong', bucket.name));
        for (const w of bucket.windows) {
          const label = windowLabel(w.minutes);
          const line = element('div', label);
          line.className = 'quota-heading';
          line.append(element('span', '已使用 ' + w.used + '%'));
          const bar = document.createElement('progress');
          bar.max = 100;
          bar.value = w.used;
          bar.setAttribute('aria-label', bucket.name + ' ' + label);
          rows.push(line, bar);
          if (w.resetsAt) {
            const remaining = relative(w.resetsAt, Date.now());
            rows.push(element('small', '重置于 ' + localTime(w.resetsAt) + (remaining ? ' · ' + remaining : '')));
          }
        }
      }
      if (rows.length) list.replaceChildren(...rows);
      else list.textContent = account === 'none' ? '连接 ChatGPT 后可查看订阅额度。'
        : account === 'chatgpt' ? 'Codex 暂未返回额度窗口。' : '此连接不提供 ChatGPT 订阅额度。';
    } catch {
      if (request === quotaRequest) list.textContent = '暂时无法读取账号额度。';
    } finally {
      if (request === quotaRequest) $('refreshCodexUsage').disabled = false;
    }
  }
  function openLink(url) {
    api.openWebLink(url).catch(showError);
  }
  function renderForecast() {
    const now = Date.now();
    const scheduled = forecast?.scheduled, watch = forecast?.watch, latest = forecast?.latest;
    let title = '', note = '', post;
    if (scheduled) {
      title = '已安排重置';
      note = scheduled.time === null ? '具体时间尚未公布'
        : '计划重置时间　' + localTime(scheduled.time) + ' · ' +
          (relative(scheduled.time, now) || '等待确认重置已执行');
      post = scheduled;
    } else if (watch && watch.expires > now) {
      title = watch.chance !== null ? '重置概率 ' + watch.chance + '%' :
        ({ strong: '重置信号很强', elevated: '重置信号偏强' }[watch.level] || '重置观察中');
      note = '预测窗口　' + watch.window + ' · 有效至 ' + localTime(watch.expires);
      post = watch;
    } else if (forecast) {
      title = watch ? '上一次预测已过期' : '当前没有重置预测';
      if (latest) {
        note = '最近一次重置公布于 ' + localTime(latest.time);
        post = latest;
      }
    } else title = forecastFailed ? '无法加载重置预测' : '正在加载最新预测…';
    $('forecastPreview').textContent = scheduled?.time != null ? localTime(scheduled.time) : title;
    $('forecastError').hidden = !forecastFailed;
    const details = $('forecastDetails');
    details.replaceChildren(element('h4', title));
    if (note) details.append(element('p', note));
    if (post?.text) details.append(element('blockquote', post.text));
    if (post?.source) {
      const source = element('button', '查看 @' + post.source.author + ' 的来源帖子 ↗');
      source.className = 'link';
      source.onclick = () => openLink(post.source.url);
      details.append(source);
    }
  }
  async function loadForecast(refresh = false) {
    const request = ++forecastRequest;
    forecastFailed = false;
    renderForecast();
    try {
      const data = await api.codexForecast(refresh);
      if (request === forecastRequest) forecast = data;
    } catch {
      if (request === forecastRequest) forecastFailed = true;
    }
    if (request === forecastRequest) renderForecast();
  }
  function updateClock() {
    clearInterval(clock);
    if (panel.matches(':popover-open') || dialog.open) clock = setInterval(renderForecast, 30000);
  }
  panel.ontoggle = event => {
    if (event.newState === 'open') {
      loadQuota();
      loadForecast();
    } else quotaRequest++;
    updateClock();
  };
  $('refreshCodexUsage').onclick = loadQuota;
  $('openResetForecast').onclick = () => {
    dialog.showModal();
    loadForecast();
    updateClock();
  };
  $('closeForecast').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    updateClock();
    if (!$('codexUsageButton').hidden && !panel.matches(':popover-open')) $('codexUsageButton').focus();
  });
  $('forecastWebsite').onclick = () => openLink('https://codex-resets.com/');
  $('retryForecast').onclick = () => loadForecast(true);
  return {
    select(engine) {
      const next = engine === 'codex' && !remoteView ? task?.id || 'draft' : null;
      $('codexUsageButton').hidden = !next;
      if (next === context) return;
      context = next;
      quotaRequest++;
      if (panel.matches(':popover-open')) panel.hidePopover();
      if (dialog.open) dialog.close();
      $('quotaWindows').replaceChildren();
    },
  };
})();
