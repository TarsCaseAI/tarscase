import { releaseFromRedirect, repository, windowsRelease } from '../release.mjs';

async function latestInstaller(context) {
  const key = new Request(new URL('/.cache/windows-release-v2', context.request.url));
  const cache = caches.default;
  const hit = await cache.match(key).catch(() => null);
  if (hit) return hit.json();
  const response = await fetch('https://api.github.com/repos/' + repository + '/releases/latest', {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tarscase-website' },
    signal: AbortSignal.timeout(3500),
  }).catch(() => null);
  const metadata = response?.ok ? await response.json().catch(() => null) : null;
  const release = windowsRelease(metadata) || await releaseFromRedirect();
  if (!release) console.warn('No verified Windows installer. GitHub API status:', response?.status);
  context.waitUntil(cache.put(key, Response.json(release, {
    headers: { 'Cache-Control': 'public, max-age=' + (release ? 300 : 30) },
  })));
  return release;
}

export async function onRequestGet(context) {
  const [page, release] = await Promise.all([context.next(), latestInstaller(context).catch(error => {
    console.warn('Windows release lookup failed:', error.message);
    return null;
  })]);
  if (!release || !page.ok) return page;
  const rendered = new HTMLRewriter()
    .on('[data-installer]', { element(el) { el.setAttribute('href', release.installer); } })
    .on('[data-version]', { element(el) { el.setInnerContent(release.tag); } })
    .transform(page);
  rendered.headers.delete('ETag');
  rendered.headers.set('Cache-Control', 'public, max-age=60');
  return rendered;
}
