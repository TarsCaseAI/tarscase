const test = require('node:test');
const assert = require('node:assert/strict');

test('the download page only links to a published Windows installer for the displayed release', async () => {
  const { windowsRelease } = await import('../website/release.mjs');
  const release = { tag_name: 'v1.2.3', draft: false, prerelease: false, assets: [
    { name: 'tarscase-1.2.3-x64-setup.exe', state: 'uploaded' },
  ] };
  assert.deepEqual(windowsRelease(release), {
    tag: 'v1.2.3',
    installer: 'https://github.com/TarsCaseAI/tarscase/releases/download/v1.2.3/tarscase-1.2.3-x64-setup.exe',
  });
  for (const changes of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.2.4' },
    { tag_name: 'v1.2.3-rc.1' }, { assets: [{ ...release.assets[0], state: 'new' }] }]) {
    assert.equal(windowsRelease({ ...release, ...changes }), null);
  }
});
