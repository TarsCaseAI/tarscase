const { contextBridge, ipcRenderer } = require('electron');
const channels = [
  'projects',
  'openProject',
  'chooseCodex',
  'codexPath',
  'tasks',
  'create',
  'run',
  'stop',
  'output',
  'review',
  'savedReview',
  'merge',
  'discard',
  'folder',
];
const api = {};
for (const channel of channels)
  api[channel] = (...args) => ipcRenderer.invoke('studio:' + channel, ...args);
contextBridge.exposeInMainWorld('studio', api);
