const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const source = path.join(__dirname, 'EngineGuard.cs');
const target = path.join(__dirname, 'engine-guard.exe');
if (
  process.platform === 'win32' &&
  (!fs.existsSync(target) ||
    fs.statSync(source).mtimeMs > fs.statSync(target).mtimeMs)
) {
  execFileSync(
    path.join(
      process.env.SystemRoot,
      'Microsoft.NET',
      'Framework64',
      'v4.0.30319',
      'csc.exe',
    ),
    ['/nologo', '/optimize+', '/platform:x64', '/out:' + target, source],
    { windowsHide: true },
  );
}
