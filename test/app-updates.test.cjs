const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUpdateChecker } = require('../src/app-updates.cjs');

function release(tag = 'v0.1.10', assets = [
  { name: 'tarscase-0.1.10-x64-setup.exe', state: 'uploaded' },
]) {
  return { tag_name: tag, assets, draft: false, prerelease: false };
}

test('automatic and manual checks share a request and offer only a newer installable release', async () => {
  let requests = 0, announceCount = 0;
  let result = release();
  const checker = createUpdateChecker('0.1.9', async url => {
    assert.equal(url, 'https://api.github.com/repos/TarsCaseAI/tarscase/releases/latest');
    requests++;
    return Response.json(result);
  }, (_state, announce) => { if (announce) announceCount++; });
  assert.equal(checker.state().version, '0.1.9');
  await Promise.all([checker.check(), checker.check()]);
  assert.equal(requests, 1);
  assert.equal(checker.state().phase, 'available');
  assert.equal(checker.state().latest, '0.1.10');
  assert.equal(checker.releasePage(), 'https://github.com/TarsCaseAI/tarscase/releases/tag/v0.1.10');
  await checker.check();
  assert.equal(announceCount, 1);

  result = release('v0.2.0', []);
  assert.equal((await checker.check()).phase, 'pending');
  result.assets.push({ name: 'tarscase-0.2.0-x64-setup.exe', state: 'uploaded' });
  await Promise.all([checker.check(), checker.check(true)]);
  assert.equal(checker.state().phase, 'available');
  assert.equal(announceCount, 1);
  result = release('v0.1.9');
  assert.equal((await checker.check()).phase, 'current');
  result = release('v0.1.2');
  assert.equal((await checker.check()).phase, 'current');
});

test('failed checks can be retried and never offer an invalid release', async () => {
  const replies = [
    () => { throw Error('offline'); },
    () => new Response(null, { status: 403 }),
    () => Response.json({ ...release(), draft: true }),
    () => Response.json({ ...release(), prerelease: true }),
    () => Response.json(release('v0.2.0-rc.1')),
    () => Response.json(release('../redirect')),
    () => Response.json(release()),
  ];
  const checker = createUpdateChecker('0.1.9', async () => replies.shift()(), () => {});
  while (replies.length > 1) assert.equal((await checker.check(true)).phase, 'error');
  assert.equal((await checker.check(true)).phase, 'available');
});
