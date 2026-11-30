const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  Menu,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { Workspace } = require('./workspace.cjs');
const { Runner } = require('./runner.cjs');

const page = pathToFileURL(path.join(__dirname, 'index.html')).href;
const profile =
  process.env.TARSCASE_PROFILE ||
  path.join(app.getPath('appData'), 'tarscase-studio');
app.setPath('userData', profile);
app.setAppUserModelId('dev.simpledavid.tarscase.studio');
let win, store, runner;
function openWindow() {
  if (win && !win.isDestroyed()) {
    win.restore();
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 1170,
    height: 775,
    minWidth: 800,
    minHeight: 580,
    backgroundColor: '#f7f7f3',
    title: 'tarscase',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (runner.children.size) {
      e.preventDefault();
      dialog.showMessageBoxSync(win, {
        message: 'Codex 正在运行，结束后即可退出。',
      });
    }
  });
  win.loadURL(page);
}
function bind(name, fn) {
  ipcMain.handle('studio:' + name, (event, ...args) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== page
    )
      throw new Error('未知窗口。');
    return fn(...args);
  });
}
function codex() {
  const saved = store.getSetting('codex');
  if (saved) {
    if (!fs.existsSync(saved))
      throw new Error('已选择的 Codex 程序不存在，请重新选择。');
    return { file: saved };
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(
      dir,
      process.platform === 'win32' ? 'codex.exe' : 'codex',
    );
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return { file };
  }
  throw new Error('请先选择已安装并登录的 Codex CLI 可执行文件。');
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (app.isReady() && store) openWindow();
  });
  app.whenReady().then(() => {
    store = new Workspace(profile);
    runner = new Runner(store, codex);
    Menu.setApplicationMenu(null);
    bind('projects', () => store.projects());
    bind('openProject', async () => {
      const r = await dialog.showOpenDialog(win, {
        title: '打开 Git 项目',
        properties: ['openDirectory'],
      });
      return r.canceled ? null : store.openProject(r.filePaths[0]);
    });
    bind('chooseCodex', async () => {
      const r = await dialog.showOpenDialog(win, {
        title: '选择 Codex CLI',
        properties: ['openFile'],
        filters: [{ name: 'Codex CLI', extensions: ['exe'] }],
      });
      if (!r.canceled) store.setSetting('codex', r.filePaths[0]);
      return store.getSetting('codex') || '';
    });
    bind('codexPath', () => {
      try {
        return codex().file;
      } catch {
        return '';
      }
    });
    bind('tasks', (project) => store.tasks(project));
    bind('create', (project, title) => store.createTask(project, title));
    bind('run', (task, prompt) => runner.start(task, prompt));
    bind('stop', (task) => runner.stop(task));
    bind('savedReview', (task) => store.savedReview(task));
    bind('output', (task) => runner.output(task));
    bind('review', (task) => {
      runner.ensureIdle(task);
      return store.review(task);
    });
    bind('merge', (task) => {
      runner.ensureIdle(task);
      store.merge(task);
    });
    bind('discard', (task) => {
      runner.ensureIdle(task);
      store.discard(task);
    });
    bind('folder', async (id) => {
      const task = store.task(id);
      store.checkTree(task);
      const error = await shell.openPath(task.folder);
      if (error) throw new Error(error);
    });
    openWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    if (store && !runner?.children.size) store.close();
  });
}
