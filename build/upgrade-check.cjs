const path = require('node:path'),
  fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
async function check(dir, runtime) {
  const compiler =
    await require('app-builder-lib/out/toolsets/windows').getMakeNsisPath();
  const file = path.join(dir, 'guard-test.nsi'),
    testExe = path.join(dir, 'guard-test.exe'),
    backup = path.join(dir, 'rollback');
  // Compile the release macros with isolated runtime and backup paths.
  const nsisPath = (s) => s.replaceAll('$', '$$');
  fs.writeFileSync(
    file,
    '\ufeff' +
      [
        'Unicode true',
        'RequestExecutionLevel user',
        'SilentInstall silent',
        '!include LogicLib.nsh',
        '!include "' + nsisPath(path.join(__dirname, 'installer.nsh')) + '"',
        'OutFile "' + nsisPath(testExe) + '"',
        'Section',
        '!insertmacro checkTarscaseDirectory "' + nsisPath(runtime) + '"',
        '!insertmacro saveTarscaseRuntime "' +
          nsisPath(runtime) +
          '" "' +
          nsisPath(backup) +
          '"',
        'SectionEnd',
      ].join('\n'),
  );
  function run(exe, args, opts = {}) {
    const r = spawnSync(exe, args, {
      windowsHide: true,
      timeout: 60000,
      encoding: 'utf8',
      ...opts,
    });
    if (r.error) throw r.error;
    return r;
  }
  const compile = run(compiler.path, ['/V2', file], {
    env: { ...process.env, ...compiler.env },
  });
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  const exe = path.join(runtime, 'tarscase.exe'),
    marker = path.join(dir, 'active');
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    TARSCASE_PROFILE: path.join(dir, 'isolated-upgrade'),
  };
  const proc = spawn(
    exe,
    [
      '-e',
      "require('fs').writeFileSync(process.argv[1],'1');setInterval(()=>{},1000)",
      marker,
    ],
    { env, windowsHide: true, stdio: 'ignore' },
  );
  const closed = new Promise((resolve, reject) => {
    proc.once('exit', resolve);
    proc.once('error', reject);
  });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await delay(50);
    assert.ok(fs.existsSync(marker));
    assert.equal(run(testExe, ['/S']).status, 1618);
    assert.equal(fs.existsSync(backup), false);
  } finally {
    proc.kill();
    await closed;
  }
  // The silent installer waits for robocopy to finish the entire previous runtime.
  // Killing its parent mid-copy leaves a writer in the rollback directory.
  assert.equal(run(testExe, ['/S'], { timeout: 0 }).status, 0);
  const saved = fs
    .readdirSync(backup, { withFileTypes: true })
    .find((entry) => entry.isDirectory());
  const previous = path.join(backup, saved.name);
  assert.equal(
    fs.statSync(path.join(runtime, 'resources', 'app.asar')).size,
    fs.statSync(path.join(previous, 'resources', 'app.asar')).size,
  );
  assert.equal(
    run(path.join(previous, 'tarscase.exe'), ['-e', 'process.exit(0)'], { env })
      .status,
    0,
  );
  console.log(
    'Upgrade guard returned 1618 for a live runtime. The saved rollback executable started.',
  );
  return path.join(previous, 'resources', 'app.asar');
}
module.exports = { check };
