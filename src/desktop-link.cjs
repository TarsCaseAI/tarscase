const { serialize, deserialize } = require('node:v8');

// The channel is inherited by the desktop child. It has no public address.
// Electron's child IPC uses JSON; V8 payloads preserve attachments and byte arrays.
function desktopLink(channel, invoke, notice = () => {}) {
  const pending = new Map();
  let sequence = 0;
  function send(message, onError = () => {}) {
    try {
      if (!channel.connected) throw Error('桌面连接已断开。');
      channel.send(message, (error) => {
        if (error) onError(error);
      });
    } catch (error) {
      onError(error);
    }
  }
  channel.on('message', async (message) => {
    if (message?.notice) {
      notice(message.notice);
      return;
    }
    if (!Number.isSafeInteger(message?.id)) return;
    if (typeof message.method === 'string') {
      try {
        const args = deserialize(Buffer.from(message.data, 'base64'));
        const result = await invoke(message.method, args);
        send({ id: message.id, data: serialize(result).toString('base64') });
      } catch (error) {
        send({ id: message.id, error: error.message || String(error) });
      }
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    try {
      if (message.error) throw Error(message.error);
      request.resolve(deserialize(Buffer.from(message.data, 'base64')));
    } catch (error) {
      request.reject(error);
    }
  });
  channel.once('disconnect', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(Error('桌面连接已断开。'));
    }
    pending.clear();
  });
  const reads = new Set([
    'focus',
    'output',
    'navigation',
    'timeline',
    'history',
    'engineProfiles',
    'modelPreview',
    'accountStatus',
    'remoteReceipt',
    'remoteTurns',
    'remoteActivity',
    'deviceSettings',
    'gitPanel',
    'previewDiscard',
    'editors',
    'branches',
  ]);
  function call(method, args, retry) {
    const id = ++sequence;
    const data = serialize(args).toString('base64');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (!pending.delete(id)) return;
          if (reads.has(method) && retry && channel.connected)
            return resolve(call(method, args, false));
          reject(
            Error(
              reads.has(method)
                ? '后台查询超时。'
                : '后台尚未确认结果，请核对原操作。',
            ),
          );
        },
        reads.has(method) ? 15000 : 120000,
      );
      pending.set(id, { resolve, reject, timer });
      send({ id, method, data }, (error) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      });
    });
  }
  return {
    call: (method, ...args) => call(method, args, true),
    notify: (name) => send({ notice: name }),
  };
}
module.exports = { desktopLink };
