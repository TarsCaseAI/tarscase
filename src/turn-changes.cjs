const fs = require('node:fs/promises');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { createTwoFilesPatch } = require('diff');
const { readGit, boundedPatch } = require('./git-panel.cjs');

const maxFiles = 128;
const maxFileBytes = 256 * 1024;
const maxTurnBytes = 8 * 1024 * 1024;
const skipped = Symbol('unavailable');
const diffFlags = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--ignore-submodules=all',
];
const partial = '部分文件超出预览范围或无法核对，已保留可核对的差异。';

async function pathsAt(folder, head) {
  const [tracked, untracked] = await Promise.all([
    readGit(folder, 'diff', ...diffFlags, '--name-only', '-z', head, '--'),
    readGit(folder, 'ls-files', '--others', '--exclude-standard', '-z'),
  ]);
  return {
    tracked: new Set(tracked.split('\0').filter(Boolean)),
    untracked: new Set(untracked.split('\0').filter(Boolean)),
  };
}

// A missing file and a file for which we have no reliable text are distinct.
async function workingText(root, name) {
  const target = path.resolve(root, name);
  try {
    if ((await fs.realpath(target)) !== target) return skipped;
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size > maxFileBytes) return skipped;
    const handle = await fs.open(target, 'r');
    try {
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, bytesRead);
      return bytesRead === stat.size && isUtf8(bytes) && !bytes.includes(0)
        ? bytes.toString('utf8')
        : skipped;
    } finally {
      await handle.close();
    }
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? null : skipped;
  }
}

async function startChanges(folder) {
  const root = await fs.realpath(folder);
  const head = (await readGit(root, 'rev-parse', '--verify', 'HEAD')).trim();
  const { tracked, untracked } = await pathsAt(root, head);
  const before = new Map();
  let bytes = 0;
  for (const name of new Set([...tracked, ...untracked])) {
    const old =
      before.size < maxFiles && bytes < maxTurnBytes
        ? await workingText(root, name)
        : skipped;
    before.set(name, old);
    if (typeof old === 'string') bytes += Buffer.byteLength(old);
  }
  return { root, head, before };
}

async function fileChange(start, end, name) {
  // This path was clean at turn start. Git can compare against that exact
  // commit even if the agent staged or committed the subsequent change.
  if (!start.before.has(name) && end.tracked.has(name)) {
    if (end.untracked.has(name)) return skipped; // Removed from the index but still on disk.
    const patch = await boundedPatch(start.root, [
      'diff',
      ...diffFlags,
      '--no-color',
      start.head,
      '--',
      name,
    ]);
    return patch.utf8 && !patch.truncated ? patch.text : skipped;
  }
  const old = start.before.has(name) ? start.before.get(name) : null;
  if (old === skipped) return skipped;
  const current = await workingText(start.root, name);
  if (current === skipped) return skipped;
  if (old === current) return '';
  const patch = createTwoFilesPatch(
    old === null ? '/dev/null' : 'a/' + name,
    current === null ? '/dev/null' : 'b/' + name,
    old || '',
    current || '',
    undefined,
    undefined,
    { context: 3, timeout: 35 },
  );
  return patch && Buffer.byteLength(patch) <= maxFileBytes ? patch : skipped;
}

async function finishChanges(start) {
  if ((await fs.realpath(start.root)) !== start.root)
    throw Error('工作树位置已变化。');
  const end = await pathsAt(start.root, start.head);
  const names = [
    ...new Set([...end.tracked, ...end.untracked, ...start.before.keys()]),
  ];
  const files = [];
  let incomplete = names.length > maxFiles;
  let bytes = 0;
  for (let i = 0; i < Math.min(names.length, maxFiles); i += 4) {
    const batch = names.slice(i, i + 4);
    const patches = await Promise.all(
      batch.map((name) => fileChange(start, end, name).catch(() => skipped)),
    );
    for (const [index, patch] of patches.entries()) {
      if (patch === skipped || bytes >= maxTurnBytes) incomplete = true;
      else if (patch) {
        bytes += Buffer.byteLength(patch);
        files.push({ path: batch[index], patch });
      }
    }
  }
  return { files, note: incomplete ? partial : null };
}
function lineCounts(patch) {
  const hunk = patch.indexOf('\n@@ ');
  if (hunk < 0) return { added: 0, removed: 0 };
  const body = patch.slice(hunk);
  return {
    added: body.match(/^\+/gm)?.length || 0,
    removed: body.match(/^-/gm)?.length || 0,
  };
}
module.exports = { startChanges, finishChanges, lineCounts };
