// ════════════════════════════════════════════════════════════════════════════
//  Salesly sync every weekday morning — done by the dashboard itself
//
//  Opens the dashboard in a headless browser, signs in as the automation
//  account, loads the data from Supabase and runs the same Sync as the button on
//  the Salesly Bridge tab: each doctor's status, last case (from Pilot's live
//  cases), revenue and the rest go onto their office in Salesly, and new
//  customer offices are added. Nothing is worked out twice — it is the
//  dashboard's own code, so Salesly gets exactly what a sync by hand would give.
//
//  Runs right after the morning Pilot pull. Only on weekdays, between 5 am and
//  8 pm Chicago, and once a day (the backup start times stop at "already synced").
//  The duplicate guard still holds: if a run would add far more new offices than
//  usual, it adds none and says so (GitHub marks the run with a warning).
//
//  THE REPO IS PUBLIC: this prints counts only — never office or doctor names.
//
//  Environment:
//    DASHBOARD_URL, AUTOMATION_EMAIL, AUTOMATION_PASSWORD   required
//    FORCE=1      run whatever the day and time, even if already synced today
//    DRY_RUN=1    work everything out, write nothing to Salesly
// ════════════════════════════════════════════════════════════════════════════
import { chromium } from 'playwright';

const env = process.env;
const log = m => console.log(m);
const fail = m => { console.error('FAILED: ' + m); process.exit(1); };
// error text can carry an address or a name in quotes — keep it out of a public log
const mask = t => String(t || '').replace(/[^\s,;<>()"']+@[^\s,;<>()"']+/g, '«address»').replace(/"[^"]{0,200}"/g, '"…"').slice(0, 300);
const chicago = d => new Date((d || new Date()).toLocaleString('en-US', { timeZone: 'America/Chicago' }));
const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const FORCE = env.FORCE === '1', DRY = env.DRY_RUN === '1';

const now = env.TEST_NOW ? new Date(env.TEST_NOW) : chicago();   // TEST_NOW: tests only
const hhmm = now.getHours() + ':' + String(now.getMinutes()).padStart(2, '0');
const wd = now.getDay();
if (!FORCE && (wd === 0 || wd === 6)) { log(`It is ${['Sunday', '', '', '', '', '', 'Saturday'][wd]} — Salesly syncs on weekdays. Nothing to do.`); process.exit(0); }
// The 11 pm pull also finishes here: the morning one is the one that syncs.
if (!FORCE && (now.getHours() < 5 || now.getHours() >= 20)) { log(`It is ${hhmm} in Chicago — Salesly syncs between 5 am and 8 pm. Nothing to do.`); process.exit(0); }
for (const k of ['DASHBOARD_URL', 'AUTOMATION_EMAIL', 'AUTOMATION_PASSWORD']) if (!env[k]) fail(`${k} is not set`);

let browser;
try { browser = await chromium.launch(env.CHROMIUM_PATH ? { executablePath: env.CHROMIUM_PATH, args: ['--js-flags=--max-old-space-size=4096'] } : { args: ['--js-flags=--max-old-space-size=4096'] }); }
catch (e) {
  if (env.CHROMIUM_PATH) throw e;
  log("Playwright's browser is not available, so using the runner's Google Chrome.");
  try { browser = await chromium.launch({ channel: 'chrome', args: ['--js-flags=--max-old-space-size=4096'] }); }
  catch (e2) { fail("no browser could be started: neither Playwright's Chromium nor Google Chrome is available"); }
}
let code = 0;
try {
  const ctx = await browser.newContext({ timezoneId: 'America/Chicago', viewport: { width: 1400, height: 900 } });
  if (env.TEST_INIT) await ctx.addInitScript({ path: env.TEST_INIT });       // tests only
  const page = await ctx.newPage();
  let pageErrors = 0; page.on('pageerror', () => { pageErrors++; });
  page.on('dialog', d => d.dismiss().catch(() => {}));                      // never answer "add them anyway"

  log(`${hhmm} Chicago — opening the dashboard…`);
  await page.goto(env.DASHBOARD_URL, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => typeof pgSignIn === 'function' && typeof labPullAll === 'function' && typeof sbSync === 'function', null, { timeout: 60000 });

  const signIn = await page.evaluate(async ({ e, p }) => { try { await pgSignIn(e, p); return 'ok'; } catch (x) { return String(x && x.message || x); } },
                                     { e: env.AUTOMATION_EMAIL, p: env.AUTOMATION_PASSWORD });
  if (signIn !== 'ok') fail('signing in: ' + mask(signIn));

  // once a day: the backup start times stop here
  if (!FORCE) {
    const last = await page.evaluate(async () => { const { data, error } = await pgClient().rpc('salesly_auto_sync_last'); return { at: data && data.at, error: error && error.message }; });
    if (last.error) log('  (could not check for an earlier sync today — going ahead: ' + mask(last.error) + ')');
    else if (last.at && ymd(chicago(new Date(last.at))) === ymd(now)) {
      const t = chicago(new Date(last.at));
      log(`Salesly was already synced today at ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')} — nothing to do.`);
      process.exit(0);
    }
  }
  log('Signed in. Loading the data from Supabase…');

  const loaded = await page.evaluate(async () => { try { return await labPullAll({ diagnose: true }); } catch (x) { return String(x && x.message || x); } });
  if (loaded !== true) fail('loading the data: ' + mask(loaded));
  await page.waitForFunction(() => typeof APP !== 'undefined' && APP.raw && APP.raw.length > 0 && !document.getElementById('progressOverlay').classList.contains('show'), null, { timeout: 300000 });
  await page.waitForTimeout(2000);
  const info = await page.evaluate(() => ({ lines: APP.raw.length, latest: isoDate(getMaxDate()) }));
  log(`Loaded ${info.lines.toLocaleString()} invoice lines · latest invoice date ${info.latest}`);

  log(DRY ? 'Dry run — working out the sync, writing nothing to Salesly…' : 'Syncing to Salesly (statuses and last case from Pilot’s live cases)…');
  const runSync = () => page.evaluate(async (dry) => {
    // the sync writes its progress to the Bridge tab's log, which isn't on screen here — keep a copy
    const lines = [];
    const orig = sbLog;
    sbLog = function (m, c) { lines.push([String(m), c || '']); try { return orig.apply(this, arguments); } catch (e) {} };
    if (dry) sbSheetPost = async () => {};
    let threw = null;
    try { await sbSync(); } catch (e) { threw = String(e && e.message || e); }
    sbLog = orig;
    return { lines, threw, heldBack: (typeof BRIDGE !== 'undefined' && BRIDGE.heldBack) || 0, live: !!(typeof LIVE !== 'undefined' && LIVE && LIVE.at && !LIVE.err && LIVE.byDr && LIVE.byDr.size > 0) };
  }, DRY);
  // Dec 23 (the 6:20 am run failed once: "canceling statement due to statement timeout" while the database was busy right after
  // a Pilot pull; the 6:29 run went through): a busy-database or network hiccup gets one more try a minute later. The sync is
  // safe to run twice — it is the same work the next scheduled run would do.
  const transient = x => /statement timeout|canceling statement|fetch failed|network|timed out|503|502|504/i.test(String(x || ''));
  let r = await runSync();
  const firstErr = r.threw || (r.lines.find(l => l[1] === 'err') || [])[0];
  if (firstErr && transient(firstErr) && !DRY) {
    log('The database was busy (' + mask(String(firstErr).replace(/^✗\s*/, '')).slice(0, 80) + ') — trying again in 60 seconds…');
    await new Promise(res => setTimeout(res, 60000));
    r = await runSync();
  }

  const text = r.lines.map(l => l[0]);
  const find = re => { for (const t of text) { const m = t.match(re); if (m) return m; } return null; };
  const err = r.threw || (r.lines.find(l => l[1] === 'err') || [])[0];
  const done = find(/✓ Done — (\d+) offices updated, (\d+) added(?:, (\d+) left deleted)?.*?covering (\d+) doctors/);
  const sel = find(/^(\d+) doctors selected → (\d+) practice offices(?: \((\d+) doctors have no practice name)?/);
  const geo = find(/^Geocoded (\d+)\/(\d+)/);
  const rev = find(/⚠ (\d+) possible duplicates? at a shared address/);
  const reused = find(/✓ (\d+) already in Salesly/);

  if (err || !done) {
    const why = err ? mask(String(err).replace(/^✗\s*/, '')) : 'the sync did not finish';
    await page.evaluate(async (d) => { try { await pgClient().rpc('log_access', { p_action: 'salesly_auto_sync', p_detail: d }); } catch (e) {} },
                        { ok: false, dry: DRY, error: why.slice(0, 200) });
    fail('syncing to Salesly: ' + why + '. Run Sync on the Salesly Bridge tab to see the details.');
  }
  const n = { updated: +done[1], added: +done[2], left_deleted: +(done[3] || 0), doctors: +done[4],
              offices: sel ? +sel[2] : null, no_practice: sel ? +(sel[3] || 0) : 0,
              geocoded: geo ? +geo[1] : 0, needed_pins: geo ? +geo[2] : 0, review: rev ? +rev[1] : 0, reused: reused ? +reused[1] : 0,
              held_back: r.heldBack, live: r.live, dry: DRY };
  await page.evaluate(async (d) => { try { await pgClient().rpc('log_access', { p_action: 'salesly_auto_sync', p_detail: d }); } catch (e) {} }, Object.assign({ ok: true }, n));

  log(`${DRY ? 'Dry run — would have: ' : '✓ Salesly synced: '}${n.updated.toLocaleString()} offices updated, ${n.added} added, covering ${n.doctors.toLocaleString()} doctors.`);
  if (n.reused) log(`  ${n.reused} already in Salesly as prospects — updated rather than added again.`);
  if (n.left_deleted) log(`  ${n.left_deleted} left deleted (a rep deleted them in Salesly).`);
  if (n.no_practice) log(`  ${n.no_practice} doctors have no practice name in the invoices, so they can't be matched to an office.`);
  if (n.needed_pins) log(`  New pins: ${n.geocoded} of ${n.needed_pins} offices found on the map.`);
  if (!r.live) log('  ⚠ Pilot’s live cases did not load, so statuses and last case come from invoices only.');
  if (n.review) log(`  ⚠ ${n.review} possible duplicate${n.review === 1 ? '' : 's'} at a shared address were not merged — run Sync on the Salesly Bridge tab to review them.`);
  if (n.held_back) {
    // a GitHub warning shows on the run's page — the sync still updated every matched office
    console.log(`::warning::${n.held_back} new offices were NOT added — far more than usual, so they may be duplicates. Every matched office was still updated. Run Sync on the Salesly Bridge tab to review and add them.`);
  }
  if (pageErrors) log(`  (${pageErrors} page warning${pageErrors === 1 ? '' : 's'} along the way)`);
} catch (e) {
  console.error('FAILED: ' + mask(e && e.message || e));
  code = 1;
} finally {
  await browser.close();
}
process.exit(code);
