(() => {
  const api = window.studio;
  const el = (id) => document.getElementById(id);
  const names = { github: 'GitHub', google: 'Google' };
  let avatarUrl = null, avatarInitial = '你';
  class AccountAvatar extends HTMLElement {
    connectedCallback() {
      this.render();
    }
    render() {
      const initial = document.createElement('span');
      initial.textContent = avatarInitial;
      this.replaceChildren(initial);
      if (!avatarUrl) return;
      const image = new Image();
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      image.hidden = true;
      image.onload = () => {
        initial.hidden = true;
        image.hidden = false;
      };
      image.src = avatarUrl;
      this.append(image);
    }
  }
  customElements.define('account-avatar', AccountAvatar);
  let expiresTimer,
    workspaceOpen = false,
    version = 0;

  function notice(text = '') {
    const target = el(workspaceOpen ? 'accountNotice' : 'loginNotice');
    target.textContent = text;
    target.hidden = !text;
  }
  function showAvatar(account) {
    const initial = Array.from(account?.name || '你')[0].toUpperCase();
    const src =
      account?.provider === 'github' && account.id
        ? `https://avatars.githubusercontent.com/u/${encodeURIComponent(account.id)}?s=64`
        : null;
    if (avatarUrl === src && avatarInitial === initial) return;
    avatarUrl = src;
    avatarInitial = initial;
    document.querySelectorAll('account-avatar').forEach((avatar) => avatar.render());
  }
  async function refresh(restore = false) {
    const request = ++version;
    let state = await api.accountStatus();
    if (request !== version) return;
    let restoreIssue = '';
    if (restore && state.account && !state.workspaceOpen) {
      try {
        await api.enterWorkspace();
      } catch (error) {
        restoreIssue = errorText(error);
      }
      state = await api.accountStatus();
      if (request !== version) return;
    }
    const { pending } = state;
    const account = state.workspaceOpen ? state.account : null;
    el('startupStatus').hidden = true;
    el('loginScreen').hidden = state.workspaceOpen;
    if (workspaceOpen !== state.workspaceOpen) {
      workspaceOpen = state.workspaceOpen;
      el('workspaceRail').hidden = !workspaceOpen;
      el('workspaceMain').hidden = !workspaceOpen;
      if (!workspaceOpen) {
        for (const dialog of document.querySelectorAll('dialog[open]'))
          dialog.close();
        // Discard workspace drafts, pending reads and timers on logout.
        window.location.reload();
        return;
      }
      window.dispatchEvent(new Event('workspaceOpened'));
    }
    el('accountName').textContent = account?.name || '登录账号';
    showAvatar(account);
    el('accountMenu').title = account
      ? '账号设置 · ' + account.name
      : '登录账号';
    el('accountSummary').textContent = account?.name || '';
    el('accountProvider').textContent = account
      ? names[account.provider] + ' 登录'
      : '';
    el('githubLogin').hidden = !!pending;
    el('githubLogin').disabled = !state.github;
    el('loginPending').hidden = !pending;
    if (!workspaceOpen && !pending) {
      if (restoreIssue) notice(restoreIssue);
      else if (state.unreadable) notice('无法读取上次登录，请重新登录。');
      else if (state.expired) notice('上次登录已过期，请重新登录。');
      else if (!state.github) notice('此安装包尚未配置 GitHub 登录。');
    }
    if (pending) {
      el('loginInstruction').textContent = pending.code
        ? '请在 GitHub 页面输入此设备码。'
        : '请在系统浏览器完成 ' + names[pending.provider] + ' 授权。';
    }
    el('deviceCode').textContent = pending?.code || '';
    el('deviceCode').hidden = !pending?.code;
    clearTimeout(expiresTimer);
    if (account && state.expiresAt)
      expiresTimer = setTimeout(
        () => execute(refresh),
        Math.min(2147483647, Math.max(0, state.expiresAt - Date.now())),
      );
  }
  async function execute(fn) {
    try {
      await fn();
    } catch (error) {
      if (!el('startupStatus').hidden) {
        el('startupStatus').hidden = true;
        el('loginScreen').hidden = false;
      }
      notice(errorText(error));
    }
  }
  async function verify() {
    await refresh();
    try {
      await api.verifyAccount();
    } catch {
      notice('暂时无法在线核验账号。当前仍可使用本地工作区。');
    }
    await refresh();
  }
  const themeSelect = el('themeSelect');
  themeSelect.onchange = () => execute(async () => {
    themeSelect.disabled = true;
    try {
      await api.setTheme(themeSelect.value);
    } catch (error) {
      themeSelect.value = await api.getTheme();
      throw error;
    } finally {
      themeSelect.disabled = false;
    }
  });
  el('accountMenu').onclick = () => {
    notice();
    el('accountDialog').showModal();
    execute(async () => {
      themeSelect.value = await api.getTheme();
      themeSelect.disabled = false;
    });
    execute(verify);
  };
  el('closeAccount').onclick = () => el('accountDialog').close();
  function openSetting(open) {
    const dialog = el('accountDialog');
    if (dialog.ariaBusy === 'true') return;
    return execute(async () => {
      dialog.ariaBusy = 'true';
      try {
        await open();
      } finally {
        dialog.ariaBusy = 'false';
      }
    });
  }
  el('accountEngine').onclick = () => openSetting(engineSettings.openDefault);
  el('accountMachines').onclick = () =>
    openSetting(() => deviceSettings.open(true));
  el('githubLogin').onclick = () =>
    execute(async () => {
      notice();
      await api.signIn('github');
      await refresh();
    });
  el('logout').onclick = () =>
    execute(async () => {
      notice();
      await api.signOut();
      await refresh();
    });
  el('cancelLogin').onclick = () => execute(() => api.cancelSignIn());
  api.onAccountChanged(() => execute(refresh));
  execute(() => refresh(true));
})();
