export const repository = 'TarsCaseAI/tarscase';
const releases = 'https://github.com/' + repository + '/releases';
const stableTag = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function installerFor(tag) {
  const name = 'tarscase-' + tag.replace(/^v/, '') + '-x64-setup.exe';
  return { name, url: releases + '/download/' + tag + '/' + name };
}

export function windowsRelease(release) {
  const tag = release?.tag_name;
  if (typeof tag !== 'string' || !stableTag.test(tag) ||
      release.draft !== false || release.prerelease !== false) return null;
  const { name, url } = installerFor(tag);
  if (!Array.isArray(release.assets) ||
      !release.assets.some(asset => asset?.state === 'uploaded' && asset.name === name)) return null;
  return { tag, installer: url };
}

export async function releaseFromRedirect(request = fetch) {
  const head = url => request(url, {
    method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': 'tarscase-website' },
    signal: AbortSignal.timeout(3500),
  });
  const latest = await head(releases + '/latest');
  const prefix = releases + '/tag/';
  const location = latest.headers.get('Location');
  if (!location?.startsWith(prefix)) return null;
  const tag = location.slice(prefix.length);
  if (!stableTag.test(tag)) return null;
  const { url } = installerFor(tag);
  const asset = await head(url);
  const download = asset.headers.get('Location') || '';
  if (asset.status !== 200 && !(asset.status === 302 && download.startsWith('https://release-assets.githubusercontent.com/'))) return null;
  return { tag, installer: url };
}
