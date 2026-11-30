(() => {
  const api = window.studio;
  const el = (id) => document.getElementById(id);
  const names = { github: 'GitHub', google: 'Google' };
  const avatarImage = el('avatarImage');
  let expiresTimer,
    workspaceOpen = false,
    version = 0;

  function notice(text = '') {
    el('accountNotice').textContent = text;
    el('accountNotice').hidden = !text;
  }
  function showAvatar(account) {
    el('avatar').textContent = Array.from(account?.name || 'T')[0].toUpperCase();
    const src =
      account?.provider === 'github' && account.id
        ? `https://avatars.githubusercontent.com/u/${encodeURIComponent(account.id)}?s=64`
        : null;
    if (avatarImage.getAttribute('src') === src) return;
    avatarImage.hidden = true;
    if (src) avatarImage.src = src;
    else avatarImage.removeAttribute('src');
  }
  avatarImage.onload = () => {
    avatarImage.hidden = !avatarImage.naturalWidth;
  };
  avatarImage.onerror = () => {
    avatarImage.hidden = true;
  };
  async function refresh() {
    const request = ++version;
    const state = await api.accountStatus();
    if (request !== version) return;
    const { account, pending } = state;
    if (workspaceOpen !== state.workspaceOpen) {
      workspaceOpen = state.workspaceOpen;
      el('workspaceRail').hidden = !workspaceOpen;
      el('workspaceMain').hidden = !workspaceOpen;
      el('loginScreen').hidden = workspaceOpen;
      if (!workspaceOpen) {
        for (const dialog of document.querySelectorAll('dialog[open]'))
          dialog.close();
        el('loginDock').append(el('accountPanel'));
        // Discard workspace drafts, pending reads and timers on logout.
        window.location.reload();
        return;
      }
      el('accountDialog').append(el('accountPanel'));
      window.dispatchEvent(new Event('workspaceOpened'));
    }
    el('accountName').textContent = account?.name || '登录账号';
    showAvatar(account);
    el('accountMenu').title = account
      ? account.name + ' · ' + names[account.provider]
      : '登录账号';
    el('accountSummary').textContent = account
      ? '当前账号为 ' + account.name + '（' + names[account.provider] + '）'
      : state.unreadable
        ? '无法读取已保存的授权，可退出后重新登录。'
        : state.expired
          ? '上次授权已过期，请重新登录。'
          : '';
    el('accountSummary').hidden = !el('accountSummary').textContent;
    el('continueAccount').hidden = !account || workspaceOpen;
    el('loginOptions').hidden = !!pending || !!account;
    el('githubLogin').disabled = !state.github;
    el('loginPending').hidden = !pending;
    el('logout').hidden = !account && !state.unreadable;
    if (pending) {
      el('loginInstruction').textContent = pending.code
        ? '请在 GitHub 页面输入此设备码。'
        : '请在系统浏览器完成 ' + names[pending.provider] + ' 授权。';
      el('deviceCode').textContent = pending.code || '';
      el('deviceCode').hidden = !pending.code;
    }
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
      notice(
        String(error.message || error).replace(
          /^Error invoking remote method '[^']+': Error: /,
          '',
        ),
      );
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
  execute(async () => {
    themeSelect.value = await api.getTheme();
    themeSelect.disabled = false;
  });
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
    execute(verify);
  };
  el('closeAccount').onclick = () => el('accountDialog').close();
  el('continueAccount').onclick = () =>
    execute(async () => {
      notice();
      el('continueAccount').disabled = true;
      try {
        await api.enterWorkspace();
      } finally {
        el('continueAccount').disabled = false;
        await refresh();
      }
    });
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
  execute(refresh);
})();
