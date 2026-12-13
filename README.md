# IronClad Pro

Knee-safe, full-body strength, fat-loss and rehab tracker. Runs as an installable iPhone app (PWA) from GitHub Pages and works offline.

## Install on iPhone
Open the site in **Safari** → **Share** → **Add to Home Screen**, then **open the new icon once while you have signal**. After that first launch it opens full-screen with its own icon and works with no signal.

### Moving your data from an older copy
A Home Screen app keeps its **own** storage, separate from Safari and from any other icon, so a new icon starts empty. Move your data like this:
1. Open the app **where your data is now** (the old icon or the Safari tab) while online, so it updates.
2. **Settings → Copy Backup**, and paste it into Notes. You can also use **Export Backup → Save to Files** as a second copy.
3. Add the new icon (above), open it, and tap **Paste Backup** on the welcome card (or **Settings → Paste Backup**) → **Restore**. Check your workouts are there.
4. **Only then** delete the old icon. Removing an icon permanently deletes its data.

## Cloud backup
**Settings → Cloud Backup**: sign in with the same email as BudgetVault (both apps use the one Supabase project and account). After that the app backs up by itself after every workout and at least twice a day when your data changed, and if you have no signal it waits and sends when you do. On a new phone, tap **Restore From Cloud** on the welcome card.

**First time: choose a password.** BudgetVault signs in with email links, so the shared account has no password you know (and your BudgetVault master password is something else). Type your email and tap **Set or Reset Password**. Supabase emails a link that opens IronClad in your browser, where you choose the password; then sign in with it in the app. The link works once, for about 15 minutes, and Supabase's free email sends only a couple of emails an hour. Changing the password signs your other devices out, so BudgetVault asks for a fresh email link once.

- Data lives in `public.ironclad_backups`, one immutable snapshot per backup, readable only by your own account (row-level security). The server keeps the newest 30, one a week for six months, and always your most complete one. It allows at most 12 uploads an hour.
- Sign-in tokens stay on the phone: they are never exported, uploaded or restored.
- BudgetVault's **Delete account** deletes the shared account, and with it these cloud backups. The data on your phone is not affected.

## Garmin recovery
**Settings → Garmin Recovery** (needs Cloud Backup sign-in) brings last night's sleep, HRV and resting heart rate into **Readiness**, through a free [intervals.icu](https://intervals.icu) account:
1. Sign up at intervals.icu and connect Garmin (Settings → Connections), with wellness data on.
2. On intervals.icu, open Settings → Developer Settings and copy your athlete ID and API key.
3. Paste them into the app and tap **Connect Garmin**.

- The `ironclad-garmin` Edge Function (`supabase/functions/ironclad-garmin/`) checks the key with intervals.icu once, then keeps it in `public.ironclad_garmin_links`. That table has row-level security with no client policies, so no phone or user token can read it; only the function can, with the project's secret key. The key is never stored on the phone or in backups.
- The app syncs when it opens, at most every 4 hours, or with **Sync Now**. It keeps six weeks of nights in `ic17_wellness`, which is part of backups.
- Readiness compares last night with your own previous four weeks. Under 6.5 h of sleep, HRV 10%+ below your normal, or resting HR 4+ bpm above it each lower the score, by at most 30 in total. A night that hasn't synced yet is shown but not scored.
- Deploy the function with `verify_jwt = false`: it checks the caller's Supabase session itself, which works with both the legacy and the new API keys.

## Coach
The app learns from every logged set (each exercise keeps its last 12 sessions):
- **Targets.** Empty kg/rep boxes show the coach's numbers in grey, and tapping **Log** uses them. The coach adds reps, then weight, in the jumps you actually use. It makes two jumps if you beat the top of the range by 2+ reps, and resets about 10% after two misses or a 3-session stall. A new phase's rep range starts from your estimated max. Band exercises move up a band.
- **Knee pain rule.** The day after a session that loaded the knee, the Today card asks how the knee is that morning. If it was above 2/5 then, or at the end of the session, knee-loading lifts hold their load. Two flagged sessions in a row make them about 10% lighter. A 3+/5 check-in before a workout makes them about 20% lighter that day.
- **Readiness** is on the Today card, with last night's Garmin numbers when connected. **Lighter day** takes about 10% off that day's targets.
- **Pace.** Day cards show how long your sessions really take. **Progress → Coach** sums up what it has learned.

## Editing the app
- Edit **`src/index.html`** — the app source (React + JSX in a single file).
- `index.html` and `sw.js` are **generated**: run `npm run build` after every change and commit the output.
- Bump `version` in `package.json` for each release. The build stamps it everywhere and gives the service worker a fresh cache, so phones pick up the update the next time they open the app online.

```sh
npm install            # React (vendored into vendor/) + Babel (used by the build)
npm run build          # src/index.html -> index.html + sw.js
npm test               # build + Edge Function unit tests + end-to-end tests (needs Playwright; set CHROME_PATH if needed)
npm run assets         # re-render icons/ and splash/ from icons/icon.svg
```

## Layout
| Path | What |
|---|---|
| `src/index.html` | App source |
| `build.js` | Pre-compiles the JSX, stamps the version, writes `index.html` + `sw.js` |
| `vendor/` | React 18 production builds (served locally so the app works offline) |
| `manifest.webmanifest`, `icons/`, `splash/` | Home-screen install metadata, icon and launch screens |
| `set-password.html` | Where the "Set or Reset Password" email lands: brings in the newest app, then opens it with the email's one-off sign-in |
| `supabase/functions/ironclad-garmin/` | Edge Function: Garmin wellness from intervals.icu (key kept server-side) |
| `tests/e2e.js` | End-to-end tests (install assets, offline, full-body coverage, sessions, backups, coach, cloud backup and password setup, and Garmin against a mock Supabase) |
| `tests/garmin-function.js` | Unit tests for the Edge Function against a fake intervals.icu, Auth and PostgREST |
| `tools/` | Asset renderer and the iPhone screen-size list |
