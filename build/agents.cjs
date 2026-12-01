const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const root = path.join(__dirname, 'agents');
const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
const digest = createHash('sha256').update(lock).digest('hex');
const modules = path.join(root, 'node_modules');
const stamp = path.join(modules, '.tarscase-lock');
if (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== digest) {
  const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  execFileSync(process.execPath, [npm, 'ci', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit' });
  fs.writeFileSync(stamp, digest);
}

// Only the official ACP profile and its dependencies ship in the desktop app.
// The upstream dsh CLI also declares complete desktop, web, speech and office distributions.
if (!process.argv.includes('--stage')) return;
const stage = path.join(__dirname, 'agent-distribution');
const stageStamp = path.join(stage, '.staged');
const stageDigest = createHash('sha256').update(digest).update(fs.readFileSync(__filename)).digest('hex');
if (fs.existsSync(stageStamp) && fs.readFileSync(stageStamp, 'utf8') === stageDigest) return;
fs.rmSync(stage, { recursive: true, force: true });
const shipped = new Set();
const cliDeps = [
  'commander', '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app', '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-home-paths', '@deepseek-ai/dsh-official-bundles', '@deepseek-ai/dsh-atomic-write',
  '@deepseek-ai/dsh-http-proxy', '@deepseek-ai/dsh-launch-environment', '@deepseek-ai/dsh-cmdline',
];
function include(name, parent) {
  let dir = parent;
  let pkg;
  while (dir.startsWith(root)) {
    pkg = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(pkg, 'package.json'))) break;
    dir = path.dirname(dir);
  }
  if (!dir.startsWith(root) || shipped.has(pkg)) return;
  shipped.add(pkg);
  const info = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  const dest = path.join(stage, path.relative(root, pkg));
  fs.cpSync(pkg, dest, {
    recursive: true,
    filter: file => !['node_modules', '.git', 'docs', 'test', 'tests', '__tests__'].includes(path.basename(file))
      && !file.endsWith('.map') && !file.endsWith('.d.ts'),
  });
  const deps = name === '@deepseek-ai/dsh' ? cliDeps :
    Object.keys({ ...info.dependencies, ...info.optionalDependencies, ...info.peerDependencies });
  for (const dep of deps) include(dep, pkg);
}
for (const name of Object.keys(require('./agents/package.json').dependencies)) include(name, root);
fs.writeFileSync(stageStamp, stageDigest);
console.log('Staged ' + shipped.size + ' agent runtime packages.');
