const semver = require('semver');

const repo = 'TarsCaseAI/tarscase';
const releases = 'https://github.com/' + repo + '/releases';

function createUpdateChecker(version, request, changed) {
  let state = { version, phase: 'idle' };
  let inFlight, manualRequest, lastOffered;

  async function lookup() {
    const response = await request('https://api.github.com/repos/' + repo + '/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const release = await response.json();
    const tag = release.tag_name;
    const latest = semver.valid(tag);
    if (
      !latest || semver.prerelease(latest) || (tag !== latest && tag !== 'v' + latest) ||
      release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)
    )
      throw Error('Invalid stable release');
    if (!semver.gt(latest, version)) return { version, phase: 'current' };
    const installer = 'tarscase-' + latest + '-x64-setup.exe';
    const ready = release.assets.some(asset => asset?.name === installer && asset.state === 'uploaded');
    return { version, latest, tag, phase: ready ? 'available' : 'pending' };
  }

  function check(manual = false) {
    if (inFlight) {
      if (manual) manualRequest = true;
      return inFlight;
    }
    manualRequest = manual;
    state = { version, phase: 'checking' };
    changed(state, false);
    inFlight = lookup()
      .catch(() => ({ version, phase: 'error' }))
      .then(result => {
        state = result;
        const offer = result.phase === 'available' && result.latest !== lastOffered;
        if (offer) lastOffered = result.latest;
        changed(state, offer && !manualRequest);
        return state;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  return {
    state: () => state,
    check,
    releasePage: () => state.tag ? releases + '/tag/' + state.tag : releases + '/latest',
  };
}

module.exports = { createUpdateChecker };
