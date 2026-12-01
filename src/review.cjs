const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Prepare the exact proposed tree in an isolated index. The live index is only
// replaced after confirmation, under the same lock used by Git writers.
function identity(file) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile()) throw Error('暂存区文件类型已变化。');
  return [
    String(st.dev),
    String(st.ino),
    String(st.birthtimeNs),
    require('node:crypto')
      .createHash('sha256')
      .update(fs.readFileSync(file))
      .digest('hex'),
  ].join('/');
}
function snapshot(task, mode, expected, prepared) {
  if (!['all', 'staged'].includes(mode)) throw Error('请选择审阅范围。');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-review-'));
  const index = path.join(directory, 'index');
  function git(args, useIndex = true) {
    try {
      return execFileSync('git', ['--no-pager', '-C', task.folder, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        env: useIndex ? { ...process.env, GIT_INDEX_FILE: index } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 90000,
        maxBuffer: 24 * 1024 * 1024,
      });
    } catch (e) {
      throw Error(
        String(e.stderr || e.message)
          .trim()
          .slice(-3000),
      );
    }
  }
  let lockPath,
    lock,
    ownsLock = false;
  try {
    const actual = git(
      ['rev-parse', '--path-format=absolute', '--git-path', 'index'],
      false,
    ).trimEnd();
    if (expected) {
      lockPath = actual + '.lock';
      try {
        lock = fs.openSync(lockPath, 'wx');
        ownsLock = true;
      } catch (e) {
        if (e.code === 'EEXIST')
          throw Error('Git 暂存区正在使用，请稍后重试。');
        throw e;
      }
    }
    fs.copyFileSync(actual, index);
    git(['merge-base', '--is-ancestor', task.base, 'HEAD']);
    const head = git(['rev-parse', 'HEAD']).trim();
    if (git(['ls-files', '--unmerged', '-z']))
      throw Error('请先解决 Git 冲突。');
    const staged = git(['write-tree']).trim();
    if (mode === 'all') git(['add', '-A', '--', '.']);
    const tree = git(['write-tree']).trim();
    const files = git([
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      task.base,
      tree,
      '--',
    ])
      .split('\0')
      .filter(Boolean);
    const changed = git([
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      head,
      tree,
      '--',
    ])
      .split('\0')
      .filter(Boolean);
    const plan = { mode, base: task.base, head, tree, staged, files, changed };
    if (!expected) return plan;
    if (
      expected.base !== task.base ||
      expected.head !== head ||
      expected.tree !== tree ||
      expected.staged !== staged ||
      git(['branch', '--show-current']).trimEnd() !== 'tarscase/' + task.id
    )
      throw Error('预览后的内容或暂存区已变化，请刷新清单。');
    if (changed.length) {
      fs.writeFileSync(lock, fs.readFileSync(index));
      fs.fsyncSync(lock);
      prepared?.({ original: identity(actual), lock: identity(lockPath) });
      git(['commit', '-m', 'Review: ' + task.title]);
      // A hook may edit the temporary index. Preserve its final bytes on normal exit.
      const finalIndex = fs.readFileSync(index);
      fs.ftruncateSync(lock, 0);
      fs.writeSync(lock, finalIndex, 0, finalIndex.length, 0);
      fs.fsyncSync(lock);
      fs.closeSync(lock);
      lock = undefined;
      fs.renameSync(lockPath, actual);
      ownsLock = false;
    } else prepared?.();
    const tip = git(['rev-parse', 'HEAD']).trim();
    if (git(['rev-parse', tip + '^{tree}']).trim() !== tree)
      throw Error('Git 钩子更改了提交内容，请重新预览审阅清单。');
    return tip;
  } finally {
    if (lock !== undefined) fs.closeSync(lock);
    if (ownsLock) fs.unlinkSync(lockPath);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
module.exports = { snapshot, identity };
