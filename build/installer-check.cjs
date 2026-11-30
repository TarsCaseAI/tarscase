const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-installer-check-'));
const run = (file, args, env = process.env) =>
  execFileSync(file, args, {
    cwd: root,
    env,
    windowsHide: true,
    stdio: 'inherit',
    timeout: 240000,
  });
async function extract(installer, dest) {
  const bytes = fs.readFileSync(installer);
  // electron-builder embeds its unmodified 7z payload in NSIS. 7-Zip
  // validates the compressed archive while extracting the actual release files.
  const start = bytes.indexOf(Buffer.from('377abcaf271c0004', 'hex'));
  if (start < 0) throw Error('Missing installer payload');
  const end =
    start +
    32 +
    Number(bytes.readBigUInt64LE(start + 12)) +
    Number(bytes.readBigUInt64LE(start + 20));
  if (!Number.isSafeInteger(end) || end > bytes.length)
    throw Error('Incomplete installer payload');
  fs.mkdirSync(dest);
  const archive = path.join(dest, 'runtime.7z');
  fs.writeFileSync(archive, bytes.subarray(start, end));
  const tool = await require('app-builder-lib/out/toolsets/7zip').getPath7za();
  run(tool, ['x', '-y', '-bd', '-o' + dest, archive]);
  fs.unlinkSync(archive);
  return path.join(dest, 'resources', 'app.asar');
}
(async () => {
  try {
    const installer =
      'tarscase-' + require('../package.json').version + '-x64-setup.exe';
    const asar = await extract(
      path.join(root, 'dist', installer),
      path.join(dir, 'runtime'),
    );
    const env = { ...process.env, TARSCASE_TEST_APP_ASAR: asar };
    run(process.execPath, ['build/packaged-check.cjs'], env);
    run(process.execPath, ['build/bench.cjs'], env);
    run(process.execPath, ['--test', 'test/background.test.cjs'], env);
    let prior = asar;
    if (process.env.TARSCASE_PREVIOUS_INSTALLER) {
      prior = await extract(
        process.env.TARSCASE_PREVIOUS_INSTALLER,
        path.join(dir, 'previous'),
      );
      run(process.execPath, ['build/packaged-check.cjs'], {
        ...env,
        TARSCASE_PEER_ASAR: prior,
      });
    }
    const saved = await require('./upgrade-check.cjs').check(
      dir,
      path.dirname(path.dirname(prior)),
    );
    run(
      process.execPath,
      [
        '--test',
        '--test-name-pattern=work finishes',
        'test/background.test.cjs',
      ],
      { ...env, TARSCASE_TEST_PREVIOUS_ASAR: saved },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
