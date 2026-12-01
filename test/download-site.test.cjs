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

test('the public latest-release redirect works when API metadata is unavailable', async () => {
  const { releaseFromRedirect } = await import('../website/release.mjs');
  const base = 'https://github.com/TarsCaseAI/tarscase/releases';
  const asset = base + '/download/v2.4.1/tarscase-2.4.1-x64-setup.exe';
  const request = async (url, options) => {
    assert.equal(options.method, 'HEAD');
    assert.equal(options.redirect, 'manual');
    if (url === base + '/latest') return Response.redirect(base + '/tag/v2.4.1', 302);
    assert.equal(url, asset);
    return Response.redirect('https://release-assets.githubusercontent.com/example', 302);
  };
  assert.deepEqual(await releaseFromRedirect(request), { tag: 'v2.4.1', installer: asset });
  assert.equal(await releaseFromRedirect(async () => Response.redirect('https://example.com/tag/v2.4.1')), null);
  assert.equal(await releaseFromRedirect(async url => url.endsWith('/latest')
    ? Response.redirect(base + '/tag/v2.4.1') : new Response(null, { status: 404 })), null);
});
