// IronClad Pro: Garmin recovery data (sleep, HRV, resting HR) through intervals.icu.
//
// Garmin syncs to a free intervals.icu account; this function reads that account's wellness data with the
// owner's intervals.icu API key and hands the app a slim copy. The app calls it with the same Supabase
// sign-in it uses for cloud backup:
//   {action:'link', athleteId, apiKey}  check the key with intervals.icu, keep it here, return the last 42 days
//   {action:'sync'}                     return the last 42 days
//   {action:'status'}                   linked or not (never the key)
//   {action:'unlink'}                   forget the key
// The key lives only in public.ironclad_garmin_links (row-level security on, no client policies), which only
// this function reads, with the project's secret key. It is never sent back to the phone.
//
// Deployed with verify_jwt = false: the caller's session is checked below against Supabase Auth, which works
// for both the legacy and the new API keys. Plain JavaScript on purpose, so the tests can run it in Node.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
export const DAYS = 42;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// SUPABASE_SECRET_KEYS / SUPABASE_PUBLISHABLE_KEYS are JSON maps ({"default": "sb_..."}); the legacy keys are plain strings
const firstKey = (raw) => {
  try { const o = JSON.parse(raw || ''); if (o && typeof o === 'object') return o.default || Object.values(o)[0] || ''; } catch (_) { /* not JSON */ }
  return '';
};
export const keysFrom = (env) => ({
  url: String(env.SUPABASE_URL || '').replace(/\/+$/, ''),
  publishable: firstKey(env.SUPABASE_PUBLISHABLE_KEYS) || env.SUPABASE_ANON_KEY || '',
  secret: firstKey(env.SUPABASE_SECRET_KEYS) || env.SUPABASE_SERVICE_ROLE_KEY || '',
});

// One intervals.icu wellness record -> the few numbers the app uses. Accepts camelCase or snake_case names
// and drops values outside sane ranges, so a bad reading can't skew readiness.
const pick = (r, keys, lo, hi) => {
  for (const k of keys) {
    const v = r[k];
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n) && n >= lo && n <= hi) return n;
  }
  return null;
};
export const slimDay = (r) => {
  if (!r || typeof r !== 'object') return null;
  const d = String(r.id || r.date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const secs = pick(r, ['sleepSecs', 'sleep_secs'], 1800, 16 * 3600);
  const hrs = secs != null ? secs / 3600 : pick(r, ['sleepHours', 'sleep_hours'], 0.5, 16);
  const out = {
    d,
    sleep: hrs != null ? Math.round(hrs * 100) / 100 : null,
    sleepScore: pick(r, ['sleepScore', 'sleep_score'], 0, 100),
    hrv: pick(r, ['hrv', 'hrvRMSSD', 'hrv_rmssd'], 5, 300),
    sdnn: pick(r, ['hrvSDNN', 'hrv_sdnn'], 5, 400),
    rhr: pick(r, ['restingHR', 'resting_hr', 'restingHr'], 25, 140),
    readiness: pick(r, ['readiness'], 0, 100),
    weight: pick(r, ['weight'], 30, 250),
    steps: pick(r, ['steps'], 0, 150000),
  };
  Object.keys(out).forEach((k) => { if (out[k] === null) delete out[k]; });
  return Object.keys(out).length > 1 ? out : null;
};

// The last DAYS days from intervals.icu (Basic auth: username "API_KEY", password = the key; athlete "0" = the key's owner)
export async function fetchWellness(fetchFn, athleteId, apiKey, now) {
  const oldest = isoDay(now - (DAYS - 1) * 86400000), newest = isoDay(now + 86400000);
  let res;
  try {
    res = await fetchFn(`https://intervals.icu/api/v1/athlete/${encodeURIComponent(athleteId)}/wellness?oldest=${oldest}&newest=${newest}`, {
      headers: { Authorization: 'Basic ' + btoa('API_KEY:' + apiKey), Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
  } catch (_) {
    return { status: 502, error: 'intervals.icu did not answer — try again later' };
  }
  if (res.status === 401 || res.status === 403) return { status: 409, rejected: true, error: "intervals.icu didn't accept that API key and athlete ID" };
  if (res.status === 404) return { status: 409, rejected: true, error: "intervals.icu doesn't know that athlete ID" };
  if (res.status === 429) return { status: 503, error: 'intervals.icu is busy — try again in a few minutes' };
  if (!res.ok) return { status: 502, error: 'intervals.icu error ' + res.status };
  let body;
  try { body = await res.json(); } catch (_) { return { status: 502, error: 'Unexpected reply from intervals.icu' }; }
  const days = (Array.isArray(body) ? body : []).map(slimDay).filter(Boolean).sort((a, b) => (a.d < b.d ? -1 : 1));
  return { days };
}

// PostgREST with the secret key. New sb_secret_ keys go on the apikey header only; legacy JWT keys also as Bearer.
const restWith = (k, fetchFn) => async (path, opts = {}) => {
  const headers = { apikey: k.secret, 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (!k.secret.startsWith('sb_')) headers.Authorization = 'Bearer ' + k.secret;
  const res = await fetchFn(k.url + '/rest/v1/' + path, { ...opts, headers });
  const txt = await res.text();
  if (!res.ok) throw new Error('db ' + res.status + ' ' + txt.slice(0, 200));
  return txt ? JSON.parse(txt) : null;
};

// The signed-in Supabase user behind this request, 'down' if Auth can't be reached, or null
async function userFrom(req, k, fetchFn) {
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+/.test(auth)) return null;
  let res;
  try {
    res = await fetchFn(k.url + '/auth/v1/user', { headers: { apikey: k.publishable || req.headers.get('apikey') || '', Authorization: auth } });
  } catch (_) { return 'down'; }
  if (res.status >= 500) return 'down';
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  return u && typeof u.id === 'string' && u.id ? u : null;
}

export async function handle(req, env, fetchFn = fetch, now = Date.now()) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'POST only' });
  const k = keysFrom(env);
  if (!k.url || !k.secret) return json(500, { error: 'Server not configured' });
  const user = await userFrom(req, k, fetchFn);
  if (user === 'down') return json(503, { error: 'Sign-in service unavailable — try again later' });
  if (!user) return json(401, { error: 'Sign in again' });
  let body = {};
  try { body = (await req.json()) || {}; } catch (_) { /* empty body */ }
  const action = String(body.action || 'sync');
  const db = restWith(k, fetchFn);
  const who = 'user_id=eq.' + encodeURIComponent(user.id);
  const stamp = new Date(now).toISOString();
  try {
    if (action === 'link') {
      const athleteId = String(body.athleteId || '').trim() || '0';
      const apiKey = String(body.apiKey || '').trim();
      if (!/^(0|i?\d{1,12})$/i.test(athleteId)) return json(400, { error: 'The athlete ID looks like i123456 — find it on intervals.icu under Settings' });
      if (!/^[\x21-\x7e]{8,200}$/.test(apiKey)) return json(400, { error: 'Paste the API key from intervals.icu (Settings → Developer Settings)' });
      const w = await fetchWellness(fetchFn, athleteId, apiKey, now);
      if (w.error) return json(w.rejected ? 400 : w.status, { error: w.error });
      await db('ironclad_garmin_links?on_conflict=user_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ user_id: user.id, athlete_id: athleteId, api_key: apiKey, linked_at: stamp, last_sync_at: stamp, last_error: null }),
      });
      return json(200, { ok: true, linked: true, athlete: athleteId, days: w.days });
    }
    if (action === 'unlink') {
      await db('ironclad_garmin_links?' + who, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      return json(200, { ok: true, linked: false });
    }
    if (action !== 'sync' && action !== 'status') return json(400, { error: 'Unknown action' });
    const rows = await db('ironclad_garmin_links?select=athlete_id,api_key,linked_at,last_sync_at,last_error&' + who);
    const link = Array.isArray(rows) ? rows[0] : null;
    if (!link) return json(200, { ok: true, linked: false });
    if (action === 'status') return json(200, { ok: true, linked: true, athlete: link.athlete_id, linkedAt: link.linked_at, lastSync: link.last_sync_at, lastError: link.last_error });
    const w = await fetchWellness(fetchFn, link.athlete_id, link.api_key, now);
    const patch = w.error ? { last_error: w.error.slice(0, 300) } : { last_sync_at: stamp, last_error: null };
    await db('ironclad_garmin_links?' + who, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) }).catch(() => {});
    if (w.error) return json(w.rejected ? 409 : w.status, { linked: true, error: w.rejected ? 'intervals.icu no longer accepts the saved key — connect again in Settings' : w.error });
    return json(200, { ok: true, linked: true, athlete: link.athlete_id, days: w.days });
  } catch (e) {
    console.error('ironclad-garmin', action, e && e.message);
    return json(500, { error: 'Server error — try again later' });
  }
}

if (typeof Deno !== 'undefined') {
  const env = {};
  for (const name of ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_SECRET_KEYS', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) env[name] = Deno.env.get(name) || '';
  Deno.serve((req) => handle(req, env));
}
