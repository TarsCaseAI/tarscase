const { app, BrowserWindow, Menu, ipcMain, dialog, nativeTheme, clipboard, net, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { desktopLink } = require('./desktop-link.cjs');
const { loadTheme, saveTheme } = require('./appearance.cjs');
const { randomUUID } = require('node:crypto');
const { parseSessionLink, launchLink } = require('./session-link.cjs');
const { createUpdateChecker } = require('./app-updates.cjs');
const { createForecastReader } = require('./reset-forecast.cjs');

function windowColors() {
  const dark = nativeTheme.shouldUseDarkColors;
  return {
    backgroundColor: dark ? '#191b1d' : '#f8f7f4',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: dark ? '#d1cec8' : '#464440',
      height: 32,
    },
  };
}

function startDesktop() {
  const page = pathToFileURL(path.join(__dirname, 'index.html')).href;
  const windows = new Map();
  const editors = new Map();
  const epoch = randomUUID();
  const hasTray = process.platform === 'win32' && process.argv.includes('--tarscase-tray');
  let createWindow, primaryWindow;
  let quitting = false;
  const initialized = app.whenReady().then(initialize);
  const link = desktopLink(
    process,
    async (method, [options, devTools]) => {
      await initialized;
      const win = BrowserWindow.getFocusedWindow() || windows.keys().next().value;
      if (method === 'focus') {
        if (options) {
          parseSessionLink(options);
          createWindow(options);
          return true;
        }
        const main = hasTray ? (primaryWindow || createWindow(undefined, true)) : win;
        if (!main || main.isDestroyed()) return false;
        if (main.isMinimized()) main.restore();
        main.show();
        main.focus();
        if (devTools) {
          if (main.webContents.isDevToolsOpened()) main.webContents.devToolsWebContents?.focus();
          else main.webContents.openDevTools({ mode: 'detach', activate: true });
        }
        return true;
      }
      if (method === 'saveDialog' && win && !win.isDestroyed())
        return dialog.showSaveDialog(win, options);
      if (method === 'openDialog' && win && !win.isDestroyed())
        return dialog.showOpenDialog(win, options);
      throw Error('桌面窗口已关闭。');
    },
    (name) => {
      if (name === 'accountChanged')
        for (const win of windows.keys()) win.webContents.send('studio:accountChanged');
    },
  );
  process.once('disconnect', () => app.quit());
  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => app.quit());
  function initialize() {
    Menu.setApplicationMenu(null);
    const preference = path.join(app.getPath('userData'), 'appearance');
    nativeTheme.themeSource = loadTheme(preference);
    const readForecast = createForecastReader(net.fetch.bind(net));
    const updates = createUpdateChecker(app.getVersion(), net.fetch.bind(net), (state, announce) => {
      const target = BrowserWindow.getFocusedWindow() || windows.keys().next().value;
      for (const win of windows.keys())
        if (!win.webContents.isDestroyed())
          win.webContents.send('studio:appUpdate', state, announce && win === target);
    });
    ipcMain.handle('studio:invoke', async (event, method, args) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (
        !windows.has(win) ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== page
      )
        throw Error('未知窗口。');
      if (method === 'getTheme') return nativeTheme.themeSource;
      if (method === 'codexForecast') return readForecast(args[0] === true);
      if (method === 'appUpdateStatus') return updates.state();
      if (method === 'checkAppUpdate') return updates.check(true);
      if (method === 'openAppRelease') return shell.openExternal(updates.releasePage());
      if (method === 'copyConversationLink') {
        clipboard.writeText(await link.call('conversationLink', ...args));
        return;
      }
      if (method === 'windowConversation') return windows.get(win);
      if (method === 'openConversationWindow') {
        parseSessionLink(args[0]);
        createWindow(args[0]);
        return;
      }
      if (method === 'setTheme') {
        saveTheme(preference, args[0]);
        nativeTheme.themeSource = args[0];
        return nativeTheme.themeSource;
      }
      const editing = ['beginQueueEdit', 'endQueueEdit', 'withdrawInput'].includes(method);
      if (editing) {
        const owner = editors.get(args[1]);
        if (owner && owner !== win) throw Error('另一窗口正在编辑这条消息。');
        if (method === 'beginQueueEdit') editors.set(args[1], win);
      }
      try {
        const result = await link.call(method, ...args);
        if (editing && method !== 'beginQueueEdit') editors.delete(args[1]);
        if (['submitComposer','run','answerQuestion','renameMachine','saveDevice','updateProject','removeProject','archiveProject','renameTask','setArchived','setTaskFlag'].includes(method))
          for (const peer of windows.keys())
            if (peer !== win) peer.webContents.send('studio:sidebarChanged');
        return result;
      } catch (error) {
        if (method === 'beginQueueEdit') editors.delete(args[1]);
        throw error;
      }
    });
    createWindow = (target, primary = false) => {
      const win = new BrowserWindow({
        show: false,
        width: 1170,
        height: 775,
        minWidth: 800,
        minHeight: 580,
        titleBarStyle: 'hidden',
        ...windowColors(),
        title: 'tarscase',
        icon: path.join(__dirname, 'icon.png'),
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      windows.set(win, { target, epoch, slot: primary ? null : randomUUID() });
      if (primary) {
        primaryWindow = win;
        if (hasTray) win.on('close', event => {
          if (quitting) return;
          event.preventDefault();
          win.hide();
        });
      }
      const updateTheme = () => {
        const { backgroundColor, titleBarOverlay } = windowColors();
        win.setBackgroundColor(backgroundColor);
        if (process.platform === 'win32') win.setTitleBarOverlay(titleBarOverlay);
      };
      nativeTheme.on('updated', updateTheme);
      const release = () => {
        const ids = [];
        for (const [id, owner] of editors)
          if (owner === win) { ids.push(id); editors.delete(id); }
        if (ids.length) link.call('releaseQueueEditors', ids).catch(() => {});
      };
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.once('closed', () => {
        if (primary) primaryWindow = null;
        release();
        nativeTheme.removeListener('updated', updateTheme);
        windows.delete(win);
        if (!windows.size) link.notify('closing');
      });
      win.once('ready-to-show', () => {
        win.show();
        link.notify('ready');
      });
      if (primary && app.isPackaged)
        win.webContents.once('did-finish-load', () => {
          void updates.check();
          const timer = setInterval(() => updates.check(), 30 * 60 * 1000);
          win.once('closed', () => clearInterval(timer));
        });
      win.webContents.on('will-navigate', (event, url) => {
        if (url !== page) event.preventDefault();
      });
      win.webContents.on('render-process-gone', () => {
        if (!win.isDestroyed()) win.destroy();
      });
      win.webContents.on(
        'did-start-navigation',
        (event, _url, inPlace, isMainFrame) => {
          if (
            (event.isMainFrame ?? isMainFrame) &&
            !(event.isSameDocument ?? inPlace)
          )
            release();
        },
      );
      win.loadURL(page);
      return win;
    };
    createWindow(launchLink(process.argv), true);
  }
}
module.exports = { startDesktop };
