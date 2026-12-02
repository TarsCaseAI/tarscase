const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');

const catalog = [
  { id: 'vscode', name: 'VS Code', folder: 'Microsoft VS Code', exe: 'Code.exe', cli: 'code.cmd', fromCli: '..', args: [] },
  { id: 'cursor', name: 'Cursor', folder: 'cursor', exe: 'Cursor.exe', cli: 'cursor.cmd', fromCli: '../../..', args: ['--new-window'] },
];

function locate(editor) {
  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.ProgramFiles,
  ].filter(Boolean);
  const candidates = roots.map((root) => path.join(root, editor.folder, editor.exe));
  for (const dir of (process.env.PATH || '').split(path.delimiter))
    if (dir && fs.existsSync(path.join(dir, editor.cli))) candidates.push(path.resolve(dir, editor.fromCli, editor.exe));
  return candidates.find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) || null;
}

function available() {
  return catalog.filter(locate).map(({ id, name }) => ({ id, name }));
}

function resolveTarget(folder, file) {
  if (file == null) return folder;
  if (typeof file !== 'string' || !file || path.isAbsolute(file))
    throw Error('文件不在工作树内。');
  const root = fs.realpathSync.native(folder);
  const target = path.resolve(root, file);
  const withinRoot = (candidate) => {
    const relative = path.relative(root, candidate);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!withinRoot(target)) throw Error('文件不在工作树内。');
  if (!fs.existsSync(target)) throw Error('文件已移动或删除。');
  if (!withinRoot(fs.realpathSync.native(target))) throw Error('文件不在工作树内。');
  return target;
}

async function open(id, target) {
  const editor = catalog.find((entry) => entry.id === id);
  const file = editor && locate(editor);
  if (!file) throw Error('未找到 ' + (editor?.name || '编辑器') + '。');
  // Launch the GUI executable directly; the .cmd shims need a shell.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ELECTRON_')));
  const child = spawn(file, [...editor.args, target], { detached: true, stdio: 'ignore', env });
  await once(child, 'spawn');
  child.unref();
}

module.exports = { available, open, resolveTarget };
