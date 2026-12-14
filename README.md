# IronClad Pro

Knee-safe, full-body strength, fat-loss and rehab tracker. Runs as an installable iPhone app (PWA) from GitHub Pages and works offline.

## Install on iPhone
Open the site in **Safari** → **Share** → **Add to Home Screen**, then **open the new icon once while you have signal**. After that first launch it opens full-screen with its own icon and works with no signal.

It keeps itself up to date: each time you open it with signal, it checks for a new version and switches to it within a few seconds, never in the middle of a workout or while you're typing. If something is in progress, the update waits for the next time you open the app, and **New version ready — tap to update** offers it meanwhile.

### Moving your data from an older copy
A Home Screen app keeps its **own** storage, separate from Safari and from any other icon, so a new icon starts empty. The easy way: sign in to the cloud on both (see [Sync](#sync-between-the-website-and-the-home-screen-app)), and the new icon fetches everything. Without the cloud:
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

## Sync between the website and the Home Screen app
Sign in under **Settings → Cloud Backup** on each copy: the Safari website, the Home Screen icon, or another phone, all with the same account. From then on they keep each other up to date by themselves. That covers workouts, runs, weigh-ins, ankle tests, knee check-ins, the week's board, settings, custom exercises and what the coach has learned, and deletions too. **Settings → Cloud Backup** shows when it last synced.

- **When:** a copy syncs when it opens or comes back to the front, a few seconds after a change, when you leave it, every minute while it is open, and when you tap **Sync Now**.
- **Offline:** everything is saved on the phone first. Anything you log with no signal syncs when you have signal again.
- **Nothing lands mid-workout:** changes from the other copy wait while a workout is open or while you're typing. They arrive when you close the workout, and the screens reload.
- **Nothing is lost when both copies changed:** lists are merged entry by entry, and a day's board set by set. For a single setting, the most recent change wins. Something only goes away everywhere when you delete it.
- **First sync:** before its first merge, a copy that has workouts makes a cloud backup of its own data, so you can always go back with **Restore From Cloud**. A copy that hasn't been used for a while doesn't overwrite newer settings or this week's board.
- **Things deleted before sync** can come back once when two copies first merge, because the other copy still had them. Delete them again and the deletion spreads.
- **Restoring a backup** while signed in brings its workouts back on every copy, even ones deleted since, and its settings replace the current ones everywhere. Newer workouts that already synced stay.
- **Kept per device:** sign-in, keep-screen-awake, the rest beep and the Garmin status.
- **Different versions:** if a later update changes how sync stores data, a copy still on the older version stops syncing and asks to be updated (close it and reopen it with signal).

How it works:
- `public.ironclad_sync` keeps one row per account: the merged data (JSON) and a revision number. Row-level security means only your own account can read or change it.
- A copy only writes over the revision it last read. If another copy wrote first, it reads that copy's change, merges and tries again. The server stamps the revision itself, caps the row at 5 MB and allows 300 changes an hour.
- On the phone, `ic17__sync*` keys hold the bookkeeping: when each item last changed, deletions, the last agreed copy (for three-way merges) and items from newer versions. They are never exported, backed up or restored.

## Garmin recovery
**Settings → Garmin Recovery** (needs Cloud Backup sign-in) brings last night's sleep, HRV and resting heart rate into **Readiness**, through a free [intervals.icu](https://intervals.icu) account:
1. Sign up at intervals.icu and connect Garmin (Settings → Connections), with wellness data on.
2. On intervals.icu, open Settings → Developer Settings and copy your athlete ID and API key.
3. Paste them into the app and tap **Connect Garmin**.

- The `ironclad-garmin` Edge Function (`supabase/functions/ironclad-garmin/`) checks the key with intervals.icu once, then keeps it in `public.ironclad_garmin_links`. That table has row-level security with no client policies, so no phone or user token can read it; only the function can, with the project's secret key. The key is never stored on the phone or in backups.
- The app checks for new data when it opens, comes back to the front or gets signal back, and every minute while it's open. Until last night is in, it fetches every 15 minutes; once it's in, every 4 hours. **Update Garmin Data** fetches straight away. "In" means today's record has what your nights usually have: each of sleep, HRV and resting HR that most of the previous two weeks had.
- The data comes from your watch through Garmin Connect and intervals.icu, so it arrives a few minutes after your watch syncs. Opening the Garmin Connect app makes the watch sync.
- If Garmin isn't connected, a copy checks once a day, in case you connected it on your other copy.
- Six weeks of nights are kept in `ic17_wellness`, which is part of backups and syncs between copies.
- Readiness compares last night with your own previous four weeks. Under 6.5 h of sleep, HRV 10%+ below your normal, or resting HR 4+ bpm above it each lower the score, by at most 30 in total. Until last night has synced, yesterday's night is shown but not scored. The Today card updates by itself when new data arrives.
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
- Bump `version` in `package.json` for each release. The build stamps it everywhere and gives the service worker a fresh cache. Every copy of the app looks for a new `sw.js` each time it's opened or brought back to the front. The new version installs in the background, and the app reloads into it when that's safe (see APP UPDATES in the source). Copies from before v21.1 don't answer the new service worker's hello, so it reloads them itself.

```sh
npm install            # React (vendored into vendor/) + Babel (used by the build)
npm run build          # src/index.html -> index.html + sw.js
npm test               # build + Edge Function unit tests + end-to-end tests (needs Playwright; set CHROME_PATH if needed)
ONLY=sync npm test     # just the end-to-end tests whose name contains "sync"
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
| `tests/e2e.js` | End-to-end tests (install assets, offline, full-body coverage, sessions, backups, coach, cloud backup and password setup, Garmin, and two-way sync between two copies, against a mock Supabase) |
| `tests/garmin-function.js` | Unit tests for the Edge Function against a fake intervals.icu, Auth and PostgREST |
| `tools/` | Asset renderer and the iPhone screen-size list |
