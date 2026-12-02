const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { isUtf8 } = require('node:buffer');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const execute = promisify(execFile);

function git(folder, ...args) {
  try {
    return execFileSync('git', ['--no-pager', '-C', folder, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 24 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (error) {
    throw new Error(String(error.stderr || error.message).trim().slice(-3000));
  }
}

let gitWorkers = 0;
const waiting = [];
async function readGit(folder, ...args) {
  if (gitWorkers >= 4) {
    if (waiting.length >= 256) throw Error('Git 查询队列已满，请稍后重试。');
    await new Promise((resolve) => waiting.push(resolve));
  } else gitWorkers++;
  try {
    const { stdout } = await execute(
      'git',
      ['--no-pager', '--no-optional-locks', '-C', folder, ...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 90000,
        maxBuffer: 24 * 1024 * 1024,
      },
    );
    return stdout;
  } catch (error) {
    throw new Error(
      String(error.stderr || error.message)
        .trim()
        .slice(-3000),
    );
  } finally {
    if (waiting.length) waiting.shift()();
    else gitWorkers--;
  }
}

const statusArgs = [
  'status',
  '--porcelain=v2',
  '--branch',
  '-z',
  '--renames',
  '--untracked-files=all',
];
function parseStatus(raw) {
  const headers = {};
  const files = [];
  const index = createHash('sha256');
  const records = raw.split('\0');
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (!line) continue;
    if (line.startsWith('# branch.')) {
      const split = line.indexOf(' ', 2);
      headers[line.slice(9, split)] = line.slice(split + 1);
      continue;
    }
    if (line.startsWith('# ')) continue;
    if (line.startsWith('? ')) {
      files.push({
        path: line.slice(2),
        xy: '??',
        staged: false,
        working: true,
      });
      continue;
    }
    const parts = line.split(' ');
    const [kind, xy] = parts;
    const start = { 1: 8, 2: 9, u: 10 }[kind];
    if (!start) throw new Error('无法读取 Git 文件状态。');
    const path = parts.slice(start).join(' ');
    const original = kind === '2' ? records[++i] : undefined;
    const staged = kind !== 'u' && xy[0] !== '.';
    if (staged || kind === 'u')
      index.update(
        JSON.stringify([
          path,
          original,
          xy[0],
          parts[4],
          parts[7],
          kind === 'u' && line,
        ]),
      );
    files.push({
      path,
      original,
      xy,
      staged,
      working: kind === 'u' || xy[1] !== '.',
      conflict: kind === 'u',
    });
  }
  const version = {
    head: headers.oid,
    branch: headers.head,
    index: index.digest('hex'),
    working: digest(JSON.stringify(files)),
  };
  const divergence = /^\+(\d+) -(\d+)$/.exec(headers.ab || '');
  return {
    version,
    branch: headers.head === '(detached)' ? 'HEAD（分离）' : headers.head,
    upstream: headers.upstream || null,
    ahead: divergence ? Number(divergence[1]) : null,
    behind: divergence ? Number(divergence[2]) : null,
    files,
  };
}
function commitHash(value) {
  if (
    typeof value !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  )
    throw new Error('无效的提交编号。');
  return value;
}
async function history(folder, head, skip) {
  if (!Number.isSafeInteger(skip) || skip < 0)
    throw new Error('无效的历史记录位置。');
  const raw = await readGit(
    folder,
    'log',
    '--no-show-signature',
    '--no-notes',
    '-z',
    '--max-count=30',
    '--skip=' + skip,
    '--format=%H%x00%an%x00%at%x00%s',
    commitHash(head),
    '--',
  );
  const fields = raw.split('\0');
  const items = [];
  for (let i = 0; i + 3 < fields.length; i += 4)
    items.push({
      hash: fields[i],
      author: fields[i + 1],
      time: Number(fields[i + 2]) * 1000,
      subject: fields[i + 3],
    });
  return items;
}
async function detail(folder, hash) {
  commitHash(hash);
  const header = await readGit(
    folder,
    'show',
    '-s',
    '--no-show-signature',
    '--no-notes',
    '--format=%P%x00%B',
    hash,
    '--',
  );
  const separator = header.indexOf('\0');
  const parent = header.slice(0, separator).split(' ')[0];
  const paths = parent
    ? await readGit(
        folder,
        'diff',
        '--name-only',
        '--no-renames',
        '-z',
        parent,
        hash,
        '--',
      )
    : await readGit(
        folder,
        'diff-tree',
        '--root',
        '-r',
        '--no-commit-id',
        '--no-renames',
        '--name-only',
        '-z',
        hash,
        '--',
      );
  return {
    message: header.slice(separator + 1).trimEnd(),
    paths: paths.split('\0').filter(Boolean),
  };
}
async function patch(folder, hash, file = null) {
  if (file !== null && (typeof file !== 'string' || !file || file.includes('\0')))
    throw Error('无效的提交文件。');
  return boundedPatch(folder, [
    '--literal-pathspecs',
    'show',
    '--no-show-signature',
    '--no-notes',
    '--format=',
    '--diff-merges=first-parent',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--patch',
    commitHash(hash),
    '--',
    ...(file === null ? [] : [file]),
  ]);
}
function fileArgs(entry, area) {
  const flags = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--find-renames',
    '--submodule=short',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--no-relative',
    '--unified=3',
    '--inter-hunk-context=0',
  ];
  if (entry.xy === '??')
    return [...flags, '--no-index', '--', '/dev/null', entry.path];
  if (area === 'staged') flags.push('--cached');
  const paths = [entry.path];
  if (entry.original && entry.xy[area === 'staged' ? 0 : 1] === 'R')
    paths.push(entry.original);
  return [...flags, '--', ...paths];
}
const diffLimit = 256 * 1024;
function diffArgs(folder, args) {
  return [
    '--no-pager',
    '--literal-pathspecs',
    '-c',
    'core.quotePath=false',
    '-C',
    folder,
    ...args,
  ];
}
function hunkLines(text, entry, area) {
  if (entry.conflict || entry.xy[area === 'staged' ? 0 : 1] !== 'M') return [];
  // Only content-only diffs between regular file modes can be split safely.
  if (!/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/m.test(text)) return [];
  const lines = text.split('\n');
  if (lines.length > 4001) return [];
  const hunks = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(lines[i])) hunks.push(i);
  }
  return hunks;
}
function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}
async function filePatch(folder, entry, area) {
  const patch = await boundedPatch(
    folder,
    fileArgs(entry, area),
    entry.xy === '??',
  );
  const hunks =
    patch.truncated || !patch.utf8 ? [] : hunkLines(patch.text, entry, area);
  return {
    text: patch.text,
    truncated: patch.truncated,
    hunks,
    digest: hunks.length ? digest(patch.text) : null,
  };
}
function changeHunk(folder, entry, area, expected, ordinal) {
  if (
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0 ||
    typeof expected !== 'string'
  )
    throw Error('无效的改动块。');
  const options = {
    windowsHide: true,
    timeout: 90000,
    maxBuffer: diffLimit,
    stdio: ['pipe', 'pipe', 'pipe'],
  };
  const index = execFileSync(
    'git',
    diffArgs(folder, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'index',
    ]),
    options,
  )
    .toString()
    .trimEnd();
  // Claim Git's native index lock, then let Git update that private copy.
  const lock = index + '.lock';
  try {
    fs.copyFileSync(index, lock, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error('Git 暂存区正在使用，请稍后重试。');
    throw error;
  }
  let installed = false;
  try {
    options.env = { ...process.env, GIT_INDEX_FILE: lock };
    const raw = execFileSync(
      'git',
      diffArgs(folder, fileArgs(entry, area)),
      options,
    );
    if (!isUtf8(raw) || digest(raw) !== expected)
      throw Error('预览后的差异已变化，请刷新后重试。');
    const text = raw.toString('utf8');
    const hunks = hunkLines(text, entry, area);
    if (ordinal >= hunks.length)
      throw Error('这个改动块已变化，请刷新后重试。');
    const lines = text.split(/(?<=\n)/);
    const input =
      lines.slice(0, hunks[0]).join('') +
      lines.slice(hunks[ordinal], hunks[ordinal + 1]).join('');
    const args = ['apply', '--cached', '--whitespace=nowarn', '-p1'];
    if (area === 'staged') args.push('--reverse');
    execFileSync('git', diffArgs(folder, [...args, '-']), {
      ...options,
      input,
    });
    fs.renameSync(lock, index);
    installed = true;
  } catch (error) {
    if (error.code === 'ENOBUFS')
      throw Error('预览后的差异已变化，请刷新后重试。');
    throw Error(
      String(error.stderr || error.message)
        .trim()
        .slice(-3000),
    );
  } finally {
    if (!installed) fs.unlinkSync(lock);
  }
}
async function boundedPatch(folder, args, noIndex = false) {
  function result(buffer, truncated) {
    return { text: buffer.toString('utf8'), utf8: isUtf8(buffer), truncated };
  }
  try {
    const { stdout } = await execute('git', diffArgs(folder, args), {
      encoding: 'buffer',
      windowsHide: true,
      timeout: 90000,
      maxBuffer: diffLimit,
    });
    return result(stdout, false);
  } catch (error) {
    if (noIndex && error.code === 1) return result(error.stdout, false);
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.stdout)
      return result(error.stdout, true);
    throw new Error(
      String(error.stderr || error.message)
        .trim()
        .slice(-3000),
    );
  }
}
module.exports = {
  git,
  boundedPatch,
  readGit,
  parseStatus,
  statusArgs,
  history,
  detail,
  patch,
  filePatch,
  changeHunk,
};
