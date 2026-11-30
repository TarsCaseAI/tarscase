const { app, BrowserWindow, Menu, ipcMain, dialog, nativeTheme } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { desktopLink } = require('./desktop-link.cjs');
const { loadTheme, saveTheme } = require('./appearance.cjs');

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
  let win;
  const link = desktopLink(
    process,
    (method, [options]) => {
      if (method === 'focus') {
        if (!win || win.isDestroyed()) return false;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        return true;
      }
      if (method === 'saveDialog' && win && !win.isDestroyed())
        return dialog.showSaveDialog(win, options);
      if (method === 'openDialog' && win && !win.isDestroyed())
        return dialog.showOpenDialog(win, options);
      throw Error('桌面窗口已关闭。');
    },
    (name) => {
      if (name === 'accountChanged' && win && !win.isDestroyed())
        win.webContents.send('studio:accountChanged');
    },
  );
  process.once('disconnect', () => app.quit());
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    const preference = path.join(app.getPath('userData'), 'appearance');
    nativeTheme.themeSource = loadTheme(preference);
    ipcMain.handle('studio:invoke', (event, method, args) => {
      if (
        !win ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== page
      )
        throw Error('未知窗口。');
      if (method === 'getTheme') return nativeTheme.themeSource;
      if (method === 'setTheme') {
        saveTheme(preference, args[0]);
        nativeTheme.themeSource = args[0];
        return nativeTheme.themeSource;
      }
      return link.call(method, ...args);
    });
    win = new BrowserWindow({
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
    nativeTheme.on('updated', () => {
      if (win.isDestroyed()) return;
      const { backgroundColor, titleBarOverlay } = windowColors();
      win.setBackgroundColor(backgroundColor);
      if (process.platform === 'win32') win.setTitleBarOverlay(titleBarOverlay);
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.once('closed', () => link.notify('closing'));
    win.once('ready-to-show', () => {
      win.show();
      link.notify('ready');
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== page) event.preventDefault();
    });
    win.webContents.on('render-process-gone', () => {
      if (!win.isDestroyed()) win.close();
    });
    win.webContents.on(
      'did-start-navigation',
      (event, _url, inPlace, isMainFrame) => {
        if (
          (event.isMainFrame ?? isMainFrame) &&
          !(event.isSameDocument ?? inPlace)
        )
          link.notify('releaseEditors');
      },
    );
    win.loadURL(page);
  });
}
module.exports = { startDesktop };
