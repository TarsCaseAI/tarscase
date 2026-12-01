export const repository = 'TarsCaseAI/tarscase';

export function windowsRelease(release) {
  const tag = release?.tag_name;
  if (typeof tag !== 'string' || !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) ||
      release.draft !== false || release.prerelease !== false) return null;
  const name = 'tarscase-' + tag.replace(/^v/, '') + '-x64-setup.exe';
  if (!Array.isArray(release.assets) ||
      !release.assets.some(asset => asset?.state === 'uploaded' && asset.name === name)) return null;
  return { tag, installer: 'https://github.com/' + repository + '/releases/download/' + tag + '/' + name };
}
