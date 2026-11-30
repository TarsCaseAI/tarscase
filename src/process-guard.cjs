const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const file = __dirname.includes('app.asar')
  ? path.join(__dirname, '../../engine-guard.exe')
  : path.join(__dirname, '../build/engine-guard.exe');
let stamp;
function guarded(command, args, token) {
  if (!token || process.platform !== 'win32') return { file: command, args };
  stamp ||= execFileSync(file, ['stamp', String(process.pid)], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
  return {
    file,
    args: ['run', token, String(process.pid), stamp, command, ...args],
  };
}
function ownership(run) {
  if (run.guard && process.platform === 'win32') {
    const result = spawnSync(file, ['probe', run.guard], {
      windowsHide: true,
      timeout: 5000,
    });
    return result.status === 0
      ? 'gone'
      : result.status === 1
        ? 'active'
        : 'unknown';
  }
  if (!run.pid) return 'gone';
  try {
    process.kill(run.pid, 0);
  } catch (e) {
    return e.code === 'ESRCH' ? 'gone' : 'unknown';
  }
  return 'unknown';
}
module.exports = { guarded, ownership };
