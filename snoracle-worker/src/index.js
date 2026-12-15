/**
 * Snöracle proxy: a tiny Cloudflare Worker between the static dashboard and the NWAC SnowObs API.
 *
 *  - Holds no secret. The public "widget token" is read from the JSON embedded in https://nwac.us/,
 *    cached for 12 hours, and re-read when SnowObs rejects it (so the token never lives in the repo).
 *  - Serves two routes: GET /data/timeseries/ (same query as SnowObs, minus `token`) and
 *    GET /verkada/embed?id=<embedLinkId> (a fresh Crystal webcam player URL).
 *  - Validates and normalizes the query, then caches responses at the edge for 15 minutes.
 *  - Only answers browsers on the allowed origins below.
 */

const UPSTREAM = 'https://api.snowobs.com/wx/v1/station/data/timeseries/';
const NWAC_HOME = 'https://nwac.us/';
const TOKEN_KEY = 'https://snoracle.invalid/token';   // synthetic cache keys (Cache API needs URL-shaped keys)
const DATA_KEY = 'https://snoracle.invalid/data';
const TOKEN_TTL_S = 12 * 3600;
const DATA_TTL_S = 15 * 60;
const ALLOWED_VARS = new Set(['air_temp', 'snow_depth']);

// Crystal's public Verkada embed link IDs. The resort's own link (vauth...) 302-redirects to a player URL
// carrying a short-lived token; we fetch it fresh on demand so the page never holds a stale token.
const VAUTH = 'https://vauth.command.verkada.com/__v/crystal-mountain-resort/embed/html/';
const VERKADA_IDS = new Set([
  '78fb7824-8f99-4159-acec-c0a83873acd7',   // snow stake
  'f1bf4c8a-f709-44a7-ae9a-9be95e21a2c7',   // top of chair 6
  '0ff3d039-b876-4d20-bac0-e8c6c8007297',   // rainier express
  '26c86345-fe7d-43cd-80b3-a3b62cf0c195',   // northway
  '87ce692f-51c5-4b15-95cc-6962c57039c1',   // gold hills
]);

const ALLOWED_ORIGINS = [
  'https://www.aidanoday.me',
  'https://aidanoday.me',
  'https://aidanoday.github.io',
];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;   // local dev

const json = (body, status, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...extra } });

function originAllowed(origin) {
  return !!origin && (ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin));
}

/** Validates the query and returns normalized upstream params, or null. */
function normalize(url) {
  const q = url.searchParams;
  const stid = q.get('stid') || '';
  const start = q.get('start_date') || '';
  const end = q.get('end_date') || '';
  const vars = (q.get('vars') || 'air_temp,snow_depth').split(',');
  if (!/^\d{1,3}(,\d{1,3}){0,19}$/.test(stid)) return null;
  if (!/^\d{12}$/.test(start) || !/^\d{12}$/.test(end)) return null;
  if (!vars.length || !vars.every(v => ALLOWED_VARS.has(v))) return null;
  const ids = [...new Set(stid.split(','))].sort((a, b) => a - b);
  // Quantize so repeated refreshes share one cache entry: start down to the hour, end down to 15 minutes.
  const startQ = start.slice(0, 10) + '00';
  const endMin = Math.floor(Number(end.slice(10, 12)) / 15) * 15;
  const endQ = end.slice(0, 10) + String(endMin).padStart(2, '0');
  const p = new URLSearchParams({
    stid: ids.join(','), source: 'nwac', start_date: startQ, end_date: endQ,
    vars: [...new Set(vars)].sort().join(','), units: 'english',
  });
  return p;
}

/** The SnowObs token: edge-cached copy, else scraped from the nwac.us home page. */
async function getToken(cache, force) {
  if (!force) {
    const hit = await cache.match(TOKEN_KEY);
    if (hit) return hit.text();
  }
  const res = await fetch(NWAC_HOME, { headers: { Accept: 'text/html' } });
  if (!res.ok) return null;
  const html = await res.text();
  const m = html.match(/\\?"token\\?"\s*:\s*\\?"([A-Za-z0-9]{20,80})\\?"/);
  if (!m) return null;
  await cache.put(TOKEN_KEY, new Response(m[1], { headers: { 'Cache-Control': `max-age=${TOKEN_TTL_S}` } }));
  return m[1];
}

async function fetchUpstream(params, token) {
  const u = new URL(UPSTREAM);
  u.search = params.toString();
  u.searchParams.set('token', token);
  return fetch(u, { headers: { Accept: 'application/json' } });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    if (!originAllowed(origin)) return json({ error: 'forbidden' }, 403);
    const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    }
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/verkada/embed') {
      const id = url.searchParams.get('id') || '';
      if (!VERKADA_IDS.has(id)) return json({ error: 'bad_request' }, 400, cors);
      const up = await fetch(`${VAUTH}${id}/`, { redirect: 'manual' });
      const loc = up.headers.get('Location') || '';
      if (up.status !== 302 || !loc.startsWith('https://command.verkada.com/embed.html#')) return json({ error: 'upstream_error' }, 502, cors);
      return json({ url: loc }, 200, { ...cors, 'Cache-Control': 'no-store' });
    }
    if (request.method !== 'GET' || url.pathname !== '/data/timeseries/') return json({ error: 'not_found' }, 404, cors);

    const params = normalize(url);
    if (!params) return json({ error: 'bad_request' }, 400, cors);

    const cache = caches.default;
    const dataKey = `${DATA_KEY}?${params.toString()}`;
    const hit = await cache.match(dataKey);
    if (hit) return new Response(hit.body, { status: 200, headers: { 'Content-Type': 'application/json', 'X-Cache': 'HIT', 'Cache-Control': 'max-age=0', ...cors } });

    let token = await getToken(cache, false);
    if (!token) return json({ error: 'token_unavailable' }, 401, cors);
    let up = await fetchUpstream(params, token);
    if (up.status === 401 || up.status === 403) {          // token rotated: re-read it once and retry
      token = await getToken(cache, true);
      if (!token) return json({ error: 'token_unavailable' }, 401, cors);
      up = await fetchUpstream(params, token);
    }
    if (up.status === 401 || up.status === 403) return json({ error: 'token_rejected' }, 401, cors);
    if (!up.ok) return json({ error: 'upstream_error', status: up.status }, 502, cors);

    const body = await up.text();
    ctx.waitUntil(cache.put(dataKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${DATA_TTL_S}` } })));
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'X-Cache': 'MISS', 'Cache-Control': 'max-age=0', ...cors } });
  },
};
