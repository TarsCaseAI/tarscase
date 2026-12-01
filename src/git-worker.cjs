const {
  Worker,
  isMainThread,
  workerData,
  parentPort,
} = require('node:worker_threads');
const { Workspace } = require('./workspace.cjs');
const methods = new Set([
  'previewReview',
  'review',
  'savedReview',
  'merge',
  'integrationStatus',
  'integrate',
  'previewFork',
  'forkConversation',
  'preparePairedReview',
  'checkPairedReview',
]);
if (!isMainThread && workerData?.gitOperation) {
  const { data, method, args } = workerData;
  let store;
  try {
    if (!methods.has(method)) throw Error('未知的 Git 操作。');
    store = new Workspace(data, { recover: false });
    parentPort.postMessage({ value: store[method](...args) });
  } catch (e) {
    parentPort.postMessage({ error: e.message });
  } finally {
    store?.close();
  }
}
let active = 0;
const waiting = [];
async function execute(store, task, method, args, check) {
  if (!methods.has(method)) throw Error('未知的 Git 操作。');
  if (active >= 2) {
    if (waiting.length >= 256) throw Error('Git 操作队列已满。');
    await new Promise((resolve) => waiting.push(resolve));
  } else active++;
  let locked = false;
  try {
    check();
    if (store.busyGit.has(task)) throw Error('该任务有 Git 操作正在进行。');
    store.busyGit.add(task);
    locked = true;
    return await new Promise((resolve, reject) => {
      const worker = new Worker(__filename, {
        workerData: { gitOperation: true, data: store.data, method, args },
      });
      worker.once('message', (m) =>
        m.error ? reject(Error(m.error)) : resolve(m.value),
      );
      worker.once('error', reject);
      worker.once('exit', () =>
        reject(Error('Git 操作已中断，请核对任务状态。')),
      );
    });
  } finally {
    if (locked) store.busyGit.delete(task);
    if (waiting.length) waiting.shift()();
    else active--;
  }
}
module.exports = { execute };
