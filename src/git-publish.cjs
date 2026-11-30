const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readGit } = require('./git-panel.cjs');

function githubSlug(url) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Z0-9_.-]+\/[A-Z0-9_.-]+?)\/?$/i.exec(
      url,
    );
  return match ? match[1].replace(/\.git$/i, '') : null;
}
async function destination(folder, name) {
  const urls = (
    await readGit(folder, 'remote', 'get-url', '--push', '--all', '--', name)
  )
    .trim()
    .split(/\r?\n/);
  if (urls.length !== 1) return { name, repo: null, key: null, multiple: true };
  return {
    name,
    repo: githubSlug(urls[0]),
    key: createKey(urls[0]),
  };
}
async function options(folder) {
  const names = (await readGit(folder, 'remote'))
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  return Promise.all(
    names.map(async (name) => {
      const dest = await destination(folder, name);
      const ref = await readGit(
        folder,
        'symbolic-ref',
        '-q',
        'refs/remotes/' + name + '/HEAD',
      ).catch(() => '');
      return {
        ...dest,
        base: ref.trim().slice(('refs/remotes/' + name + '/').length),
      };
    }),
  );
}
async function validate(folder, version, remote) {
  if (version.branch === '(detached)') throw Error('请先切换到本地分支。');
  if (
    !remote ||
    typeof remote.name !== 'string' ||
    remote.name.startsWith('-') ||
    !remote.key
  )
    throw Error('请选择远端。');
  const current = await destination(folder, remote.name);
  if (current.key !== remote.key) throw Error('远端地址已变化，请重新选择。');
  return current;
}
async function confirmed(folder, version, remote, base = null) {
  const dest = await validate(folder, version, remote);
  if (base !== null) {
    if (!dest.repo) throw Error('不是 GitHub 远端。');
    const rows = JSON.parse(
      await github(folder, [
        'pr',
        'list',
        '--repo',
        'github.com/' + dest.repo,
        '--state',
        'all',
        '--head',
        version.branch,
        '--base',
        base,
        '--json',
        'url,headRefOid,isCrossRepository',
      ]),
    );
    return (
      rows.find((r) => !r.isCrossRepository && r.headRefOid === version.head)
        ?.url || null
    );
  }
  // A configured push URL may differ from the fetch URL.
  const url = (
    await readGit(folder, 'remote', 'get-url', '--push', '--', dest.name)
  ).trim();
  if (createKey(url) !== dest.key) throw Error('远端地址已变化。');
  const result = await readGit(
    folder,
    'ls-remote',
    '--refs',
    '--',
    url,
    'refs/heads/' + version.branch,
  );
  return result.trim().split(/\s+/)[0] === version.head ? version.head : null;
}
function createKey(url) {
  return createHash('sha256').update(url).digest('hex');
}
async function push(folder, version, remote) {
  const dest = await validate(folder, version, remote);
  await readGit(
    folder,
    'push',
    '--no-follow-tags',
    '--',
    dest.name,
    version.head + ':refs/heads/' + version.branch,
  );
}
function github(folder, args, body = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'gh',
      args,
      {
        cwd: folder,
        windowsHide: true,
        timeout: 90000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      },
      (e, stdout, stderr) => {
        if (!e) return resolve(stdout.trim());
        reject(
          Error(
            e.code === 'ENOENT'
              ? '请先安装 GitHub CLI 并运行 gh auth login。'
              : (
                  stderr.trim() ||
                  'GitHub CLI 操作失败，请检查 gh auth status。'
                ).slice(-2500),
          ),
        );
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(body, 'utf8');
  });
}
async function pullRequest(folder, version, request, runGh = github) {
  const dest = await validate(folder, version, request.remote);
  if (!dest.repo) throw Error('请选择 GitHub 仓库的远端。');
  const { base, title, body } = request;
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 256 ||
    typeof body !== 'string' ||
    body.length > 64000 ||
    typeof base !== 'string' ||
    !base ||
    base.length > 255 ||
    base.startsWith('-')
  )
    throw Error('请填写有效的目标分支、标题和说明。');
  if (base === version.branch) throw Error('PR 的目标分支和当前分支相同。');
  await readGit(folder, 'check-ref-format', 'refs/heads/' + base);
  // Query the push destination via GitHub, which can differ from the fetch URL.
  const args = ['--repo', 'github.com/' + dest.repo];
  const headOid = await runGh(folder, [
    'api',
    'repos/' +
      dest.repo +
      '/git/ref/heads/' +
      version.branch.split('/').map(encodeURIComponent).join('/'),
    '--hostname',
    'github.com',
    '--jq',
    '.object.sha',
  ]);
  if (headOid !== version.head) throw Error('请先将当前提交推送到选定远端。');
  const existing = JSON.parse(
    await runGh(folder, [
      'pr',
      'list',
      ...args,
      '--state',
      'open',
      '--head',
      version.branch,
      '--base',
      base,
      '--json',
      'url,isCrossRepository',
    ]),
  );
  const same = existing.find((pr) => !pr.isCrossRepository);
  const url =
    same?.url ||
    (await runGh(
      folder,
      [
        'pr',
        'create',
        ...args,
        '--base',
        base,
        '--head',
        version.branch,
        '--title',
        title.trim(),
        '--body-file',
        '-',
      ],
      body,
    ));
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/i.test(url))
    throw Error('未取得有效的 PR 链接，请检查仓库中的拉取请求。');
  return url;
}
module.exports = { options, push, pullRequest, confirmed };
