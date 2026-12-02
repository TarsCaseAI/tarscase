(() => {
  const api = window.studio;
  const el = id => document.getElementById(id);
  const dialog = el('aboutDialog');
  const check = el('checkAppUpdate');
  const release = el('openAppRelease');
  let pendingNotice = false;

  function message(text = '') {
    el('appUpdateMessage').textContent = text;
    el('appUpdateMessage').hidden = !text;
  }
  function render({ version, phase, latest }) {
    el('appVersion').textContent = version;
    check.disabled = phase === 'checking';
    release.textContent = phase === 'available' ? '前往下载' : '查看发布页';
    release.classList.toggle('primary', phase === 'available');
    check.classList.toggle('primary', phase !== 'available');
    message({
      checking: '正在检查更新…',
      current: '已是最新版本。',
      pending: '已发布 ' + latest + '，Windows 安装包尚未就绪。',
      available: '发现新版本 ' + latest + '。',
      error: '暂时无法检查更新，请重试或查看发布页。',
    }[phase]);
  }
  function showNotice() {
    if (!pendingNotice || el('workspaceMain').hidden || document.querySelector('dialog[open]')) return;
    pendingNotice = false;
    dialog.showModal();
  }
  api.onAppUpdate((state, announce) => {
    render(state);
    if (state.phase !== 'checking' && state.phase !== 'available') pendingNotice = false;
    if (announce && !dialog.open) {
      pendingNotice = true;
      showNotice();
    }
  });
  document.addEventListener('close', showNotice, true);
  window.addEventListener('workspaceOpened', showNotice);
  el('accountAbout').onclick = async () => {
    pendingNotice = false;
    dialog.showModal();
    try { render(await api.appUpdateStatus()); }
    catch { message('无法读取客户端版本，请重新打开「关于」。'); }
  };
  check.onclick = async () => {
    check.disabled = true;
    try { render(await api.checkAppUpdate()); }
    catch { check.disabled = false; message('暂时无法检查更新，请重试。'); }
  };
  release.onclick = () => api.openAppRelease().catch(() => message('无法打开浏览器，请重试。'));
  el('closeAbout').onclick = () => dialog.close();
})();
