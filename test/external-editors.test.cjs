const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const editors = require('../src/external-editors.cjs');

test('editor targets stay within the selected worktree, including through directory links', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-editor-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const tree = path.join(root, 'worktree'), other = path.join(root, 'other');
  fs.mkdirSync(tree);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(tree, '..notes.txt'), 'local');
  fs.writeFileSync(path.join(other, 'notes.txt'), 'elsewhere');
  fs.symlinkSync(other, path.join(tree, 'linked'), 'junction');
  assert.equal(editors.resolveTarget(tree, null), tree);
  assert.equal(editors.resolveTarget(tree, '..notes.txt'), path.join(fs.realpathSync.native(tree), '..notes.txt'));
  assert.throws(() => editors.resolveTarget(tree, '../other/notes.txt'), /不在工作树内/);
  assert.throws(() => editors.resolveTarget(tree, 'linked/notes.txt'), /不在工作树内/);
  assert.throws(() => editors.resolveTarget(tree, 'removed.txt'), /已移动或删除/);
});

test('an editor that fails to launch reports the error', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-editor-install-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  for (const name of ['LOCALAPPDATA', 'ProgramFiles', 'PATH']) {
    const original = process.env[name];
    process.env[name] = root;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const installation = path.join(root, 'Microsoft VS Code');
  fs.mkdirSync(installation);
  fs.writeFileSync(path.join(installation, 'Code.exe'), 'invalid executable');
  assert.deepEqual(editors.available(), [{ id: 'vscode', name: 'VS Code' }]);
  await assert.rejects(editors.open('vscode', root));
});
