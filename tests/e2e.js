#!/usr/bin/env node
// End-to-end tests for the built app (run `node build.js` first, or `npm test`).
// Serves the repo over HTTP so the service worker, manifest and offline mode are exercised for real.
// Needs Playwright; set CHROME_PATH to a Chromium binary if Playwright's bundled browser isn't installed.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
// NET.slow stalls the app page (simulates one bar of gym signal); NET.override serves alternate content
const NET = { slow: false, override: {} };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p.endsWith('/')) p += 'index.html';
  if (NET.override[p] !== undefined) { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end(NET.override[p]); }
  if (NET.slow && p.endsWith('index.html')) { setTimeout(() => { try { res.writeHead(504); res.end(); } catch (e) {} }, 20000); return; }
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

// Mock Supabase (sign-in, the ironclad_backups and ironclad_sync tables) on its own port, so the app's requests are
// cross-origin with CORS exactly like the real project. MOCK.offline drops every connection.
const MOCK = {};
const mockReset = () => Object.assign(MOCK, { rows: [], nextId: 1, offline: false, expireNext: false, refreshes: 0, calls: [], tokens: new Set(), refreshTokens: new Set(),
  pairs: new Map(), password: 'right-pw', recovers: [], emailLimit: false,
  // ironclad_sync: one row (rev bumps on every write, PATCH only lands on the rev it names, like the real table)
  sync: null, syncWrites: 0, syncLimit: false, beforeSyncWrite: null,
  garmin: { linked: false, key: null, revoked: false }, garminCalls: [], garminBodies: [] });
// What Supabase's "Reset Password" email link hands the app: a one-off sign-in after the # in the address
const recoveryLink = (base) => {
  const claims = { sub: 'user-1', email: 'me@example.com', role: 'authenticated' };
  const at = ['{"alg":"HS256","typ":"JWT"}', JSON.stringify(claims)].map(s => Buffer.from(s).toString('base64url')).join('.') + '.sig' + Math.random().toString(36).slice(2);
  const rt = 'rt-rec-' + Math.random().toString(36).slice(2);
  MOCK.tokens.add(at); MOCK.refreshTokens.add(rt); MOCK.pairs.set(at, rt);
  return { at, rt, url: base + '#access_token=' + at + '&expires_at=' + (Math.floor(Date.now() / 1000) + 3600) + '&expires_in=3600&refresh_token=' + rt + '&token_type=bearer&type=recovery' };
};
// Garmin nights as the ironclad-garmin function returns them: 20 normal nights, then a rough last night
const lday = (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const garminDays = () => {
  const out = [];
  for (let i = 20; i >= 1; i--) out.push({ d: lday(Date.now() - i * 86400000), sleep: 7.5, hrv: 55, rhr: 50 });
  // noNight: the watch hasn't synced last night yet — today's record only has steps so far
  out.push(MOCK.garmin.noNight ? { d: lday(Date.now()), steps: 800 } : { d: lday(Date.now()), sleep: 5.5, sleepScore: 48, hrv: 44, rhr: 57 });
  return out;
};
mockReset();
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' };
const mock = http.createServer((req, res) => {
  if (MOCK.offline) { req.socket.destroy(); return; }
  const send = (code, obj) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, CORS)); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://mock');
    MOCK.calls.push({ method: req.method, path: u.pathname, query: u.search, apikey: req.headers.apikey, auth: req.headers.authorization || '' });
    if (req.headers.apikey !== 'test-key') return send(401, { message: 'No API key found in request' });
    const body = raw ? JSON.parse(raw) : null;
    const issue = () => { const at = 'at-' + Math.random(), rt = 'rt-' + Math.random(); MOCK.tokens.add(at); MOCK.refreshTokens.add(rt); MOCK.pairs.set(at, rt); return { access_token: at, refresh_token: rt, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'user-1', email: 'me@example.com' } }; };
    if (u.pathname === '/auth/v1/token' && u.searchParams.get('grant_type') === 'password') {
      if (body.email === 'me@example.com' && body.password === MOCK.password) return send(200, issue());
      return send(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
    }
    if (u.pathname === '/auth/v1/recover' && req.method === 'POST') {
      if (MOCK.emailLimit) return send(429, { code: 429, error_code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' });
      MOCK.recovers.push({ email: body && body.email, redirect: u.searchParams.get('redirect_to') });
      return send(200, {});
    }
    if (u.pathname === '/auth/v1/user' && req.method === 'PUT') {
      const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!MOCK.tokens.has(tok)) return send(401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT: unable to parse or verify signature, token has invalid claims: token is expired' });
      const pw = (body && body.password) || '';
      if (pw.length < 6) return send(422, { code: 422, error_code: 'weak_password', msg: 'Password should be at least 6 characters.' });
      if (pw === MOCK.password) return send(422, { code: 422, error_code: 'same_password', msg: 'New password should be different from the old password.' });
      MOCK.password = pw;
      // Like Supabase: a new password signs every other sign-in out
      const keep = MOCK.pairs.get(tok);
      MOCK.refreshTokens = new Set(keep && MOCK.refreshTokens.has(keep) ? [keep] : []);
      return send(200, { id: 'user-1', email: 'me@example.com' });
    }
    if (u.pathname === '/auth/v1/token' && u.searchParams.get('grant_type') === 'refresh_token') {
      if (!MOCK.refreshTokens.has(body.refresh_token)) return send(400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' });
      MOCK.refreshTokens.delete(body.refresh_token); MOCK.refreshes++;
      const r = issue(); delete r.user; return send(200, r);
    }
    if (u.pathname === '/auth/v1/logout') return send(204);
    if (u.pathname === '/functions/v1/ironclad-garmin') {
      const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!MOCK.tokens.has(tok)) return send(401, { error: 'Sign in again' });
      MOCK.garminCalls.push(body.action); MOCK.garminBodies.push(body);
      if (body.action === 'link') {
        if (body.apiKey !== 'iv-good-key') return send(400, { error: "intervals.icu didn't accept that API key and athlete ID" });
        Object.assign(MOCK.garmin, { linked: true, key: body.apiKey, revoked: false });
        return send(200, { ok: true, linked: true, athlete: body.athleteId || '0', days: garminDays() });
      }
      if (body.action === 'unlink') { Object.assign(MOCK.garmin, { linked: false, key: null }); return send(200, { ok: true, linked: false }); }
      if (!MOCK.garmin.linked) return send(200, { ok: true, linked: false });
      if (MOCK.garmin.revoked) return send(409, { linked: true, error: 'intervals.icu no longer accepts the saved key — connect again in Settings' });
      return send(200, { ok: true, linked: true, athlete: 'i42', days: garminDays() });
    }
    if (u.pathname === '/rest/v1/ironclad_sync') {
      const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!MOCK.tokens.has(tok)) return send(401, { code: 'PGRST301', message: 'JWT expired' });
      const sel = (row) => { const out = {}; (u.searchParams.get('select') || 'rev').split(',').forEach(c => { out[c] = row[c]; }); return out; };
      if (req.method === 'GET') return send(200, MOCK.sync ? [sel(MOCK.sync)] : []);
      if (req.method === 'POST' || req.method === 'PATCH') {
        // a test can make "another copy" write first, right before this one lands
        if (MOCK.beforeSyncWrite) { const f = MOCK.beforeSyncWrite; MOCK.beforeSyncWrite = null; f(); }
        if (MOCK.syncLimit) return send(400, { code: 'P0001', message: 'IronClad sync limit reached (300 changes an hour)' });
        if (!body || typeof body.data !== 'object' || Array.isArray(body.data) || !body.app_version) return send(400, { code: '23514', message: 'bad row' });
        if (req.method === 'POST') {
          if (MOCK.sync) return send(409, { code: '23505', message: 'duplicate key value violates unique constraint "ironclad_sync_pkey"' });
          MOCK.sync = { rev: 1, data: body.data, device: body.device, app_version: body.app_version }; MOCK.syncWrites++;
          return send(201, [sel(MOCK.sync)]);
        }
        if (u.searchParams.get('user_id') !== 'eq.user-1' || !MOCK.sync || u.searchParams.get('rev') !== 'eq.' + MOCK.sync.rev) return send(200, []);
        MOCK.sync = { rev: MOCK.sync.rev + 1, data: body.data, device: body.device, app_version: body.app_version }; MOCK.syncWrites++;
        return send(200, [sel(MOCK.sync)]);
      }
    }
    if (u.pathname === '/rest/v1/ironclad_backups') {
      const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!MOCK.tokens.has(tok)) return send(401, { code: 'PGRST301', message: 'JWT expired' });
      if (MOCK.expireNext) { MOCK.expireNext = false; MOCK.tokens.delete(tok); return send(401, { code: 'PGRST301', message: 'JWT expired' }); }
      if (req.method === 'POST') { MOCK.rows.push(Object.assign({ id: MOCK.nextId++, created_at: new Date().toISOString() }, body)); return send(201); }
      if (req.method === 'GET') {
        const id = u.searchParams.get('id');
        if (id) { const r = MOCK.rows.find(x => 'eq.' + x.id === id); return send(200, r ? [{ data: r.data }] : []); }
        return send(200, MOCK.rows.slice().reverse().map(({ data, data_hash, ...meta }) => meta));
      }
    }
    send(404, { message: 'not found' });
  });
});

let passed = 0, failed = 0;
const results = [];
async function test(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return; // ONLY=sync npm test runs just those
  try { await fn(); passed++; results.push('PASS ' + name); }
  catch (e) { failed++; results.push('FAIL ' + name + '\n     ' + (e && e.message || e).split('\n')[0]); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${server.address().port}/`;
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const CLOUD_BASE = `http://127.0.0.1:${mock.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const SHORT = pkg.version.split('.').slice(0, 2).join('.');

  // Fresh iPhone-sized context per test group so storage never leaks between tests.
  const fresh = async (seed, opts = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] });
    if (opts.cloud) await ctx.addInitScript(`window.__IC_CLOUD__ = { url: ${JSON.stringify(CLOUD_BASE)}, key: 'test-key' };`);
    if (opts.clock) await ctx.clock.install(); // time runs as normal, and page.clock.fastForward can skip ahead
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE, { waitUntil: 'networkidle' });
    if (seed) { await page.evaluate(seed); await page.reload({ waitUntil: 'networkidle' }); }
    await page.waitForSelector('.tabs');
    return { ctx, page, errors };
  };
  const text = (page) => page.evaluate(() => document.body.innerText);
  const tab = async (page, name) => { await page.locator('.tab', { hasText: name }).click(); await page.waitForTimeout(250); };
  const openDay = async (page, name) => { await page.locator('.card h3', { hasText: name }).first().click(); await page.waitForSelector('.ss-label'); };
  const back = async (page) => { await page.locator('button', { hasText: 'Back' }).first().click(); await page.waitForSelector('.tabs'); };
  // Fill and log one set in the currently open exercise (kg 40 if there's a kg box, reps 10)
  const logOpenSet = async (page, idx = 0) => {
    const row = page.locator('.log-area .set-row').nth(idx);
    const inputs = row.locator('input');
    const n = await inputs.count();
    for (let i = 0; i < n; i++) await inputs.nth(i).fill(n > 1 && i === 0 ? '40' : '10');
    if (await row.locator('select').count()) await row.locator('select').selectOption('M');
    await row.locator('button', { hasText: 'Log' }).click();
  };
  // First superset (rest > 0, 2+ exercises) of Full Body A at 45 min
  const firstSuperset = (page) => page.evaluate(() => { const d = trimDay(getProgramDays(ld('phase', 1))[0], 'm45'); const ss = d.supersets.find(s => s.rest > 0 && s.exercises.length > 1); return { a: exMap[ss.exercises[0].eid].n, b: exMap[ss.exercises[1].eid].n, rest: ss.rest }; });

  // ---------------- installable app / offline ----------------
  await test('built page is pre-compiled (no in-browser Babel, React served locally)', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert(!/babel/i.test(html.split('<script>')[0]) && !html.includes('text/babel'), 'Babel still referenced');
    assert(!html.includes('unpkg.com'), 'still loads from unpkg CDN');
    assert(html.includes('vendor/react.production.min.js'), 'React not served locally');
    assert(!html.includes('__VERSION'), 'unreplaced version placeholder');
  });

  await test('manifest, home-screen icon and launch screens are all served', async () => {
    const { ctx, page } = await fresh();
    const info = await page.evaluate(async () => {
      const m = document.querySelector('link[rel="manifest"]');
      const man = await (await fetch(m.href)).json();
      const icon = await fetch(document.querySelector('link[rel="apple-touch-icon"]').href);
      const splashes = [...document.querySelectorAll('link[rel="apple-touch-startup-image"]')];
      const statuses = await Promise.all(splashes.map(l => fetch(l.href).then(r => r.status)));
      return { name: man.name, display: man.display, icons: man.icons.length, iconStatus: icon.status, iconType: icon.headers.get('content-type'), splashCount: splashes.length, splashBad: statuses.filter(s => s !== 200).length };
    });
    assert(info.name === 'IronClad Pro' && info.display === 'standalone', 'manifest name/display wrong: ' + JSON.stringify(info));
    assert(info.icons >= 3, 'manifest icons missing');
    assert(info.iconStatus === 200 && info.iconType === 'image/png', 'apple-touch-icon not served');
    assert(info.splashCount >= 10 && info.splashBad === 0, `launch screens: ${info.splashCount} links, ${info.splashBad} broken`);
    await ctx.close();
  });

  await test('service worker installs and the app opens with NO connection', async () => {
    const { ctx, page } = await fresh();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'networkidle' }); // now controlled by the service worker
    assert(await page.evaluate(() => !!navigator.serviceWorker.controller), 'service worker not controlling the page');
    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.tabs', { timeout: 8000 });
    assert((await text(page)).includes('Workout'), 'offline relaunch did not render the app');
    await openDay(page, 'Full Body A'); // and a workout still opens offline
    await ctx.close();
  });

  await test('shows an "Updated" toast once after a new version lands', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_appVersion', '0.0.1')); // pretend an older version ran before
    assert((await text(page)).includes('Updated to v' + SHORT), 'no update toast');
    await ctx.close();
  });

  // ---------------- every session is full-body ----------------
  await test('every day x phase x session length trains all 9 muscle groups', async () => {
    const { ctx, page } = await fresh();
    const out = await page.evaluate(() => {
      const bad = [];
      for (const ph of [1, 2, 3, 4]) for (const mode of ['m35', 'm45', 'full']) for (const raw of getProgramDays(ph)) {
        const d = trimDay(raw, mode); const c = sessionCoverage(d);
        const needDirect = mode === 'm35' ? ['Quads', 'Hamstrings', 'Glutes', 'Calves', 'Chest', 'Back', 'Core'] : MUSCLE_GROUPS;
        const missDirect = needDirect.filter(g => !c.direct.includes(g));
        const missAny = MUSCLE_GROUPS.filter(g => !c.any.includes(g));
        if (missDirect.length || missAny.length) bad.push(`P${ph} ${mode} ${raw.name}: direct-missing ${missDirect} any-missing ${missAny}`);
      }
      return bad;
    });
    assert(out.length === 0, out.slice(0, 4).join(' | '));
    await ctx.close();
  });

  await test('session lengths trim progressively and fit their time budgets', async () => {
    const { ctx, page } = await fresh();
    const out = await page.evaluate(() => {
      const bad = []; const B = { m35: [28, 36], m45: [38, 46], full: [50, 65] };
      for (const ph of [1, 2, 3, 4]) for (const raw of getProgramDays(ph)) {
        const n = {}; for (const m of ['m35', 'm45', 'full']) { const d = trimDay(raw, m); n[m] = d.supersets.reduce((a, s) => a + s.exercises.length, 0); const t = estDayMinutes(d); if (t < B[m][0] || t > B[m][1]) bad.push(`P${ph} ${raw.name} ${m} ~${t}m`); }
        if (!(n.m35 < n.m45 && n.m45 < n.full)) bad.push(`P${ph} ${raw.name} counts ${JSON.stringify(n)}`);
      }
      return bad;
    });
    assert(out.length === 0, out.slice(0, 4).join(' | '));
    await ctx.close();
  });

  await test('day screen shows all 9 muscle groups worked', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Full Body B');
    const lit = await page.locator('.mchip.on').count();
    assert(lit === 9, `expected 9 lit muscle chips at 45 min, got ${lit}`);
    await ctx.close();
  });

  // ---------------- optional sessions ----------------
  await test('Core, Plyo and Band add-ons are listed and open', async () => {
    const { ctx, page, errors } = await fresh();
    for (const name of ['Core Focus', 'Plyo Power', 'Band Full Body']) { await openDay(page, name); await back(page); }
    assert(errors.length === 0, errors[0]);
    await ctx.close();
  });

  await test('Plyo warns to skip jumps when the knee check-in is 3+/5', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Plyo Power');
    const knee = page.locator('.pain-row').first().locator('.pain-dot');
    await knee.nth(3).click();
    assert((await text(page)).includes('skip the jumps today'), 'no warning at knee 3/5');
    await knee.nth(1).click();
    assert(!(await text(page)).includes('skip the jumps today'), 'warning shown at knee 1/5');
    await ctx.close();
  });

  await test('Band session: every exercise is band/bodyweight; tension logs and shows in the summary', async () => {
    const { ctx, page } = await fresh();
    const eqs = await page.evaluate(() => [1, 2, 3, 4].flatMap(ph => getBandDay(ph).supersets.flatMap(s => s.exercises.map(e => exMap[e.eid].eq))));
    assert(eqs.every(e => ['Band', 'Bodyweight', 'Wall', 'Towel Roll', 'Step'].includes(e)), 'band session needs other equipment: ' + [...new Set(eqs)]);
    await openDay(page, 'Band Full Body');
    const bandName = await page.evaluate(() => { const d = getBandDay(ld('phase', 1)); const e = d.supersets.slice(1).flatMap(s => s.exercises).find(x => exMap[x.eid].eq === 'Band'); return exMap[e.eid].n; });
    const row = page.locator('.ex-row', { hasText: bandName }).first();
    await row.click();
    const setRow = page.locator('.log-area .set-row').first();
    await setRow.locator('select').selectOption('M');
    await setRow.locator('input').last().fill('12');
    await setRow.locator('button', { hasText: 'Log' }).click();
    if (await page.locator('.rest-overlay').count()) await page.locator('.rest-overlay .rest-btn', { hasText: 'Skip' }).click();
    await page.waitForTimeout(300); // logging moves on to the next exercise, which collapses this row
    const summary = await page.locator('.ex-row', { hasText: bandName }).first().innerText();
    assert(summary.includes('Medium 12'), 'collapsed summary missing tension: ' + summary.replace(/\s+/g, ' '));
    await ctx.close();
  });

  // ---------------- core workout flow regressions ----------------
  await test('supersets run in rounds (A1 -> B1 -> rest) and the rest timer counts down', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Full Body A');
    const ss = await firstSuperset(page);
    await page.locator('.ex-row', { hasText: ss.a }).first().click();
    await logOpenSet(page);
    await page.waitForTimeout(500);
    assert(await page.locator('.rest-overlay').count() === 0, 'rested between A1 and B1');
    assert((await page.locator('.log-area').first().innerText()).includes(ss.b), 'did not move on to the second exercise of the superset');
    await logOpenSet(page);
    await page.waitForSelector('.rest-overlay');
    const a = parseInt(await page.locator('.rest-overlay .big').innerText());
    assert(Math.abs(a - ss.rest) <= 1, `rest ${a}s, block says ${ss.rest}s`);
    await page.waitForTimeout(3200);
    const b = parseInt(await page.locator('.rest-overlay .big').innerText());
    assert(b <= a - 2, `rest timer did not count down (${a} -> ${b})`);
    await page.locator('.rest-overlay .rest-btn', { hasText: 'Skip' }).click();
    assert((await page.locator('.log-area').first().innerText()).includes(ss.a), 'round 2 should start back on the first exercise');
    await ctx.close();
  });

  await test('New Week clears the plan and every add-on board', async () => {
    const { ctx, page } = await fresh(() => {
      localStorage.setItem('ic17_dayLog_FullBodyA_p1', JSON.stringify({ trapbar: [{ w: '60', r: '10', done: true }] }));
      localStorage.setItem('ic17_dayLog_PlyoPower_pplyo', JSON.stringify({ x: [{ r: '5', done: true }] }));
      localStorage.setItem('ic17_dayLog_BandFullBody_pband', JSON.stringify({ x: [{ r: '5', done: true }] }));
      localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body A', phase: 1, date: '2026-01-01', volume: 1, calories: 1, pct: 100 }]));
    });
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'New Week' }).click();
    await page.waitForSelector('.tabs');
    await page.waitForTimeout(400);
    const left = await page.evaluate(() => ['FullBodyA_p1', 'PlyoPower_pplyo', 'BandFullBody_pband'].filter(k => localStorage.getItem('ic17_dayLog_' + k)));
    assert(left.length === 0, 'not cleared: ' + left);
    assert(await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history')).length === 1), 'history was wiped');
    await ctx.close();
  });

  await test('Copy Backup then Paste Backup restores data on a wiped device', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body A', phase: 1, date: '2026-02-02', volume: 5, calories: 5, pct: 100 }])));
    await tab(page, 'Settings');
    await page.locator('button', { hasText: 'Copy Backup' }).click();
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    assert(clip.includes('ic17_history'), 'clipboard backup missing data');
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'networkidle' });
    await tab(page, 'Settings');
    await page.locator('button', { hasText: 'Paste Backup' }).click();
    await page.locator('textarea').fill(clip);
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'Restore From Paste' }).click();
    await page.waitForTimeout(1500);
    await page.waitForSelector('.tabs');
    const h = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history') || '[]'));
    assert(h.length === 1 && h[0].date === '2026-02-02', 'restore failed: ' + JSON.stringify(h));
    await ctx.close();
  });

  await test('every tab renders without errors on a fresh install', async () => {
    const { ctx, page, errors } = await fresh();
    for (const t of ['Progress', 'Library', 'Settings', 'Workout']) await tab(page, t);
    assert(errors.length === 0, errors[0]);
    assert((await text(page)).includes('v' + SHORT), 'version not shown');
    await ctx.close();
  });

  // ---------------- review fixes ----------------
  await test('logging set 2 before set 1 no longer breaks the app, and old broken logs heal', async () => {
    const { ctx, page, errors } = await fresh();
    await openDay(page, 'Full Body A');
    const name = await page.evaluate(() => { const d = trimDay(getProgramDays(ld('phase', 1))[0], ld('sessionLen', 'm45')); return exMap[d.supersets.find(s => s.rest > 0).exercises.find(e => exMap[e.eid].t === 'w').eid].n; });
    await page.locator('.ex-row', { hasText: name }).first().click();
    const second = page.locator('.log-area .set-row').nth(1);
    await second.locator('input').nth(0).fill('50'); await second.locator('input').nth(1).fill('8');
    await second.locator('button', { hasText: 'Log' }).click();
    if (await page.locator('.rest-overlay').count()) await page.locator('.rest-overlay .rest-btn', { hasText: 'Skip' }).click();
    const holes = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('ic17_dayLog_FullBodyA_p1') || '{}')).some(a => a.some(x => !x)));
    assert(!holes, 'set list saved with gaps');
    // a log saved by an older build with a gap in it
    await page.evaluate(() => localStorage.setItem('ic17_dayLog_FullBodyA_p1', JSON.stringify({ trapbar: [null, { w: '60', r: '10', done: true }] })));
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('.tabs');
    await openDay(page, 'Full Body A');
    assert(errors.length === 0, errors[0]);
    await ctx.close();
  });

  await test('a crash shows a recovery screen (not a blank page)', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.evaluate(() => localStorage.setItem('ic17_weekDone', 'null'));
    await page.reload({ waitUntil: 'networkidle' });
    const t = await text(page);
    assert(t.includes('Something went wrong') && t.includes('Copy Backup') && t.includes('Try Again'), 'no recovery screen: ' + t.slice(0, 80));
    await ctx.close();
  });

  await test('restore refuses a malformed backup and changes nothing', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body A', phase: 1, date: '2026-03-01', pct: 100 }])));
    let dialogs = 0; page.on('dialog', d => { dialogs++; d.dismiss(); });
    await tab(page, 'Settings');
    await page.locator('button', { hasText: 'Paste Backup' }).click();
    await page.locator('textarea').fill(JSON.stringify({ ic17_history: '{}' }));
    await page.locator('button', { hasText: 'Restore From Paste' }).click();
    await page.waitForTimeout(300);
    assert((await text(page)).includes('should be a list'), 'no validation message');
    assert(dialogs === 0, 'asked to confirm an invalid backup');
    assert(await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history')).length === 1), 'data changed');
    await ctx.close();
  });

  await test('restore compares backup vs phone, warns about newer data, and can be undone', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body B', phase: 1, date: '2026-03-10', pct: 100 }])));
    await tab(page, 'Settings');
    await page.locator('button', { hasText: 'Paste Backup' }).click();
    await page.locator('textarea').fill(JSON.stringify({ ic17_history: JSON.stringify([{ day: 'Full Body A', phase: 1, date: '2026-02-01', pct: 100 }, { day: 'Full Body C', phase: 1, date: '2026-01-20', pct: 100 }]) }));
    let msg = '';
    page.once('dialog', d => { msg = d.message(); d.accept(); });
    await page.locator('button', { hasText: 'Restore From Paste' }).click();
    await page.waitForTimeout(1500); await page.waitForSelector('.tabs');
    assert(msg.includes('Backup: 2 workouts') && msg.includes('This phone: 1 workout') && msg.includes('NEWER'), 'confirm message: ' + msg);
    assert(await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history')).length === 2), 'restore not applied');
    await tab(page, 'Settings');
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'Undo Last Restore' }).click();
    await page.waitForTimeout(1500); await page.waitForSelector('.tabs');
    const h = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history')));
    assert(h.length === 1 && h[0].date === '2026-03-10', 'undo did not bring the phone data back');
    await ctx.close();
  });

  await test('first launch offers to restore a backup; "starting fresh" hides it for good', async () => {
    const { ctx, page } = await fresh();
    assert((await text(page)).includes('Moving from another copy'), 'no first-run restore card');
    await page.locator('button', { hasText: "I'm starting fresh" }).click();
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('.tabs');
    assert(!(await text(page)).includes('Moving from another copy'), 'card came back');
    await ctx.close();
    const seeded = await fresh(() => localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body A', phase: 1, date: '2026-03-01', pct: 100 }])));
    assert(!(await text(seeded.page)).includes('Moving from another copy'), 'card shown to an existing user');
    await seeded.ctx.close();
  });

  await test('timed exercises in minutes show minutes ("3 min easy" = Start 3:00)', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Full Body A');
    await page.locator('.ex-row', { hasText: 'Rowing Machine' }).first().click();
    const t = await page.locator('.log-area .cd-timer').first().innerText();
    assert(t.includes('3:00'), 'timer shows: ' + t);
    await ctx.close();
  });

  await test('Plyo also warns when calf tightness is 3+/5', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Plyo Power');
    await page.locator('.pain-row').nth(1).locator('.pain-dot').nth(3).click();
    assert((await text(page)).includes('Calf tightness 3/5'), 'no calf warning');
    await ctx.close();
  });

  await test('weak signal: once installed the app opens instantly even if the network stalls', async () => {
    const { ctx, page } = await fresh();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'networkidle' });
    NET.slow = true;
    const t0 = Date.now();
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('.tabs', { timeout: 15000 });
    const ms = Date.now() - t0;
    NET.slow = false;
    assert(ms < 4000, `took ${ms}ms with a stalled network`);
    await ctx.close();
  });

  // ---- app updates ----
  const swAs = (tag) => fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8').replace(/const CACHE = '([^']+)'/, "const CACHE = '$1-" + tag + "'");
  const until = async (fn, msg, ms = 15000) => { const t0 = Date.now(); while (!(await fn().catch(() => false))) { if (Date.now() - t0 > ms) throw new Error('timed out: ' + msg); await new Promise(r => setTimeout(r, 100)); } };
  const reloaded = (page) => until(() => page.evaluate(() => window.__mark !== 1), 'the app did not reload into the new version');
  const running = (page, tag) => page.evaluate((tag) => caches.keys().then(k => k.some(x => x.endsWith('-' + tag))), tag);
  const reopen = (page) => page.evaluate(() => { // the app goes to the background and is opened again
    const set = (v) => { Object.defineProperty(document, 'visibilityState', { value: v, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); };
    set('hidden'); set('visible');
  });

  await test('a new version is put in place by itself when the app is opened — never mid-workout; otherwise the next time it is opened', async () => {
    const { ctx, page, errors } = await fresh();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'networkidle' });
    try {
      // Just opened: it reloads into the new version without asking
      await page.evaluate(() => { window.__mark = 1; });
      NET.override['/sw.js'] = swAs('next1');
      await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
      await reloaded(page);
      await page.waitForSelector('.tabs');
      assert(await running(page, 'next1'), 'the new version is not the one running');
      assert(!(await page.locator('.update-pill').count()), 'still offering an update after putting it in place');
      // Mid-workout: nothing happens, even when the app has just been brought back to the front
      await page.evaluate(() => { window.__icShownAt = Date.now() - 60000; });
      await openDay(page, 'Core Focus');
      await page.evaluate(() => { window.__mark = 1; });
      NET.override['/sw.js'] = swAs('next2');
      await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
      await until(() => page.evaluate(() => window.__icUpdateReady === true), 'the second update did not arrive');
      await reopen(page);
      await page.waitForTimeout(4500); // longer than the new version waits for an answer before reloading an old copy
      assert(await page.evaluate(() => window.__mark === 1), 'reloaded in the middle of a workout');
      // Open a while by the time the workout closes: it offers the update and waits
      await page.evaluate(() => { window.__icShownAt = Date.now() - 60000; });
      await back(page);
      await page.waitForSelector('.update-pill');
      await page.waitForTimeout(1200);
      assert(await page.evaluate(() => window.__mark === 1), 'reloaded as the workout closed');
      // The next time the app is opened, it lands
      await reopen(page);
      await reloaded(page);
      await page.waitForSelector('.tabs');
      assert(await running(page, 'next2'), 'the second update is not the one running');
      // Typing holds it as well
      await tab(page, 'Settings');
      await page.locator('input').first().focus();
      await page.evaluate(() => { window.__mark = 1; });
      NET.override['/sw.js'] = swAs('next3');
      await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
      await until(() => page.evaluate(() => window.__icUpdateReady === true), 'the third update did not arrive');
      await page.waitForTimeout(1200);
      assert(await page.evaluate(() => window.__mark === 1), 'reloaded while typing');
      await page.evaluate(() => document.activeElement.blur());
      await reloaded(page);
      assert(await running(page, 'next3'), 'the third update is not the one running');
    } finally { delete NET.override['/sw.js']; }
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('a copy from before v21.1 (it only offered a button) is reloaded into the new version by the new version itself', async () => {
    const { ctx, page, errors } = await fresh();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'networkidle' });
    // Like an old copy: it doesn't answer the new version's hello, and was opened a while ago
    await page.evaluate(() => { navigator.serviceWorker.onmessage = null; window.__icShownAt = 0; window.__mark = 1; });
    try {
      NET.override['/sw.js'] = swAs('old');
      await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
      await reloaded(page);
      await page.waitForSelector('.tabs');
      assert(await running(page, 'old'), 'not reloaded into the new version');
    } finally { delete NET.override['/sw.js']; }
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('finished sessions record the training phase (for Plyo/Band history)', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_phase', '2'));
    await openDay(page, 'Core Focus');
    await page.locator('button', { hasText: 'Save Workout' }).click();
    await page.waitForTimeout(400);
    const rec = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history'))[0]);
    assert(rec && rec.trainPhase === 2 && rec.phase === 'core', 'record: ' + JSON.stringify(rec));
    await ctx.close();
  });

  await test('optional sessions fit an add-on slot (Core ~35, Plyo and Band under 40 min)', async () => {
    const { ctx, page } = await fresh();
    const t = await page.evaluate(() => [1, 2, 3, 4].flatMap(ph => [['core', estDayMinutes(getCoreDay())], ['plyo', estDayMinutes(getPlyoDay(ph))], ['band', estDayMinutes(getBandDay(ph))]]));
    const bad = t.filter(([, m]) => m > 40 || m < 22);
    assert(bad.length === 0, 'out of range: ' + JSON.stringify(bad));
    await ctx.close();
  });

  await test('rest setting really scales the rest timer and the block header ("Longer" = 1.5x)', async () => {
    const { ctx, page } = await fresh();
    await tab(page, 'Settings');
    await page.locator('button', { hasText: 'Longer' }).click();
    await tab(page, 'Workout');
    await openDay(page, 'Full Body A');
    const ss = await firstSuperset(page);
    const want = Math.round(ss.rest * 1.5);
    assert((await text(page)).includes('Rest: ' + want + 's'), 'block header not scaled');
    await page.locator('.ex-row', { hasText: ss.a }).first().click();
    await logOpenSet(page); await page.waitForTimeout(300); await logOpenSet(page);
    await page.waitForSelector('.rest-overlay');
    const shown = parseInt(await page.locator('.rest-overlay .big').innerText());
    assert(Math.abs(shown - want) <= 1, `rest ${shown}s, expected ~${want}s`);
    await ctx.close();
  });

  // ---------------- release-review fixes ----------------
  await test('swaps: no duplicate rows from old swaps, swapping back really undoes, deleted targets fall back', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_swaps', JSON.stringify({ tke: 'shortarcext', calfstand: 'custom_gone' })));
    await openDay(page, 'Full Body A');
    const names = await page.locator('.ex-row .ex-name').allInnerTexts();
    assert(names.filter(n => n.includes('Short-Arc')).length <= 1, 'duplicate Short-Arc rows: ' + names.join(','));
    assert(names.some(n => n.includes('Terminal Knee')), 'swap onto an exercise already in the day should be ignored');
    assert(names.some(n => n.includes('Standing Calf')), 'swap to a missing exercise should fall back to the original');
    // swap Rope Pushdown -> something else, then back
    await page.locator('.ex-row', { hasText: 'Rope Pushdown' }).first().click();
    await page.locator('button', { hasText: 'Swap' }).first().click();
    const opt = page.locator('div[style*="cursor: pointer"]', { hasText: 'Overhead Tricep Extension' }).first();
    await opt.click(); await page.waitForTimeout(200);
    assert((await page.locator('.ex-row .ex-name').allInnerTexts()).some(n => n.includes('Overhead Tricep')), 'swap did not apply');
    // the row stays open after a swap, so its Swap button is right there
    await page.locator('button', { hasText: 'Swap' }).first().click();
    await page.locator('div', { hasText: /^↺ Back to Rope Pushdown$/ }).first().click();
    await page.waitForTimeout(200);
    assert((await page.locator('.ex-row .ex-name').allInnerTexts()).some(n => n.includes('Rope Pushdown')), 'swap back did not restore');
    const sw = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_swaps')));
    assert(!('ropepush' in sw) && !('ohext' in sw), 'swap map not cleaned: ' + JSON.stringify(sw));
    await ctx.close();
  });

  await test('Rest ON/OFF mid-workout keeps you in the workout and the session clock running', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Full Body A');
    await page.waitForTimeout(2200);
    await page.locator('button', { hasText: 'Rest: ON' }).click();
    await page.waitForTimeout(400);
    assert(await page.locator('button', { hasText: 'Rest: OFF' }).count() === 1, 'toggle did not flip');
    const clock = await page.locator('.session-timer').innerText();
    assert(clock !== '0:00' && (await text(page)).includes('Pre-Workout Check-In'), 'left the workout / clock reset: ' + clock);
    await ctx.close();
  });

  await test('progress never shows over 100% (old boards, sets lowered below logged)', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17_dayLog_FullBodyA_p1', JSON.stringify({ kneetowall: [1, 2, 3, 4].map(() => ({ w: '', r: '10', done: true })) })));
    const pctText = await page.locator('.card', { has: page.locator('h3', { hasText: 'Full Body A' }) }).innerText();
    const m = pctText.match(/(\d+)%/);
    assert(!m || parseInt(m[1]) <= 100, 'day card shows ' + (m && m[0]));
    await openDay(page, 'Full Body A');
    const row = await page.locator('.ex-row', { hasText: 'Knee-to-Wall' }).first().innerText();
    assert(!/\d{3}%/.test(row) && row.includes('✓'), 'row: ' + row.replace(/\s+/g, ' '));
    await ctx.close();
  });

  await test('loaded step-ups/heel drops/carries have a kg box; KB EMOM gets a countdown', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Full Body B');
    await page.locator('.ex-row', { hasText: 'Low Box Step-Up' }).first().click();
    assert(await page.locator('.log-area input[placeholder="kg"]').count() > 0, 'step-up has no kg box');
    await back(page);
    await openDay(page, 'Full Body C');
    await page.locator('.ex-row', { hasText: 'Kettlebell Swing' }).first().click();
    const t = await page.locator('.log-area').first().innerText();
    assert(/Start [23]:00/.test(t), 'KB EMOM has no countdown: ' + t.replace(/\s+/g, ' ').slice(0, 120));
    await ctx.close();
  });

  await test('backups from older versions (text numbers, measurement lists) restore and are normalised', async () => {
    const { ctx, page } = await fresh();
    await tab(page, 'Settings');
    await page.locator('button', { hasText: 'Paste Backup' }).click();
    await page.locator('textarea').fill(JSON.stringify({ ic17_bodyweight: '"82.5"', ic17_measurements: JSON.stringify([{ date: '2025-01-01', waist: 90 }]), ic17_history: '[]' }));
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'Restore From Paste' }).click();
    await page.waitForTimeout(1500); await page.waitForSelector('.tabs');
    const bw = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_bodyweight')));
    assert(bw === 82.5, 'bodyweight not restored as a number: ' + JSON.stringify(bw));
    await ctx.close();
  });

  await test('restore undo expires once you train again; the crash screen has no one-tap wipe', async () => {
    const { ctx, page } = await fresh(() => localStorage.setItem('ic17__preRestore', JSON.stringify({ at: 'x', prev: { ic17_history: null } })));
    await openDay(page, 'Core Focus');
    await page.locator('button', { hasText: 'Save Workout' }).click();
    await page.waitForTimeout(400);
    assert(await page.evaluate(() => localStorage.getItem('ic17__preRestore') === null), 'snapshot survived a new workout');
    await page.evaluate(() => { localStorage.setItem('ic17__preRestore', JSON.stringify({ at: 'x', prev: {} })); localStorage.setItem('ic17_weekDone', 'null'); });
    await page.reload({ waitUntil: 'networkidle' });
    const t = await text(page);
    assert(t.includes('Something went wrong') && !t.includes('Undo Last Restore'), 'crash screen offers undo');
    await ctx.close();
  });

  await test('Progress: recent lifts lead 1RM trends; weekly volume counts sets actually done', async () => {
    const { ctx, page } = await fresh(() => {
      const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
      const old = Array.from({ length: 30 }, (_, i) => ({ date: '2025-0' + (1 + (i % 9)) + '-1' + (i % 9), e1rm: 60 + i, w: 50, r: 5 }));
      const log = {}; ['bbench', 'nordicham', 'johnsoncalf', 'cablefly', 'skierswing', 'farmerwalk', 'tbarrow', 'dbohp'].forEach(k => { log[k] = old; });
      log.revlunge = [{ date: d(9), e1rm: 50, w: 20, r: 10 }, { date: d(2), e1rm: 54, w: 22, r: 10 }];
      localStorage.setItem('ic17_e1rmLog', JSON.stringify(log));
      localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body A', phase: 1, trainPhase: 1, date: d(1), pct: 60, doneSets: { latraise: 3 } }]));
    });
    await tab(page, 'Progress');
    const t = await text(page);
    assert(t.includes('Reverse Lunge'), 'current lift missing from 1RM trends');
    const vol = t.slice(t.indexOf('Muscle Group Volume'));
    assert(/Shoulders\s*3/.test(vol) && !/Glutes/.test(vol.split('Strength Progression')[0] || vol), 'volume not from logged sets: ' + vol.slice(0, 200).replace(/\s+/g, ' '));
    await ctx.close();
  });

  await test('service worker cache name carries a content hash (any change reaches phones)', async () => {
    const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
    assert(/const CACHE = 'ironclad-[\d.]+-[0-9a-f]{10}'/.test(sw), 'no content hash in cache name');
  });

  // ---------------- coach + workout flow ----------------
  const ago = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const sets3 = (w, reps) => reps.map(r => ({ w: String(w), r: String(r) }));
  const row = (page, name) => page.locator('.ex-row', { hasText: name }).first();
  const setRow = (page, i) => page.locator('.log-area .set-row').nth(i);
  const skipRest = async (page) => { if (await page.locator('.rest-overlay').count()) await page.locator('.rest-overlay .rest-btn', { hasText: 'Skip' }).click(); };

  await test('coach: more reps, then weight in your own jumps; double jump; resets after misses or a stall; new rep range', async () => {
    const { ctx, page } = await fresh();
    const r = await page.evaluate(() => {
      const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
      const set = (w, reps) => reps.map(x => ({ w: String(w), r: String(x) }));
      const T = (log, eid = 'dbbench', reps = '10-12', extra = {}) => { const t = coachTarget(eid, { reps }, { log, knee: { flag: 0 }, ...extra }); return t && { w: t.w, r: t.r, b: t.b, tag: t.tag }; };
      const one = (w, reps, n = 3) => [{ d: d(n), s: set(w, reps) }];
      return {
        reps: T({ dbbench: one(20, [11, 10, 10]) }),
        add: T({ dbbench: one(20, [12, 12, 12]) }),
        learned: T({ dbbench: [{ d: d(10), s: set(17.5, [12, 12, 12]) }, ...one(20, [12, 12, 12])] }),
        double: T({ dbbench: one(20, [14, 14, 14]) }),
        hold: T({ dbbench: one(20, [9, 8, 8]) }),
        reset: T({ dbbench: [{ d: d(6), s: set(20, [9, 9, 8]) }, ...one(20, [9, 8, 8])] }),
        stall: T({ dbbench: [{ d: d(9), s: set(20, [11, 11, 10]) }, { d: d(6), s: set(20, [11, 10, 10]) }, ...one(20, [11, 10, 10])] }),
        range: T({ trapbar: one(60, [12, 12, 12]) }, 'trapbar', '5-6'),
        todayOnly: T({ dbbench: [{ d: d(0), s: set(20, [12, 12, 12]) }] }),
        knee1: T({ trapbar: one(60, [12, 12, 12]) }, 'trapbar', '10-12', { knee: { flag: 1, why: 'Knee 3/5' } }),
        knee2: T({ trapbar: one(60, [12, 12, 12]) }, 'trapbar', '10-12', { knee: { flag: 2, why: 'Knee 3/5' } }),
        kneeNotLoading: T({ dbbench: one(20, [12, 12, 12]) }, 'dbbench', '10-12', { knee: { flag: 2, why: 'Knee 3/5' } }),
        kneeToday: T({ trapbar: one(60, [11, 11, 10]) }, 'trapbar', '10-12', { kneeToday: 3 }),
        lighter: T({ dbbench: one(20, [12, 12, 12]) }, 'dbbench', '10-12', { lighter: true }),
        band: T({ bandrow: [{ d: d(3), s: [{ b: 'M', r: '15' }, { b: 'M', r: '15' }] }] }, 'bandrow', '12-15'),
        timed: T({ plank: one(0, [40, 40]) }, 'plank', '40s'),
      };
    });
    const eq = (k, w, rr, tag) => assert(r[k] && r[k].w === w && r[k].r === rr && r[k].tag === tag, k + ' wrong: ' + JSON.stringify(r[k]));
    eq('reps', 20, 11, 'reps'); eq('add', 22, 10, 'add'); eq('learned', 22.5, 10, 'add'); eq('double', 24, 10, 'add');
    eq('hold', 20, 10, 'hold'); eq('reset', 18, 10, 'reset'); eq('stall', 18, 10, 'reset'); eq('range', 67.5, 5, 'start');
    eq('knee1', 60, 12, 'knee'); eq('knee2', 55, 10, 'knee'); eq('kneeNotLoading', 22, 10, 'add'); eq('kneeToday', 47.5, 11, 'knee'); eq('lighter', 20, 10, 'add');
    assert(r.todayOnly === null, "today's sets were used as last time");
    assert(r.band && r.band.b === 'H' && r.band.r === 12 && r.band.tag === 'add', 'band step-up wrong: ' + JSON.stringify(r.band));
    assert(r.timed === null, 'timed hold got a rep target');
    await ctx.close();
  });

  await test('one-tap logging: grey hints are the coach numbers, Log uses them, they never shift mid-workout, the next set follows your weight', async () => {
    const { ctx, page, errors } = await fresh(`localStorage.setItem('ic17_exLog', JSON.stringify({ dbbench: [{ d: '${ago(3)}', s: ${JSON.stringify(sets3(20, [12, 12, 12]))} }] }))`);
    await openDay(page, 'Full Body A');
    await row(page, 'Dumbbell Bench Press').click();
    assert((await page.locator('.coach-pill').innerText()).includes('22kg × 10'), 'coach pill: ' + await page.locator('.coach-pill').innerText());
    assert((await page.locator('.coach-why').innerText()).includes('+2kg'), 'no reason shown');
    const kgIn = setRow(page, 0).locator('input[aria-label="kg"]'), repIn = setRow(page, 0).locator('input[aria-label="reps"]');
    assert(await kgIn.getAttribute('placeholder') === '22' && await repIn.getAttribute('placeholder') === '10', 'hints not the coach numbers');
    await kgIn.fill('21');
    await setRow(page, 0).locator('button', { hasText: 'Log' }).click();
    const logged = await page.evaluate(() => ({ board: JSON.parse(localStorage.getItem('ic17_dayLog_FullBodyA_p1')).dbbench[0], ex: JSON.parse(localStorage.getItem('ic17_exLog')).dbbench }));
    assert(logged.board.w === '21' && logged.board.r === '10' && logged.board.done, 'Log did not use the hint: ' + JSON.stringify(logged.board));
    assert(logged.ex.length === 2 && logged.ex[1].d === await page.evaluate(() => today()) && logged.ex[1].s[0].w === '21', 'set not recorded in exercise history as it was logged');
    await page.waitForSelector('.rest-overlay');
    assert((await page.locator('.rest-next').innerText()).includes('Trapbar Deadlift'), 'rest screen does not say what is next');
    await skipRest(page);
    await row(page, 'Dumbbell Bench Press').click();
    assert((await page.locator('.coach-pill').innerText()).includes('22kg × 10'), 'suggestion shifted mid-workout');
    assert(await setRow(page, 1).locator('input[aria-label="kg"]').getAttribute('placeholder') === '21', 'next set does not follow the weight used');
    await setRow(page, 0).locator('button', { hasText: 'Undo' }).click();
    assert(await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_exLog')).dbbench.length === 1), 'undo left the set in exercise history');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test("sets left on the board from an earlier day never count as today's session", async () => {
    const { ctx, page, errors } = await fresh(`
      localStorage.setItem('ic17_exLog', JSON.stringify({ dbbench: [{ d: '${ago(2)}', s: ${JSON.stringify(sets3(20, [12, 12, 12]))} }] }));
      localStorage.setItem('ic17_dayLog_FullBodyA_p1', JSON.stringify({ dbbench: [{ w: '20', r: '12', done: true }, { w: '20', r: '12', done: true }] }));`);
    await openDay(page, 'Full Body A');
    await row(page, 'Dumbbell Bench Press').click();
    await setRow(page, 2).locator('input[aria-label="kg"]').fill('22');
    await setRow(page, 2).locator('input[aria-label="reps"]').fill('10');
    await setRow(page, 2).locator('button', { hasText: 'Log' }).click();
    const ex = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_exLog')).dbbench);
    assert(ex.length === 2 && ex[1].s.length === 1 && ex[1].s[0].w === '22', "old board sets recorded as today's: " + JSON.stringify(ex));
    const board = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_dayLog_FullBodyA_p1')).dbbench);
    assert(board[2].at === await page.evaluate(() => today()) && !board[0].at, 'done day not stamped: ' + JSON.stringify(board));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('rest timer keeps real time when the phone locks, and shows the next set', async () => {
    const { ctx, page } = await fresh();
    await openDay(page, 'Full Body A');
    await row(page, 'Trapbar Deadlift').click();
    await logOpenSet(page);
    await logOpenSet(page);
    await page.waitForSelector('.rest-overlay');
    const before = parseInt(await page.locator('.rest-overlay .big').innerText());
    await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 30000; }); // 30s pass while the screen is off
    await page.waitForTimeout(600);
    const after = parseInt(await page.locator('.rest-overlay .big').innerText());
    assert(before >= 44 && after <= before - 29, `rest did not catch up: ${before} -> ${after}`);
    const nx = await page.locator('.rest-next').innerText();
    assert(nx.includes('Trapbar Deadlift') && nx.includes('Set 2 of 3'), 'up next wrong: ' + nx);
    await ctx.close();
  });

  await test('the session clock survives leaving the workout and a reload; a stale clock is ignored', async () => {
    const { ctx, page } = await fresh(() => {
      localStorage.setItem('ic17_dayLog_FullBodyA_p1', JSON.stringify({ rowing: [{ w: '', r: '', done: true }] }));
      localStorage.setItem('ic17_sessionClock', JSON.stringify({ FullBodyA_p1: Date.now() - 10 * 60000, FullBodyB_p1: Date.now() - 20 * 60000 }));
    });
    await openDay(page, 'Full Body A');
    assert(/^1[01]:/.test(await page.locator('.session-timer').innerText()), 'clock did not resume: ' + await page.locator('.session-timer').innerText());
    await back(page);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('.tabs');
    await openDay(page, 'Full Body A');
    const clk2 = await page.locator('.session-timer').innerText();
    assert(/^1[01]:/.test(clk2), 'clock reset after a reload: ' + clk2);
    await back(page);
    await openDay(page, 'Full Body B'); // a saved clock but nothing logged: start fresh
    assert(/^0:0/.test(await page.locator('.session-timer').innerText()), 'stale clock used: ' + await page.locator('.session-timer').innerText());
    assert(await page.locator('#finish-card .pain-dot').count() === 6, 'finish pain scale is not 0-5');
    await ctx.close();
  });

  await test('next-morning knee check feeds the pain rule (even with an add-on logged after); Lighter day lowers targets', async () => {
    const yday = ago(1);
    const { ctx, page, errors } = await fresh(`
      localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Core Focus', phase: 'core', trainPhase: 1, date: '${yday}', pct: 100, pain: 0, rpe: 6, doneSets: { deadbug: 3 } }, { day: 'Full Body A', phase: 1, trainPhase: 1, date: '${yday}', pct: 90, pain: 1, rpe: 7, doneSets: { trapbar: 3, dbbench: 3 } }]));
      localStorage.setItem('ic17_exLog', JSON.stringify({ trapbar: [{ d: '${yday}', s: ${JSON.stringify(sets3(60, [12, 12, 12]))} }], dbbench: [{ d: '${yday}', s: ${JSON.stringify(sets3(20, [12, 12, 12]))} }] }));`);
    assert((await text(page)).includes('Knee this morning?'), 'no next-morning knee check');
    assert((await page.locator('.knee-ask').innerText()).includes('after Full Body A'), 'asked about the add-on, not the knee session');
    await page.locator('.knee-ask .pain-dot').nth(3).click();
    const hk = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_history')).map(h => h.kneeNext));
    assert(hk[0] === undefined && hk[1] === 3, 'answer not saved on the knee-loading workout: ' + JSON.stringify(hk));
    assert((await page.locator('.knee-msg').innerText()).includes('hold their load'), 'no pain-rule feedback');
    await openDay(page, 'Full Body A');
    assert((await page.locator('.coach-note').innerText()).includes('Knee 3/5 the morning after'), 'workout does not explain the knee hold');
    await row(page, 'Trapbar Deadlift').click();
    assert((await page.locator('.coach-pill').innerText()).includes('60kg × 12'), 'knee-loading lift not held: ' + await page.locator('.coach-pill').innerText());
    await back(page);
    assert(!(await text(page)).includes('Knee this morning?'), 'knee check asked twice');
    await page.locator('.readiness-row button', { hasText: 'Lighter day' }).click();
    await openDay(page, 'Full Body A');
    await row(page, 'Dumbbell Bench Press').click();
    assert((await page.locator('.coach-pill').innerText()).includes('20kg × 10'), 'lighter day not applied: ' + await page.locator('.coach-pill').innerText());
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('the app learns your pace and usual days; Progress shows what the coach learned; old data seeds the coach', async () => {
    const { ctx, page, errors } = await fresh(`
      const h = [1, 8, 15].map(n => ({ day: 'Full Body A', phase: 1, trainPhase: 1, len: 'm45', date: new Date(Date.now() - n * 86400000).toISOString().slice(0, 10), pct: 100, duration: 52 * 60, estMin: 40, doneSets: { dbbench: 3 } }));
      localStorage.setItem('ic17_history', JSON.stringify(h));
      localStorage.setItem('ic17_exHistory', JSON.stringify({ dbbench: ${JSON.stringify(sets3(20, [12, 12, 12]).map(x => ({ ...x, done: true })))} }));
      localStorage.removeItem('ic17_exLog');`);
    const seeded = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_exLog')).dbbench);
    assert(seeded && seeded[0].d === ago(1) && seeded[0].s.length === 3, 'old last-session data not carried into the coach: ' + JSON.stringify(seeded));
    const card = await page.locator('.card', { has: page.locator('h3', { hasText: 'Full Body A' }) }).innerText();
    assert(/you ~\d+m/.test(card), 'day card does not show your real pace: ' + card);
    await tab(page, 'Progress');
    const c = await page.locator('.coach-card').innerText();
    assert(c.includes('Add weight (1)') && c.includes('Dumbbell Bench Press'), 'coach summary missing the lift: ' + c);
    assert(c.includes('30% longer than planned') && /usually train: \w{3}/.test(c), 'pace / usual days missing: ' + c);
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('restoring an older backup gives the coach its history too (and undo puts it back)', async () => {
    const { ctx, page } = await fresh(`localStorage.setItem('ic17_exLog', JSON.stringify({ latpd: [{ d: '${ago(5)}', s: [{ w: '50', r: '10' }] }] }))`);
    const backup = JSON.stringify({ ic17_history: JSON.stringify([{ day: 'Full Body A', phase: 1, date: ago(4), pct: 100, doneSets: { dbbench: 3 } }]), ic17_exHistory: JSON.stringify({ dbbench: sets3(20, [12, 12, 12]).map(x => ({ ...x, done: true })) }) });
    page.once('dialog', d => d.accept());
    await page.evaluate((b) => restoreBackupText(b, () => {}), backup);
    await page.waitForTimeout(1500); await page.waitForSelector('.tabs');
    const ex = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_exLog')));
    assert(ex.dbbench && ex.dbbench[0].d === ago(4) && !ex.latpd, 'coach history not built from the backup: ' + JSON.stringify(ex));
    page.once('dialog', d => d.accept());
    await page.evaluate(() => undoLastRestore(() => {}));
    await page.waitForTimeout(1500); await page.waitForSelector('.tabs');
    const back2 = await page.evaluate(() => JSON.parse(localStorage.getItem('ic17_exLog')));
    assert(back2.latpd && !back2.dbbench, 'undo did not put the coach history back: ' + JSON.stringify(back2));
    await ctx.close();
  });

  // ---------------- cloud backup ----------------
  const waitFor = async (fn, msg, ms = 6000) => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > ms) throw new Error('timed out: ' + msg); await new Promise(r => setTimeout(r, 100)); } };
  const oneWorkout = () => localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body A', phase: 1, trainPhase: 1, date: '2026-12-01', pct: 80 }]));
  const cloudLogin = async (page, pw = 'right-pw') => {
    await page.locator('input[type=email]').fill('me@example.com');
    await page.locator('input[type=password]').fill(pw);
    await page.locator('button', { hasText: 'Sign In' }).click();
  };
  // An emailed link opened in a browser that has never run the app (on an iPhone: Safari, not the Home Screen app)
  const openLink = async (url, seed) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ctx.addInitScript(`window.__IC_CLOUD__ = { url: ${JSON.stringify(CLOUD_BASE)}, key: 'test-key' };`);
    if (seed) await ctx.addInitScript(seed);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url, { waitUntil: 'networkidle' });
    return { ctx, page, errors };
  };
  const choosePassword = async (page, a, b) => {
    await page.locator('input[placeholder="New password"]').fill(a);
    await page.locator('input[placeholder="Type it again"]').fill(b);
    await page.locator('button', { hasText: 'Save Password' }).click();
  };

  await test('cloud: wrong password is refused; signing in backs up at once; tokens never leave the phone', async () => {
    mockReset();
    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    await cloudLogin(page, 'wrong-pw');
    await page.waitForSelector('text=Wrong email or password');
    await cloudLogin(page);
    await page.waitForSelector('text=Signed in:');
    await waitFor(() => MOCK.rows.length === 1, 'backup after sign-in');
    const row = MOCK.rows[0];
    assert(row.workouts === 1 && row.latest_workout === '2026-12-01' && row.app_version === pkg.version, 'backup metadata wrong: ' + JSON.stringify({ ...row, data: undefined }));
    assert(JSON.parse(row.data.ic17_history).length === 1, 'workout missing from the cloud backup');
    const session = await page.evaluate(() => localStorage.getItem('ic17_cloudSession'));
    assert(session && !Object.keys(row.data).some(k => /cloud/i.test(k)) && !JSON.stringify(row.data).includes(JSON.parse(session).refresh), 'sign-in tokens were uploaded');
    const exported = await page.evaluate(() => backupJSON());
    assert(!exported.includes('cloudSession') && !exported.includes(JSON.parse(session).access), 'sign-in tokens in the backup file');
    assert(MOCK.calls.every(c => c.apikey === 'test-key'), 'a request went without the project key');
    assert(MOCK.calls.filter(c => c.path.startsWith('/rest/')).every(c => c.auth.startsWith('Bearer at-')), 'table request without the user token');
    assert((await page.evaluate(() => cloudBackup('daily'))).skipped === 'unchanged', 'unchanged data uploaded again');
    await page.locator('button', { hasText: 'Back Up Now' }).click();
    await waitFor(() => MOCK.rows.length === 2, 'Back Up Now');
    assert(MOCK.rows[1].reason === 'manual', 'Back Up Now reason');
    assert((await text(page)).includes('Last cloud backup'), 'status line missing');
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'Sign Out' }).click();
    await page.waitForSelector('button:has-text("Sign In")');
    assert(MOCK.calls.some(c => c.path === '/auth/v1/logout' && c.query === '?scope=local'), 'sign-out was not limited to this phone');
    assert(await page.evaluate(() => localStorage.getItem('ic17_cloudSession') === null), 'tokens kept after sign-out');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('cloud: a finished workout backs up by itself; offline it waits and sends when signal returns', async () => {
    mockReset();
    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    await cloudLogin(page);
    await waitFor(() => MOCK.rows.length === 1, 'backup after sign-in');
    await tab(page, 'Workout');
    await openDay(page, 'Core Focus');
    await page.locator('button', { hasText: 'Save Workout' }).click();
    await waitFor(() => MOCK.rows.length === 2, 'backup after the workout');
    assert(MOCK.rows[1].reason === 'workout' && MOCK.rows[1].workouts === 2, 'workout backup wrong');
    MOCK.offline = true;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.tabs');
    await openDay(page, 'Core Focus');
    await page.locator('button', { hasText: 'Save Workout' }).click();
    await waitFor(() => page.evaluate(() => cloudState().pending === 'workout'), 'offline backup not queued');
    assert(MOCK.rows.length === 2, 'uploaded while offline?');
    MOCK.offline = false;
    await page.waitForTimeout(3100);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => MOCK.rows.length === 3, 'queued backup not sent when signal returned');
    assert(MOCK.rows[2].reason === 'workout' && MOCK.rows[2].workouts === 3, 'queued backup wrong');
    assert(await page.evaluate(() => !cloudState().pending), 'still marked as waiting');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('cloud: an expired sign-in refreshes by itself; a revoked one asks to sign in again', async () => {
    mockReset();
    const { ctx, page } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    await cloudLogin(page);
    await waitFor(() => MOCK.rows.length === 1, 'backup after sign-in');
    MOCK.expireNext = true;
    await page.locator('button', { hasText: 'Back Up Now' }).click();
    await waitFor(() => MOCK.rows.length === 2, 'backup after token refresh');
    assert(MOCK.refreshes === 1, 'token was not refreshed');
    assert((await page.evaluate(() => cloudSession().email)) === 'me@example.com', 'email lost on refresh');
    MOCK.tokens.clear(); MOCK.refreshTokens.clear();
    await page.locator('button', { hasText: 'Back Up Now' }).click();
    await page.waitForSelector('text=sign in again');
    await page.waitForSelector('input[type=password]');
    assert(MOCK.rows.length === 2, 'uploaded with a revoked sign-in');
    await ctx.close();
  });

  await test('cloud: a fresh install restores from the cloud and never uploads its empty data', async () => {
    mockReset();
    const hist = [{ day: 'Full Body B', phase: 1, trainPhase: 1, date: '2026-12-10', pct: 90 }, { day: 'Full Body A', phase: 1, trainPhase: 1, date: '2026-12-08', pct: 85 }];
    MOCK.rows.push({ id: 7, created_at: '2026-12-10T18:00:00Z', app_version: '20.1.0', reason: 'workout', workouts: 2, latest_workout: '2026-12-10', data_hash: 'h', data: { ic17_history: JSON.stringify(hist), ic17_bodyweight: '81.5', _meta: { app: 'IronClad Pro' } } });
    const { ctx, page, errors } = await fresh(null, { cloud: true });
    await page.locator('button', { hasText: 'Sign In to Sync' }).click();
    await cloudLogin(page);
    await page.waitForSelector('.cloud-row');
    assert((await text(page)).includes('2 workouts'), 'backup list missing workouts');
    await page.evaluate(() => cloudAuto('daily'));
    await page.waitForTimeout(800);
    assert(!MOCK.calls.some(c => c.method === 'POST' && c.path.startsWith('/rest/')), 'an empty phone was uploaded');
    let msg = '';
    page.once('dialog', d => { msg = d.message(); d.accept(); });
    await page.locator('.cloud-row button', { hasText: 'Restore' }).click();
    await page.waitForTimeout(1600);
    await page.waitForSelector('.tabs');
    assert(msg.includes('Backup: 2 workouts'), 'restore confirm missing comparison: ' + msg);
    const after = await page.evaluate(() => ({ n: ld('history', []).length, bw: ld('bodyweight', 0), signedIn: !!cloudSession() }));
    assert(after.n === 2 && after.bw === 81.5, 'restore did not bring the data back: ' + JSON.stringify(after));
    assert(after.signedIn, 'restore signed the phone out');
    assert(!(await text(page)).includes('Moving from another copy'), 'first-run card still shown after restore');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('cloud: an account made by Budget Vault\'s email links chooses a password by email; the link opens in the browser, then the app signs in with it', async () => {
    mockReset(); MOCK.password = 'random-nobody-knows';
    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    await cloudLogin(page, 'budget-vault-master-pw');
    await page.waitForSelector('text=Never chosen one, or forgot it?');
    await page.locator('input[type=email]').fill('');
    await page.locator('button', { hasText: 'Set or Reset Password' }).click();
    await page.waitForSelector('text=Type your email above first');
    assert(!MOCK.calls.some(c => c.path === '/auth/v1/recover'), 'reset sent without an email');
    await page.locator('input[type=email]').fill(' me@example.com ');
    await page.locator('button', { hasText: 'Set or Reset Password' }).click();
    await page.waitForSelector('.cloud-sent');
    assert(MOCK.recovers.length === 1 && MOCK.recovers[0].email === 'me@example.com', 'reset request wrong: ' + JSON.stringify(MOCK.recovers));
    assert(MOCK.recovers[0].redirect === BASE + 'set-password.html', 'the emailed link would not come back to the app: ' + MOCK.recovers[0].redirect);
    MOCK.emailLimit = true;
    await page.locator('button', { hasText: 'Set or Reset Password' }).click();
    await page.waitForSelector('text=couple of emails an hour');
    MOCK.emailLimit = false;

    // The email's link opens in the browser, not the Home Screen app: a copy holding one old workout
    const link = recoveryLink(BASE + 'set-password.html');
    const other = await openLink(link.url, oneWorkout);
    const p2 = other.page;
    await p2.waitForSelector('.pw-setup');
    assert(await p2.evaluate(() => location.href) === BASE, 'the one-off sign-in was left in the address: ' + await p2.evaluate(() => location.href));
    assert((await text(p2)).includes('Choose a password'), 'no password page');
    assert((await p2.locator('input[autocomplete=username]').inputValue()) === 'me@example.com', 'account email not shown for the password manager');
    await choosePassword(p2, 'short', 'short');
    await p2.waitForSelector('text=at least 8 characters');
    await choosePassword(p2, 'long-enough-1', 'long-enough-2');
    await p2.waitForSelector("text=don't match");
    assert(!MOCK.calls.some(c => c.path === '/auth/v1/user'), 'password sent before it was checked');
    await choosePassword(p2, 'new-strong-pw', 'new-strong-pw');
    await p2.waitForSelector('text=Password saved');
    assert(MOCK.password === 'new-strong-pw', 'password not changed');
    const put = MOCK.calls.find(c => c.method === 'PUT' && c.path === '/auth/v1/user');
    assert(put && put.auth === 'Bearer ' + link.at, 'password change did not use the link\'s sign-in');
    await waitFor(() => MOCK.calls.some(c => c.path === '/auth/v1/logout' && c.query === '?scope=local' && c.auth === 'Bearer ' + link.at), 'the browser copy kept the one-off sign-in');
    assert(await p2.evaluate(() => localStorage.getItem('ic17_cloudSession') === null), 'the browser copy stayed signed in');
    assert((await text(p2)).includes('Home Screen'), 'no pointer back to the Home Screen app');
    await p2.locator('button', { hasText: 'Done' }).click();
    await p2.waitForSelector('.tabs');
    await p2.waitForTimeout(2000); // the app's background backup check runs 1.5 s after opening
    assert(!MOCK.calls.some(c => c.method === 'POST' && c.path.startsWith('/rest/')), 'the browser copy uploaded its old workouts');
    assert((await p2.evaluate(() => ld('history', []).length)) === 1, 'the browser copy lost its workout');
    assert(other.errors.length === 0, 'page errors (browser copy): ' + other.errors.join('; '));
    await other.ctx.close();

    // Back in the Home Screen app: the new password works and the backup starts
    await cloudLogin(page, 'new-strong-pw');
    await page.waitForSelector('text=Signed in:');
    await waitFor(() => MOCK.rows.length === 1, 'backup after sign-in');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('cloud: a stale reset link explains itself; a link opened where the app is signed in keeps it signed in after the password change', async () => {
    mockReset();
    const stale = await openLink(BASE + 'set-password.html#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired&sb=');
    await stale.page.waitForSelector('.pw-setup');
    const said = await text(stale.page);
    assert(said.includes("That link didn't work") && said.includes('only the newest email'), 'stale link not explained: ' + said.slice(0, 200));
    assert(await stale.page.evaluate(() => location.hash === ''), 'the error was left in the address');
    await stale.page.locator('button', { hasText: 'Open Settings' }).click();
    await stale.page.waitForSelector('button:has-text("Set or Reset Password")');
    assert(stale.errors.length === 0, 'page errors (stale link): ' + stale.errors.join('; '));
    await stale.ctx.close();

    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    await cloudLogin(page);
    await waitFor(() => MOCK.rows.length === 1, 'backup after sign-in');
    const oldRefresh = await page.evaluate(() => cloudSession().refresh);
    // A link that has run out by the time the password is saved
    const dead = recoveryLink(BASE + 'set-password.html');
    MOCK.tokens.delete(dead.at);
    await page.goto('about:blank');
    await page.goto(dead.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('.pw-setup');
    await choosePassword(page, 'another-strong-pw', 'another-strong-pw');
    await page.waitForSelector('text=This link has run out');
    assert(MOCK.password === 'right-pw', 'password changed with a dead link');
    await page.locator('button', { hasText: 'Cancel' }).click();
    await page.waitForSelector('.tabs');
    assert(await page.evaluate(() => cloudSession().refresh), 'cancelling signed the app out');
    // A good link, opened in the same browser as the signed-in app (its service worker is installed by now)
    const link = recoveryLink(BASE + 'set-password.html');
    await page.goto('about:blank');
    await page.goto(link.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('.pw-setup');
    await choosePassword(page, 'another-strong-pw', 'another-strong-pw');
    await page.waitForSelector('text=Signed in:');
    assert(MOCK.password === 'another-strong-pw', 'password not changed');
    assert(!MOCK.refreshTokens.has(oldRefresh), 'the mock did not sign the old session out');
    assert((await page.evaluate(() => cloudSession().refresh)) === link.rt, 'the app kept the sign-in the password change ended');
    assert(!MOCK.calls.some(c => c.path === '/auth/v1/logout' && c.auth === 'Bearer ' + link.at), 'the kept sign-in was revoked');
    MOCK.expireNext = true;
    await page.locator('button', { hasText: 'Back Up Now' }).click();
    await waitFor(() => MOCK.rows.length === 2, 'backup after the password change');
    assert(MOCK.refreshes === 1, 'token was not refreshed');
    assert(!(await text(page)).includes('sign in again'), 'asked to sign in again');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('cloud: the emailed link brings in the newest app first, even when the browser still keeps an old copy', async () => {
    mockReset();
    const { ctx, page, errors } = await fresh(null, { cloud: true });
    await page.evaluate(() => navigator.serviceWorker.ready);
    // The copy this browser keeps becomes an old app that knows nothing about password links
    await page.evaluate(async () => {
      const name = (await caches.keys()).find(n => n.startsWith('ironclad-'));
      await (await caches.open(name)).put('./index.html', new Response('<!doctype html><title>old</title><body>OLD APP</body>', { headers: { 'Content-Type': 'text/html' } }));
    });
    await page.goto('about:blank');
    await page.goto(BASE, { waitUntil: 'networkidle' });
    assert((await text(page)).includes('OLD APP'), 'test setup: the browser is not serving the old copy');
    // A new version is out when the password email arrives
    const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
    NET.override['/sw.js'] = sw.replace(/const CACHE = '([^']+)'/, "const CACHE = '$1-next'");
    try {
      const link = recoveryLink(BASE + 'set-password.html');
      await page.goto('about:blank');
      await page.goto(link.url, { waitUntil: 'networkidle' });
      await page.waitForSelector('.pw-setup', { timeout: 15000 });
      assert((await page.evaluate(() => location.href)) === BASE, 'the sign-in was left in the address');
      assert((await text(page)).includes('Choose a password'), 'no password page');
    } finally { delete NET.override['/sw.js']; }
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('Garmin: connect through intervals.icu; the key never stays on the phone; readiness reads last night against your normal', async () => {
    mockReset();
    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    assert((await text(page)).includes('Sign in to Cloud Backup above first'), 'no hint to sign in first');
    await cloudLogin(page);
    await page.waitForSelector('text=Signed in:');
    await waitFor(() => MOCK.garminCalls.includes('sync'), 'did not check whether Garmin is connected');
    await page.waitForSelector('button:has-text("Connect Garmin")');
    await page.locator('input[placeholder^="Athlete ID"]').fill('i42');
    await page.locator('input[placeholder="API key"]').fill('iv-wrong-key');
    await page.locator('button', { hasText: 'Connect Garmin' }).click();
    await page.waitForSelector('.garmin-err:has-text("didn\'t accept")');
    await page.locator('input[placeholder="API key"]').fill('iv-good-key');
    await page.locator('button', { hasText: 'Connect Garmin' }).click();
    await page.waitForSelector('.garmin-status');
    const link = MOCK.garminBodies.filter(b => b.action === 'link').pop();
    assert(link.athleteId === 'i42' && link.apiKey === 'iv-good-key' && MOCK.garmin.linked, 'link request wrong: ' + JSON.stringify(link));
    const stored = await page.evaluate(() => JSON.stringify(localStorage) + backupJSON());
    assert(!stored.includes('iv-good-key') && !stored.includes('iv-wrong-key'), 'intervals.icu key kept on the phone or in backups');
    assert((await page.evaluate(() => ld('wellness', []).length)) === 21, 'Garmin nights not saved');
    assert((await page.locator('.garmin-last').innerText()).includes('Sleep 5h30 · HRV 44 · Resting HR 57'), 'last night not shown');
    const ft = await page.evaluate(() => computeReadiness(ld('history', []), 0).factors.map(f => f.t + ' ' + f.d).join(' | '));
    assert(ft.includes('Short sleep (5h30) -10') && ft.includes('HRV 44 (−20% vs your normal) -12') && ft.includes('Resting HR 57 (+7 vs your normal) -8'), 'Garmin readiness factors (capped at -30): ' + ft);
    await tab(page, 'Workout');
    const line = await page.locator('.garmin-line').innerText();
    assert(line.includes('Garmin: Sleep 5h30 · HRV 44 (−20%) · RHR 57 (+7)'), 'Today card Garmin line: ' + line);
    await tab(page, 'Settings');
    const before = MOCK.garminCalls.length;
    await page.locator('button', { hasText: 'Update Garmin Data' }).click();
    await waitFor(() => MOCK.garminCalls.length === before + 1, 'Update Garmin Data');
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'Disconnect' }).click();
    await page.waitForSelector('button:has-text("Connect Garmin")');
    assert(!MOCK.garmin.linked && MOCK.garmin.key === null, 'key not removed from the cloud');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('Garmin: background sync waits 4 hours, stays quiet when not connected, flags a revoked key; an unsynced night is shown but not scored', async () => {
    mockReset();
    Object.assign(MOCK.garmin, { linked: true, key: 'iv-good-key' });
    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true });
    await tab(page, 'Settings');
    await cloudLogin(page);
    await page.waitForSelector('.garmin-status');
    const n1 = MOCK.garminCalls.length;
    await page.evaluate(() => garminSync(false));
    assert(MOCK.garminCalls.length === n1, 'synced again straight away');
    const age = (h) => page.evaluate((h) => { const s = JSON.parse(localStorage.getItem('ic17_garminState')); s.lastSync = s.tried = Date.now() - h * 3600000; localStorage.setItem('ic17_garminState', JSON.stringify(s)); }, h);
    await age(5);
    await page.evaluate(() => garminSync(false));
    assert(MOCK.garminCalls.length === n1 + 1, 'no background sync after 4 hours');
    MOCK.garmin.revoked = true;
    await age(5);
    await page.evaluate(() => garminSync(false).catch(() => {}));
    await page.waitForSelector('.garmin-err:has-text("connect again")');
    assert(await page.evaluate(() => garminState().linked === true), 'a revoked key looked disconnected');
    MOCK.garmin.linked = false; MOCK.garmin.revoked = false;
    await page.evaluate(() => garminSync(true));
    await page.waitForSelector('button:has-text("Connect Garmin")');
    const n2 = MOCK.garminCalls.length;
    await age(5);
    await page.evaluate(() => garminSync(false));
    assert(MOCK.garminCalls.length === n2, 'background sync while Garmin is not connected');
    await age(25);
    await page.evaluate(() => garminSync(false));
    assert(MOCK.garminCalls.length === n2 + 1, 'a copy without Garmin never looked again (it may have been connected on the other copy)');
    const r = await page.evaluate(() => {
      const w = [...Array(10)].map((_, i) => ({ d: localDay(Date.now() - (i + 2) * 86400000), hrv: 55, rhr: 50, sleep: 7.5 }));
      w.push({ d: localDay(Date.now() - 86400000), sleep: 4.5, hrv: 30, rhr: 65 });
      return computeReadiness(ld('history', []), 0, w);
    });
    assert(r.garmin && !r.garmin.fresh && !r.factors.some(f => /sleep|HRV|Resting/.test(f.t)), 'an old night was scored: ' + JSON.stringify(r.factors));
    assert(await page.evaluate(() => garminLine(computeReadiness(ld('history', []), 0, [{ d: localDay(Date.now() - 86400000), sleep: 6 }]).garmin)) === 'Garmin, yesterday: Sleep 6h00', 'stale night label');
    page.once('dialog', d => d.accept());
    await page.locator('button', { hasText: 'Sign Out' }).click();
    await page.waitForSelector('.garmin-hint');
    assert(await page.evaluate(() => localStorage.getItem('ic17_garminState') === null), 'Garmin link status kept after sign-out');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await test('Garmin: until last night is in, the app looks every 15 minutes, also while it stays open; then every 4 hours; the Today card updates by itself', async () => {
    mockReset();
    Object.assign(MOCK.garmin, { linked: true, key: 'iv-good-key', noNight: true });
    const { ctx, page, errors } = await fresh(oneWorkout, { cloud: true, clock: true });
    await tab(page, 'Settings');
    await cloudLogin(page);
    await page.waitForSelector('.garmin-wait'); // today's record only has steps: last night isn't in yet
    await tab(page, 'Workout');
    const line = () => page.locator('.garmin-line').innerText();
    assert((await line()) === 'Garmin, yesterday: Sleep 7h30 · HRV 55 · RHR 50', 'a record for today without the night hid yesterday\'s: ' + (await line()));
    const age = (min) => page.evaluate((min) => { const s = JSON.parse(localStorage.getItem('ic17_garminState')); s.lastSync = s.tried = Date.now() - min * 60000; localStorage.setItem('ic17_garminState', JSON.stringify(s)); }, min);
    const minute = () => page.clock.fastForward(61000); // a minute goes by with the app open
    const fetched = async (n, msg) => { await waitFor(() => MOCK.garminCalls.length === n, msg); await waitFor(() => page.evaluate(() => !garminBusy), 'Garmin fetch still running'); };
    await waitFor(() => page.evaluate(() => !garminBusy), 'Garmin fetch still running');
    const n1 = MOCK.garminCalls.length;
    await age(12); await minute(); await page.waitForTimeout(500);
    assert(MOCK.garminCalls.length === n1, 'looked again within 15 minutes');
    await age(16); await minute();
    await fetched(n1 + 1, 'did not look again after 15 minutes while last night is missing');
    MOCK.garmin.noNight = false; // the watch syncs
    await age(16); await minute();
    await fetched(n1 + 2, 'did not look again while the app stayed open');
    await waitFor(async () => (await line()) === 'Garmin: Sleep 5h30 · HRV 44 (−20%) · RHR 57 (+7)', 'the Today card did not update by itself');
    await age(16); await minute(); await page.waitForTimeout(500);
    assert(MOCK.garminCalls.length === n1 + 2, 'kept looking every 15 minutes once last night was in');
    await age(4 * 60 + 1); await minute();
    await fetched(n1 + 3, 'stopped looking every 4 hours');
    await tab(page, 'Settings');
    assert((await page.locator('.garmin-wait').count()) === 0, 'still says last night isn\'t in');
    // "In" means what your nights usually have: pieces of a night can come in minutes apart
    const nightIn = await page.evaluate(() => {
      const past = (rec) => [...Array(10)].map((_, i) => Object.assign({ d: localDay(Date.now() - (i + 1) * 86400000) }, rec));
      const t = localDay(), full = { sleep: 7.5, hrv: 55, rhr: 50 };
      return [
        garminNightIn([...past(full), { d: t, sleep: 6 }]),                       // HRV and resting HR still to come
        garminNightIn([...past(full), { d: t, sleep: 6, hrv: 50, rhr: 52 }]),
        garminNightIn([...past({ sleep: 7.5, rhr: 50 }), { d: t, sleep: 6, rhr: 52 }]), // a watch without HRV
        garminNightIn([{ d: t, rhr: 52 }]),                                       // nothing to go by yet: anything counts
        garminNightIn([...past(full), { d: t, steps: 900 }]),
        garminNightIn(past(full)),
      ];
    });
    assert(JSON.stringify(nightIn) === '[false,true,true,true,false,false]', 'last night in: ' + JSON.stringify(nightIn));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  // ---- Two-way sync: two copies (the website and the Home Screen app keep separate storage) ----
  const copyOf = async (seed) => {
    const c = await fresh(seed, { cloud: true });
    await tab(c.page, 'Settings');
    await cloudLogin(c.page);
    await c.page.waitForSelector('.sync-status');
    return c;
  };
  // Wait for any sync in flight, then run one and return what it did
  const syncIt = (page) => page.evaluate(async () => { while (syncBusy) await new Promise(r => setTimeout(r, 50)); const r = await syncNow('manual'); while (syncBusy) await new Promise(r2 => setTimeout(r2, 50)); return r; });
  const L = (page, k, d) => page.evaluate(([k, d]) => ld(k, d), [k, d]);
  const twoWorkouts = () => {
    localStorage.setItem('ic17_history', JSON.stringify([
      { day: 'Full Body B', phase: 1, trainPhase: 1, date: '2026-12-10', start: '2026-12-10T06:02:00.000Z', duration: 2700, volume: 5000, pct: 90 },
      { day: 'Full Body A', phase: 1, trainPhase: 1, date: '2026-12-08', start: '2026-12-08T06:01:00.000Z', duration: 2600, volume: 4800, pct: 85 }]));
    localStorage.setItem('ic17_bodyweight', '84');
    localStorage.setItem('ic17_phase', '2');
    localStorage.setItem('ic17_weekDone', JSON.stringify({ 'Full Body B': '2026-12-10' }));
  };

  await test('sync: the website and the Home Screen app share workouts, runs, weigh-ins, settings and deletions both ways', async () => {
    mockReset();
    const A = await copyOf(twoWorkouts);                       // the Home Screen app, in daily use
    await waitFor(() => MOCK.sync && MOCK.sync.data.k.history, 'the app did not share its data');
    assert(MOCK.sync.data.k.history.v.every(h => typeof h.id === 'string'), 'workouts were shared without ids');
    assert(!MOCK.sync.data.k.cloudSession && !MOCK.sync.data.k.appVersion && !MOCK.sync.data.k._syncT, 'device-only items were shared');
    const B = await copyOf(null);                              // the website, never used
    await waitFor(() => L(B.page, 'history', []).then(h => h.length === 2), 'the website did not get the workouts');
    assert(await L(B.page, 'bodyweight', 0) === 84 && await L(B.page, 'phase', 1) === 2, 'settings did not come across');
    await B.page.waitForSelector('text=Synced with your other IronClad');
    await tab(B.page, 'Workout');
    assert(!(await text(B.page)).includes('Moving from another copy'), 'first-run card still offered after syncing');
    // The website logs a run and a weigh-in; the app gets them
    await B.page.evaluate(() => { sv('runLog', [{ id: newId('r'), date: '2026-12-12', dist: 5, dur: 30, pace: 6, type: 'easy', cal: 400 }]); const w = ld('weightLog', []); w.push({ id: newId('w'), kg: 83.6, date: '2026-12-12' }); sv('weightLog', w); });
    await syncIt(B.page);
    const r = await syncIt(A.page);
    assert(r.ok && r.changed.includes('runLog') && r.changed.includes('weightLog'), 'the app did not take the new run/weigh-in: ' + JSON.stringify(r));
    assert((await L(A.page, 'runLog', [])).length === 1 && (await L(A.page, 'weightLog', []))[0].kg === 83.6, 'run/weigh-in missing on the app');
    // The app finishes a workout (the real screens); the website gets it
    await tab(A.page, 'Workout');
    await openDay(A.page, 'Core Focus');
    assert(await A.page.evaluate(() => syncNow('poll')).then(x => x.skipped === 'busy'), 'synced in the middle of a workout');
    await A.page.locator('button', { hasText: 'Save Workout' }).click();
    await A.page.locator('button', { hasText: 'Done' }).click();
    await A.page.waitForSelector('.tabs');
    await waitFor(() => MOCK.sync.data.k.history.v.length === 3, 'the finished workout was not shared');
    await syncIt(B.page);
    const bh = await L(B.page, 'history', []);
    assert(bh.length === 3 && bh[0].day === 'Core Focus' && typeof bh[0].id === 'string', 'the website did not get the new workout: ' + JSON.stringify(bh.map(h => h.day)));
    // The website deletes a workout (Progress → X): it goes from the app too, and stays gone
    await tab(B.page, 'Progress');
    B.page.once('dialog', d => d.accept());
    await B.page.locator('.hist-item', { hasText: 'Full Body A' }).locator('button').click();
    await B.page.waitForSelector('.tabs');
    await waitFor(() => MOCK.sync.data.k.history.v.length === 2, 'the deletion was not shared');
    await syncIt(A.page);
    const ah = await L(A.page, 'history', []);
    assert(ah.length === 2 && !ah.some(h => h.day === 'Full Body A'), 'the deleted workout is still on the app');
    await syncIt(B.page); await syncIt(A.page);
    assert((await L(B.page, 'history', [])).length === 2, 'the deleted workout came back');
    // A setting changed on the app reaches the website; the screens show it without a reload
    await A.page.evaluate(() => sv('weightGoal', 78));
    await syncIt(A.page); await syncIt(B.page);
    await tab(B.page, 'Settings');
    assert(await L(B.page, 'weightGoal', 0) === 78, 'goal did not sync');
    // Once both agree, syncing again writes nothing (no ping-pong between the copies)
    const w0 = MOCK.syncWrites;
    for (let i = 0; i < 2; i++) { await syncIt(A.page); await syncIt(B.page); }
    assert(MOCK.syncWrites === w0, 'the copies keep rewriting the same data: ' + (MOCK.syncWrites - w0));
    const canonOf = (page) => page.evaluate(() => canon(syncLocal(0).k));
    assert(await canonOf(A.page) === await canonOf(B.page), 'the two copies ended up different');
    assert(A.errors.length === 0 && B.errors.length === 0, 'page errors: ' + A.errors.concat(B.errors).join('; '));
    await A.ctx.close(); await B.ctx.close();
  });

  await test('sync: both copies changed offline — nothing is lost; a copy that writes first makes the other merge, not overwrite', async () => {
    mockReset();
    const A = await copyOf(twoWorkouts);
    await waitFor(() => MOCK.sync && MOCK.sync.data.k.history, 'no shared copy');
    const B = await copyOf(null);
    await waitFor(() => L(B.page, 'history', []).then(h => h.length === 2), 'the website did not get the workouts');
    MOCK.offline = true;
    await A.page.evaluate(() => {
      const h = ld('history', []); h.unshift({ id: newId('h'), day: 'Full Body A', phase: 2, date: '2026-12-12', start: '2026-12-12T06:00:00.000Z', duration: 2500, volume: 4900, pct: 100 }); sv('history', h);
      sv('weightLog', [...ld('weightLog', []), { id: newId('w'), kg: 83.2, date: '2026-12-12' }]);
      sv('proteinLog', { ...ld('proteinLog', {}), '2026-12-12': 120 });
    });
    await new Promise(r => setTimeout(r, 30));
    await B.page.evaluate(() => {
      const h = ld('history', []); h.unshift({ id: newId('h'), day: 'Plyo Session', phase: 2, date: '2026-12-12', start: '2026-12-12T17:00:00.000Z', duration: 1800, volume: 0, pct: 100 }); sv('history', h);
      sv('runLog', [{ id: newId('r'), date: '2026-12-12', dist: 4, dur: 25, pace: 6.25, type: 'easy', cal: 300 }]);
      sv('proteinLog', { ...ld('proteinLog', {}), '2026-12-11': 150 });
      sv('phase', 3);
    });
    await A.page.evaluate(() => syncNow('manual').catch(() => {}));
    await B.page.evaluate(() => syncNow('manual').catch(() => {}));
    await waitFor(() => B.page.evaluate(() => !syncBusy && syncState().offline === true), 'offline not noted');
    await tab(B.page, 'Settings');
    await B.page.waitForSelector('.sync-status:has-text("Waiting for signal")');
    MOCK.offline = false;
    await syncIt(A.page); await syncIt(B.page); await syncIt(A.page);
    for (const c of [A, B]) {
      const d = await c.page.evaluate(() => ({ h: ld('history', []).map(x => x.day), runs: ld('runLog', []).length, w: ld('weightLog', []).length, p: ld('proteinLog', {}), phase: ld('phase', 1) }));
      assert(d.h.length === 4 && d.h.includes('Plyo Session') && d.h.filter(x => x === 'Full Body A').length === 2, 'workouts lost: ' + JSON.stringify(d.h));
      assert(d.runs === 1 && d.w === 1 && d.p['2026-12-12'] === 120 && d.p['2026-12-11'] === 150 && d.phase === 3, 'changes lost: ' + JSON.stringify(d));
    }
    // Another copy writes between this copy's read and its write: the write is refused, it re-reads and merges
    const rev0 = MOCK.sync.rev;
    MOCK.beforeSyncWrite = () => {
      const d = JSON.parse(JSON.stringify(MOCK.sync.data));
      d.k.weightLog.v.push({ id: 'w-other', kg: 83, date: '2026-12-13' }); d.k.weightLog.t = Date.now();
      MOCK.sync = Object.assign({}, MOCK.sync, { rev: MOCK.sync.rev + 1, data: d });
    };
    await A.page.evaluate(() => sv('bodyweight', 82.8));
    const r = await syncIt(A.page);
    assert(r.ok, 'sync gave up after the race: ' + JSON.stringify(r));
    assert(MOCK.sync.rev === rev0 + 2, 'expected the other write and then this one, rev ' + MOCK.sync.rev);
    assert(MOCK.sync.data.k.weightLog.v.some(x => x.id === 'w-other') && MOCK.sync.data.k.bodyweight.v === 82.8, 'one of the two writes was lost');
    assert((await L(A.page, 'weightLog', [])).some(x => x.id === 'w-other'), 'the other copy\'s weigh-in is not here');
    assert(A.errors.length === 0 && B.errors.length === 0, 'page errors: ' + A.errors.concat(B.errors).join('; '));
    await A.ctx.close(); await B.ctx.close();
  });

  await test('sync: an old copy never wins over the one in use, and its first merge is backed up to the cloud first', async () => {
    mockReset();
    const A = await copyOf(twoWorkouts);
    await waitFor(() => MOCK.sync && MOCK.sync.data.k.history, 'no shared copy');
    await waitFor(() => MOCK.rows.length === 1, 'sign-in backup');
    const stale = () => {
      localStorage.setItem('ic17_history', JSON.stringify([{ day: 'Full Body C', phase: 1, trainPhase: 1, date: '2026-06-01', start: '2026-06-01T07:00:00.000Z', duration: 2000, volume: 3000, pct: 70 }]));
      localStorage.setItem('ic17_bodyweight', '95');
      localStorage.setItem('ic17_phase', '1');
      localStorage.setItem('ic17_weekDone', JSON.stringify({ 'Full Body A': '2026-06-01' }));
      localStorage.setItem('ic17_dayLog_FullBodyA_p1', JSON.stringify({ squat: [{ w: '60', r: '8', done: true, at: '2026-06-01' }] }));
    };
    const C = await copyOf(stale);                             // an old copy, last used in June
    await waitFor(() => L(C.page, 'history', []).then(h => h.length === 3), 'the old copy did not merge');
    const pre = MOCK.rows.find(x => x.data && x.data.ic17_bodyweight === '95');
    assert(pre && pre.workouts === 1, 'the old copy was not backed up before its first merge');
    const d = await C.page.evaluate(() => ({ bw: ld('bodyweight', 0), phase: ld('phase', 1), wd: ld('weekDone', {}) }));
    assert(d.bw === 84 && d.phase === 2 && JSON.stringify(d.wd) === JSON.stringify({ 'Full Body B': '2026-12-10' }), 'the old copy\'s values won: ' + JSON.stringify(d));
    await syncIt(A.page);
    const a = await A.page.evaluate(() => ({ n: ld('history', []).length, bw: ld('bodyweight', 0), board: ld('dayLog_FullBodyA_p1', null) }));
    assert(a.n === 3 && a.bw === 84, 'the app lost data or took old values: ' + JSON.stringify(a));
    assert(a.board && a.board.squat, 'a board only the old copy had did not come across');
    assert(C.errors.length === 0 && A.errors.length === 0, 'page errors: ' + A.errors.concat(C.errors).join('; '));
    await A.ctx.close(); await C.ctx.close();
  });

  await test('sync: nothing lands mid-workout or while typing; day boards merge set by set; new week, phases and custom exercises spread', async () => {
    mockReset();
    const A = await copyOf(twoWorkouts);
    await waitFor(() => MOCK.sync && MOCK.sync.data.k.history, 'no shared copy');
    const B = await copyOf(null);
    await waitFor(() => L(B.page, 'history', []).then(h => h.length === 2), 'the website did not get the workouts');
    // B is mid-workout when A changes something
    await tab(B.page, 'Workout');
    await openDay(B.page, 'Core Focus');
    await B.page.locator('.ex-row').first().click().catch(() => {});
    await A.page.evaluate(() => sv('bodyweight', 79));
    await syncIt(A.page);
    const busy = await B.page.evaluate(() => syncNow('poll'));
    assert(busy.skipped === 'busy' && await L(B.page, 'bodyweight', 0) === 84, 'a change landed mid-workout');
    await back(B.page);
    await waitFor(() => L(B.page, 'bodyweight', 0).then(v => v === 79), 'the change did not land after the workout screen closed');
    // Typing holds it too, and it lands when the field is left
    await tab(B.page, 'Settings');
    await B.page.locator('input').first().focus();
    await A.page.evaluate(() => sv('weightGoal', 77));
    await syncIt(A.page);
    assert(await B.page.evaluate(() => syncNow('poll')).then(x => x.skipped === 'busy'), 'a change landed while typing');
    await B.page.evaluate(() => document.activeElement.blur());
    await waitFor(() => L(B.page, 'weightGoal', 0).then(v => v === 77), 'the change did not land after typing', 8000);
    // Day boards: each copy logs a different exercise on the same day board offline — both are kept
    MOCK.offline = true;
    await A.page.evaluate(() => sv('dayLog_FullBodyB_p2', { ...ld('dayLog_FullBodyB_p2', {}), squat: [{ w: '70', r: '8', done: true, at: '2026-12-13' }] }));
    await B.page.evaluate(() => sv('dayLog_FullBodyB_p2', { ...ld('dayLog_FullBodyB_p2', {}), rdl: [{ w: '60', r: '10', done: true, at: '2026-12-13' }] }));
    MOCK.offline = false;
    await syncIt(A.page); await syncIt(B.page); await syncIt(A.page);
    for (const c of [A, B]) { const b = await L(c.page, 'dayLog_FullBodyB_p2', {}); assert(b.squat && b.rdl, 'a set was lost merging day boards: ' + JSON.stringify(b)); }
    // New week on B clears the boards and week on A too
    await tab(B.page, 'Workout');
    B.page.once('dialog', dlg => dlg.accept());
    await B.page.locator('button', { hasText: 'New Week' }).click();
    await B.page.waitForSelector('.tabs');
    await syncIt(B.page); await syncIt(A.page);
    const aw = await A.page.evaluate(() => ({ board: ld('dayLog_FullBodyB_p2', {}), wd: ld('weekDone', {}) }));
    assert(!aw.board.squat && !aw.board.rdl && Object.keys(aw.wd).length === 0, 'new week did not clear the other copy: ' + JSON.stringify(aw));
    // A custom exercise added on B shows up on A straight away (in the exercise list too); deleting it on A removes it from B
    await B.page.evaluate(() => sv('customExercises', [...ld('customExercises', []), { id: 'custom_1765600000000', n: 'Sled Push', m: 'Quads', t: 'w', eq: 'Sled', tags: ['k'], note: '', custom: true }]));
    await syncIt(B.page); await syncIt(A.page);
    assert(await A.page.evaluate(() => !!exMap.custom_1765600000000 && ld('customExercises', []).length === 1), 'custom exercise missing on the other copy');
    await A.page.evaluate(() => { syncForget('customExercises', 'custom_1765600000000'); sv('customExercises', []); });
    await syncIt(A.page); await syncIt(B.page);
    assert((await L(B.page, 'customExercises', [])).length === 0, 'deleted custom exercise is still on the other copy');
    assert(A.errors.length === 0 && B.errors.length === 0, 'page errors: ' + A.errors.concat(B.errors).join('; '));
    await A.ctx.close(); await B.ctx.close();
  });

  await test('sync: restoring a backup brings its workouts back on every copy and keeps newer synced ones (undo too); sync bookkeeping stays out of backups', async () => {
    mockReset();
    const A = await copyOf(twoWorkouts);
    await waitFor(() => MOCK.sync && MOCK.sync.data.k.history, 'no shared copy');
    const B = await copyOf(null);
    await waitFor(() => L(B.page, 'history', []).then(h => h.length === 2), 'the website did not get the workouts');
    const backup = await A.page.evaluate(() => backupJSON());
    assert(!/ic17__sync/.test(backup), 'sync bookkeeping is in the backup');
    // B deletes a workout; A follows
    await B.page.evaluate(() => { const h = ld('history', []); syncForgetEntry('history', h[1]); sv('history', [h[0]]); });
    await syncIt(B.page); await syncIt(A.page);
    assert((await L(A.page, 'history', [])).length === 1, 'deletion did not reach the app');
    // A logs a newer workout and syncs it; B hasn't seen it yet, so the cloud is the only other place it is
    await A.page.evaluate(() => { const h = ld('history', []); h.unshift({ id: newId('h'), day: 'Plyo Session', phase: 2, date: '2026-12-13', start: '2026-12-13T06:00:00.000Z', duration: 1800, volume: 0, pct: 100 }); sv('history', h); });
    await syncIt(A.page);
    assert(MOCK.sync.data.k.history.v.length === 2, 'the new workout was not shared');
    // A restores the backup from before both: the deleted workout comes back everywhere, and the newer one stays
    let msg = '';
    A.page.once('dialog', dlg => { msg = dlg.message(); dlg.accept(); });
    await A.page.evaluate((t) => restoreBackupText(t, () => {}), backup);
    assert(/Sync is on/.test(msg) && /Ones already synced stay/.test(msg), 'restore did not explain sync: ' + msg);
    await A.page.waitForTimeout(1300);
    await A.page.waitForSelector('.tabs');
    await syncIt(A.page);
    const ch = MOCK.sync.data.k.history.v.map(x => x.day);
    assert(ch.length === 3 && ch.includes('Plyo Session') && ch.includes('Full Body A'), 'the restore dropped a synced workout from the cloud: ' + JSON.stringify(ch));
    await syncIt(B.page);
    for (const c of [A, B]) {
      const h = (await L(c.page, 'history', [])).map(x => x.day);
      assert(h.length === 3 && h.includes('Plyo Session') && h.includes('Full Body A'), 'workouts after the restore: ' + JSON.stringify(h));
    }
    assert(await A.page.evaluate(() => !syncState().mergeReq), 'the forced merge stayed on after it ran');
    // Undoing the restore: the workouts it brought back stay (on the cloud too)
    msg = '';
    await tab(A.page, 'Settings');
    A.page.once('dialog', dlg => { msg = dlg.message(); dlg.accept(); });
    await A.page.evaluate(() => undoLastRestore(() => {}));
    assert(/Workouts the restore brought back stay/.test(msg), 'undo did not explain sync: ' + msg);
    await A.page.waitForTimeout(1300);
    await A.page.waitForSelector('.tabs');
    await syncIt(A.page);
    assert(MOCK.sync.data.k.history.v.length === 3 && (await L(A.page, 'history', [])).length === 3, 'undoing the restore dropped a workout');
    assert(A.errors.length === 0 && B.errors.length === 0, 'page errors: ' + A.errors.concat(B.errors).join('; '));
    await A.ctx.close(); await B.ctx.close();
  });

  await test('sync: a signed-in copy still opens offline and catches up later; limits and newer versions are explained', async () => {
    mockReset();
    const A = await copyOf(twoWorkouts);
    await waitFor(() => MOCK.sync && MOCK.sync.data.k.history, 'no shared copy');
    MOCK.offline = true;
    await A.page.reload({ waitUntil: 'load' });
    await A.page.waitForSelector('.tabs');
    await A.page.evaluate(() => sv('bodyweight', 83.4));
    await tab(A.page, 'Settings');
    await waitFor(() => A.page.evaluate(() => syncState().offline === true), 'offline not noted');
    MOCK.offline = false;
    await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => MOCK.sync.data.k.bodyweight.v === 83.4, 'did not catch up when signal returned');
    MOCK.syncLimit = true;
    await A.page.evaluate(() => sv('bodyweight', 83.1));
    await A.page.evaluate(() => syncNow('manual').catch(() => {}));
    await A.page.waitForSelector('.sync-err:has-text("Sync paused")');
    assert(await A.page.evaluate(() => syncNow('poll')).then(r => r.skipped === 'paused'), 'kept retrying while paused');
    MOCK.syncLimit = false;
    await syncIt(A.page);
    assert(MOCK.sync.data.k.bodyweight.v === 83.1, 'Sync Now did not resume');
    MOCK.sync = Object.assign({}, MOCK.sync, { rev: MOCK.sync.rev + 1, data: Object.assign({}, MOCK.sync.data, { v: 2 }) });
    const before = await A.page.evaluate(() => canon(syncLocal(0).k));
    await A.page.evaluate(() => syncNow('manual').catch(() => {}));
    await A.page.waitForSelector('.sync-err:has-text("update this one")');
    assert(await A.page.evaluate(() => canon(syncLocal(0).k)) === before, 'data changed while refusing a newer format');
    assert(A.errors.length === 0, 'page errors: ' + A.errors.join('; '));
    await A.ctx.close();
  });

  await test('sync: merging never loses an entry, is the same whichever copy merges, and merging again changes nothing (randomised)', async () => {
    const { ctx, page, errors } = await fresh(null);
    const bad = await page.evaluate(() => {
      let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      const pick = (a) => a[Math.floor(rnd() * a.length)];
      const problems = [];
      for (let round = 0; round < 400 && problems.length < 5; round++) {
        // a shared starting point, then each copy adds, edits and deletes on its own
        const baseH = [...Array(Math.floor(rnd() * 6))].map((_, i) => ({ id: 'h' + i, date: '2026-12-0' + (1 + i), day: 'D' + i }));
        const copy = (who) => {
          const h = baseH.map(e => ({ ...e })); const del = {}; const ex = { sq: [{ d: '2026-12-01', s: [{ r: '5' }] }] };
          const n = Math.floor(rnd() * 4);
          for (let j = 0; j < n; j++) {
            const op = rnd();
            if (op < 0.4) h.unshift({ id: who + round + '-' + j, date: '2026-12-1' + Math.floor(rnd() * 9), day: 'N' });
            else if (op < 0.65 && h.length) { const i = Math.floor(rnd() * h.length); del[h[i].id] = 1000 + Math.floor(rnd() * 50); h.splice(i, 1); }
            else if (op < 0.85 && h.length) { const i = Math.floor(rnd() * h.length); h[i] = { ...h[i], kneeNext: Math.floor(rnd() * 5), mt: 1000 + Math.floor(rnd() * 50) }; }
            else ex.sq.push({ d: '2026-12-1' + Math.floor(rnd() * 9), s: [{ r: String(Math.floor(rnd() * 12)) }], mt: 1000 + Math.floor(rnd() * 50) });
          }
          return { v: 1, k: { history: { t: 1000 + Math.floor(rnd() * 50), v: h }, exLog: { t: 1000, v: ex }, phase: { t: 1000 + Math.floor(rnd() * 50), v: pick([1, 2, 3]) },
            proteinLog: { t: 1000 + Math.floor(rnd() * 50), v: { ['2026-12-1' + Math.floor(rnd() * 3)]: Math.floor(rnd() * 200) } } }, del: { history: del } };
        };
        const A = copy('a'), B = copy('b');
        const M1 = syncMerge(A, B, {}, false), M2 = syncMerge(B, A, {}, false);
        if (canon(M1) !== canon(M2)) problems.push('order matters in round ' + round);
        if (canon(syncMerge(M1, M1, {}, false)) !== canon(M1)) problems.push('not idempotent in round ' + round);
        if (canon(syncMerge(M1, B, {}, false)) !== canon(M1)) problems.push('merging an older copy again changed it in round ' + round);
        const ids = new Set(M1.k.history.v.map(e => e.id));
        const deadAt = M1.del.history || {};
        [...A.k.history.v, ...B.k.history.v].forEach(e => {
          const t = deadAt[e.id];
          const shouldStay = !(t != null && t >= (e.mt || 0));
          if (shouldStay && !ids.has(e.id)) problems.push('lost ' + e.id + ' in round ' + round);
          if (!shouldStay && ids.has(e.id)) problems.push('deleted ' + e.id + ' came back in round ' + round);
        });
        const days = new Set(M1.k.exLog.v.sq.map(x => x.d));
        [...A.k.exLog.v.sq, ...B.k.exLog.v.sq].forEach(x => { if (!days.has(x.d)) problems.push('lost exLog day ' + x.d + ' in round ' + round); });
        const pm = M1.k.proteinLog.v;
        [A, B].forEach(c => Object.keys(c.k.proteinLog.v).forEach(d => { if (!(d in pm)) problems.push('lost protein day ' + d + ' in round ' + round); }));
      }
      return problems;
    });
    assert(bad.length === 0, bad.join('; '));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  await browser.close();
  server.close();
  mock.close();
  console.log(results.join('\n'));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
