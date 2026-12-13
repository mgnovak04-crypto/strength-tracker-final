// Unit tests for the ironclad-garmin Edge Function (supabase/functions/ironclad-garmin/index.ts).
// The function is plain JavaScript, so it runs here in Node against a fake intervals.icu, Supabase Auth and
// PostgREST. Run: node tests/garmin-function.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SRC = path.join(__dirname, '..', 'supabase', 'functions', 'ironclad-garmin', 'index.ts');
const URL_BASE = 'https://proj.supabase.co';
const ENV_NEW = { SUPABASE_URL: URL_BASE + '/', SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_x"}', SUPABASE_SECRET_KEYS: '{"default":"sb_secret_y"}' };
const ENV_LEGACY = { SUPABASE_URL: URL_BASE, SUPABASE_ANON_KEY: 'anon-jwt', SUPABASE_SERVICE_ROLE_KEY: 'service-jwt' };
const USERS = { 'tok-a': 'user-a', 'tok-b': 'user-b' };
const GOOD_KEY = 'good-key-123';
const NOW = Date.parse('2026-12-13T08:00:00Z');

let passed = 0, failed = 0;
const assert = (c, m) => { if (!c) throw new Error(m); };
async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.message)); }
}

// --- fakes ---
const fake = () => {
  const st = { table: [], calls: [], intervals: 'ok', auth: 'ok' };
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  st.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const h = opts.headers || {};
    st.calls.push({ url, method: opts.method || 'GET', headers: h, body: opts.body });
    if (u.host === 'intervals.icu') {
      if (st.intervals === 'down') throw new TypeError('fetch failed');
      if (st.intervals === 'busy') return reply(429, { error: 'slow down' });
      if (h.Authorization !== 'Basic ' + Buffer.from('API_KEY:' + GOOD_KEY).toString('base64')) return reply(401, { error: 'Unauthorized' });
      if (!/^\/api\/v1\/athlete\/(0|i\d+)\/wellness$/.test(u.pathname)) return reply(404, { error: 'not found' });
      return reply(200, [
        { id: '2026-12-12', sleepSecs: 25200, sleepScore: 81, hrv: 52, hrvSDNN: 60, restingHR: 51, weight: 84.2, steps: 9000, ctl: 40 },
        { id: '2026-12-13', sleepSecs: 20700, hrv: 41, restingHR: 57 },
        { id: '2026-12-11', sleep_secs: 27000, resting_hr: 50, hrv: 999 }, // snake_case; impossible HRV dropped
        { id: '2026-12-10', ctl: 40, atl: 30 },                           // nothing the app uses
        { id: 'junk', hrv: 50 },
      ]);
    }
    if (u.pathname === '/auth/v1/user') {
      if (st.auth === 'down') return reply(503, { msg: 'down' });
      const tok = String(h.Authorization || '').replace(/^Bearer\s+/, '');
      return USERS[tok] ? reply(200, { id: USERS[tok], email: 'x@example.com' }) : reply(401, { msg: 'invalid JWT' });
    }
    if (u.pathname === '/rest/v1/ironclad_garmin_links') {
      if (h.apikey !== 'sb_secret_y' && h.apikey !== 'service-jwt') return reply(401, { message: 'No API key' });
      const who = (u.searchParams.get('user_id') || '').replace(/^eq\./, '');
      const m = opts.method || 'GET';
      if (m === 'GET') return reply(200, st.table.filter(r => r.user_id === who).map(r => { const o = {}; u.searchParams.get('select').split(',').forEach(c => { o[c] = r[c]; }); return o; }));
      if (m === 'POST') { const b = JSON.parse(opts.body); st.table = st.table.filter(r => r.user_id !== b.user_id); st.table.push(b); return reply(201); }
      if (m === 'PATCH') { const b = JSON.parse(opts.body); st.table.forEach(r => { if (r.user_id === who) Object.assign(r, b); }); return reply(204); }
      if (m === 'DELETE') { st.table = st.table.filter(r => r.user_id !== who); return reply(204); }
    }
    return reply(404, { error: 'unexpected ' + url });
  };
  return st;
};
const call = (fn, st, body, { token = 'tok-a', method = 'POST', env = ENV_NEW } = {}) => {
  const headers = { 'Content-Type': 'application/json', apikey: 'sb_publishable_x' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const req = new Request(URL_BASE + '/functions/v1/ironclad-garmin', { method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
  return fn.handle(req, env, st.fetch, NOW).then(async r => ({ status: r.status, cors: r.headers.get('access-control-allow-origin'), body: await r.text().then(t => { try { return JSON.parse(t); } catch (_) { return t; } }) }));
};

(async () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'icfn-')), 'index.mjs');
  fs.copyFileSync(SRC, tmp);
  const fn = await import(pathToFileURL(tmp).href);

  await test('preflight and method checks; every reply carries CORS headers', async () => {
    const st = fake();
    const pre = await call(fn, st, null, { method: 'OPTIONS' });
    assert(pre.status === 200 && pre.cors === '*', 'preflight: ' + JSON.stringify(pre));
    const get = await call(fn, st, null, { method: 'GET' });
    assert(get.status === 405 && get.cors === '*', 'GET allowed');
  });

  await test('no session or a bad one is refused before anything else happens; Auth down is a 503, not a sign-out', async () => {
    const st = fake();
    assert((await call(fn, st, { action: 'sync' }, { token: null })).status === 401, 'no token accepted');
    assert((await call(fn, st, { action: 'sync' }, { token: 'forged' })).status === 401, 'bad token accepted');
    assert(!st.calls.some(c => c.url.includes('/rest/') || c.url.includes('intervals.icu')), 'touched data without a session');
    st.auth = 'down';
    assert((await call(fn, st, { action: 'sync' })).status === 503, 'auth outage reported as sign-out');
  });

  await test('link checks the input and the key with intervals.icu before saving anything', async () => {
    const st = fake();
    assert((await call(fn, st, { action: 'link', athleteId: 'bob', apiKey: GOOD_KEY })).status === 400, 'bad athlete id accepted');
    assert((await call(fn, st, { action: 'link', athleteId: 'i123', apiKey: 'short' })).status === 400, 'bad key accepted');
    const bad = await call(fn, st, { action: 'link', athleteId: 'i123', apiKey: 'wrong-key-999' });
    assert(bad.status === 400 && /didn't accept/.test(bad.body.error), 'rejected key: ' + JSON.stringify(bad));
    assert(st.table.length === 0, 'saved a rejected key');
    st.intervals = 'down';
    assert((await call(fn, st, { action: 'link', athleteId: 'i123', apiKey: GOOD_KEY })).status === 502, 'intervals outage not reported');
    assert(st.table.length === 0, 'saved a key that was never checked');
  });

  await test('link saves the key server-side, returns slim clean days, and never echoes the key', async () => {
    const st = fake();
    const r = await call(fn, st, { action: 'link', athleteId: ' i123 ', apiKey: ' ' + GOOD_KEY + ' ' });
    assert(r.status === 200 && r.body.linked && r.body.athlete === 'i123', 'link failed: ' + JSON.stringify(r));
    assert(!JSON.stringify(r.body).includes(GOOD_KEY), 'key sent back to the phone');
    assert(st.table.length === 1 && st.table[0].user_id === 'user-a' && st.table[0].api_key === GOOD_KEY && st.table[0].athlete_id === 'i123', 'row: ' + JSON.stringify(st.table));
    const d = r.body.days;
    assert(d.map(x => x.d).join() === '2026-12-11,2026-12-12,2026-12-13', 'days/order: ' + JSON.stringify(d));
    assert(d[1].sleep === 7 && d[1].sleepScore === 81 && d[1].hrv === 52 && d[1].sdnn === 60 && d[1].rhr === 51 && d[1].weight === 84.2 && d[1].steps === 9000 && d[1].ctl === undefined, 'mapping: ' + JSON.stringify(d[1]));
    assert(d[0].sleep === 7.5 && d[0].rhr === 50 && d[0].hrv === undefined, 'snake_case / range filter: ' + JSON.stringify(d[0]));
    assert(d[2].sleep === 5.75, 'sleep hours: ' + JSON.stringify(d[2]));
    const iv = st.calls.find(c => c.url.includes('intervals.icu'));
    assert(iv.url.includes('/athlete/i123/wellness?oldest=2026-11-02&newest=2026-12-14'), 'intervals request: ' + iv.url);
    const db = st.calls.filter(c => c.url.includes('/rest/'));
    assert(db.every(c => c.headers.apikey === 'sb_secret_y' && !c.headers.Authorization), 'new secret key sent as a JWT');
    assert(db[0].url.includes('on_conflict=user_id') && /merge-duplicates/.test(db[0].headers.Prefer), 'not an upsert');
  });

  await test('sync uses the saved key; a key revoked on intervals.icu asks to connect again and is remembered', async () => {
    const st = fake();
    await call(fn, st, { action: 'link', athleteId: '', apiKey: GOOD_KEY });
    assert(st.table[0].athlete_id === '0', 'blank athlete id should mean "me" (0)');
    const ok = await call(fn, st, { action: 'sync' });
    assert(ok.status === 200 && ok.body.days.length === 3 && st.table[0].last_error === null, 'sync: ' + JSON.stringify(ok));
    st.table[0].api_key = 'revoked-key-1';
    const bad = await call(fn, st, { action: 'sync' });
    assert(bad.status === 409 && bad.body.linked === true && /connect again/.test(bad.body.error), 'revoked: ' + JSON.stringify(bad));
    assert(/didn't accept/.test(st.table[0].last_error), 'error not remembered');
    st.table[0].api_key = GOOD_KEY; st.intervals = 'busy';
    assert((await call(fn, st, { action: 'sync' })).status === 503, 'rate limit not passed on');
  });

  await test('status never includes the key; unlink forgets it; each account only sees its own link', async () => {
    const st = fake();
    await call(fn, st, { action: 'link', athleteId: 'i9', apiKey: GOOD_KEY });
    const s = await call(fn, st, { action: 'status' });
    assert(s.status === 200 && s.body.linked && s.body.athlete === 'i9' && !JSON.stringify(s.body).includes(GOOD_KEY), 'status: ' + JSON.stringify(s));
    const other = await call(fn, st, { action: 'sync' }, { token: 'tok-b' });
    assert(other.status === 200 && other.body.linked === false && !other.body.days, 'another account saw this link');
    assert((await call(fn, st, { action: 'unlink' }, { token: 'tok-b' })).status === 200 && st.table.length === 1, "another account removed this link");
    assert((await call(fn, st, { action: 'unlink' })).status === 200 && st.table.length === 0, 'unlink kept the key');
    assert((await call(fn, st, { action: 'sync' })).body.linked === false, 'still linked after unlink');
    assert((await call(fn, st, { action: 'nope' })).status === 400, 'unknown action accepted');
  });

  await test('legacy keys still work (service key sent as Bearer too)', async () => {
    const st = fake();
    const r = await call(fn, st, { action: 'link', athleteId: 'i1', apiKey: GOOD_KEY }, { env: ENV_LEGACY });
    assert(r.status === 200, 'legacy link: ' + JSON.stringify(r));
    const db = st.calls.filter(c => c.url.includes('/rest/'));
    assert(db.every(c => c.headers.apikey === 'service-jwt' && c.headers.Authorization === 'Bearer service-jwt'), 'legacy headers wrong');
    assert(st.calls.find(c => c.url.endsWith('/auth/v1/user')).headers.apikey === 'anon-jwt', 'auth check without the anon key');
    const none = await fn.handle(new Request(URL_BASE + '/x', { method: 'POST', body: '{}' }), {}, st.fetch, NOW);
    assert(none.status === 500, 'unconfigured server did not say so');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
