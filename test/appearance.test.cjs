const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadTheme, saveTheme } = require('../src/appearance.cjs');

test('a desktop profile restores its theme and recovers from invalid preferences', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarscase-appearance-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'appearance');
  assert.equal(loadTheme(file), 'system');
  for (const mode of ['dark', 'light', 'system']) {
    saveTheme(file, mode);
    assert.equal(loadTheme(file), mode);
  }
  saveTheme(file, 'dark');
  assert.throws(() => saveTheme(file, 'anything'));
  assert.equal(loadTheme(file), 'dark');
  fs.writeFileSync(file, 'damaged');
  assert.equal(loadTheme(file), 'system');
});
