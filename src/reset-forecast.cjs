const { z } = require('zod');

const post = z.object({
  text: z.string(),
  source: z.object({ author: z.string().optional(), url: z.string().optional() }).nullish(),
});
const announcement = post.extend({ announced_at: z.string() });
const status = z.object({
  scheduled_reset: announcement.extend({ status: z.literal('scheduled'), scheduled_for: z.string().nullable() }).nullish(),
  active_watch: post.extend({
    level: z.string(), forecast_window: z.string(), reset_chance_percent: z.number().nullish(),
    observed_at: z.string(), expires_at: z.string(),
  }).nullish(),
  latest_reset: announcement.nullish(),
});

function instant(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
function evidence(item) {
  const { author, url } = item.source || {};
  const link = URL.canParse(url) ? new URL(url) : null;
  const safe = author && link && ['http:', 'https:'].includes(link.protocol) && !link.username && !link.password;
  return { text: item.text, source: safe ? { author, url: link.href } : null };
}
function parseForecast(payload) {
  const data = status.parse(payload?.data);
  const scheduled = data.scheduled_reset, watch = data.active_watch, latest = data.latest_reset;
  return {
    scheduled: scheduled && instant(scheduled.announced_at) !== null
      ? { ...evidence(scheduled), time: instant(scheduled.scheduled_for) } : null,
    watch: watch && instant(watch.expires_at) !== null && instant(watch.observed_at) !== null && watch.forecast_window.trim()
      ? { ...evidence(watch), level: watch.level, window: watch.forecast_window.trim(),
        chance: watch.reset_chance_percent == null ? null : Math.min(100, Math.max(0, Math.round(watch.reset_chance_percent))),
        expires: instant(watch.expires_at), observed: instant(watch.observed_at) } : null,
    latest: latest && instant(latest.announced_at) !== null
      ? { ...evidence(latest), time: instant(latest.announced_at) } : null,
  };
}

function createForecastReader(request) {
  let cached, freshUntil = 0, etag, pending;
  async function load() {
    const response = await request('https://codex-resets.com/api/v1/status', {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json', ...(etag && { 'If-None-Match': etag }) },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 304 || !cached) {
      if (!response.ok) throw Error('无法读取重置预测。');
      cached = parseForecast(await response.json());
      etag = response.headers.get('etag');
    }
    const maxAge = response.headers.get('cache-control')?.match(/(?:^|,\s*)max-age=(\d+)/i);
    freshUntil = Date.now() + Math.min(300, maxAge ? Number(maxAge[1]) : 300) * 1000;
    return cached;
  }
  return function read(refresh = false) {
    if (pending) return pending;
    if (!refresh && cached && Date.now() < freshUntil) return Promise.resolve(cached);
    pending = load().finally(() => { pending = null; });
    return pending;
  };
}
module.exports = { createForecastReader };
