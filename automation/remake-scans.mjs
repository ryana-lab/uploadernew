// ════════════════════════════════════════════════════════════════════════════
//  New remakes' 3D scans → the dashboard (Dec 2026, DL174)
//
//  For each remake entered since the go-live day (app setting scan_copy_from),
//  re-checked for 7 days so scans attached later still arrive, this copies the
//  STL/PLY scans on the remake AND on its original case from Pilot into the
//  dashboard's private storage (bucket remake-scans), where the Remakes tab
//  shows them in a 3D viewer.
//
//  NO PATIENT INFORMATION LEAVES PILOT WITH A SCAN:
//    • a scan's file name (scanners often put the patient's name in it) is
//      never kept or printed — the copy gets a random name and a label such as
//      "Upper scan";
//    • the text inside the file is blanked (an STL's 80-byte header and its
//      "solid" name, a PLY's comment lines);
//    • nothing but the label, size and Pilot's file id is recorded.
//
//  THIS REPO IS PUBLIC, SO ITS LOGS ARE PUBLIC: counts and sizes only.
//
//  Storage watch: before copying, the database checks how full storage is and
//  sends any alerts. With the spend cap on, copying pauses at 90 GB.
//
//  KEPT 7 DAYS (DL182): each scan is kept 7 days after its remake was entered
//  (app setting scan_keep_days), or 7 days after someone asked for it again.
//  Every run first removes the files past their time (a file shared by two
//  remakes goes only when neither needs it); the record stays, so nothing is
//  copied twice. "↻ Get them again from Pilot" in the dashboard asks for one
//  remake again: those remakes come first, and REQUESTS_ONLY=1 (how the
//  dashboard starts this job) does only them.
//
//  Needs: PILOT_FILES_KEY — its own Pilot key with "Cases read" and "Case files
//         read" (falls back to PILOT_API_KEY), AUTOMATION_EMAIL,
//         AUTOMATION_PASSWORD, SUPABASE_URL, SUPABASE_KEY
//  Optional:
//    MEASURE_DAYS=30   sizes only: every remake of the last N days and its
//                      original — reads Pilot's file lists, downloads nothing,
//                      stores nothing; prints what copying would add a month
//    DRY_RUN=1         list what would be copied; copy nothing
//    TIME_BUDGET_MIN   stop starting new files after this long (default 8)
//    REQUESTS_ONLY=1   only the remakes someone asked to fetch again (and the clean-up)
//    PILOT_API_BASE    default https://api.pilotlms.com/api/v1
//  Node 20+, no dependencies.
// ════════════════════════════════════════════════════════════════════════════
import { randomUUID } from 'node:crypto';

const env = process.env;
const PILOT = (env.PILOT_API_BASE || 'https://api.pilotlms.com/api/v1').replace(/\/+$/, '');
const SB = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
const DRY = env.DRY_RUN === '1';
const REQUESTS_ONLY = /^(1|true)$/i.test(String(env.REQUESTS_ONLY || ''));
const MEASURE = Math.max(0, Math.min(60, parseInt(env.MEASURE_DAYS || '0', 10) || 0));
const BUDGET_MS = Math.max(1, parseInt(env.TIME_BUDGET_MIN || '8', 10) || 8) * 60_000;
const MAX_BYTES = 300 * 1024 * 1024;          // the bucket's own limit
const MODEL = new Set(['stl', 'ply']);
const t0 = Date.now();
const log = m => console.log(m);
class Stop extends Error {}
const fail = m => { console.error('FAILED: ' + m); process.exit(1); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mb = b => (b / 1e6).toFixed(1) + ' MB';
const gb = b => (b / 1e9).toFixed(2) + ' GB';

const PILOT_KEY = env.PILOT_FILES_KEY || env.PILOT_API_KEY;
if (!PILOT_KEY) fail('PILOT_FILES_KEY is not set');
for (const k of ['AUTOMATION_EMAIL', 'AUTOMATION_PASSWORD', 'SUPABASE_URL', 'SUPABASE_KEY'])
  if (!env[k]) fail(`${k} is not set`);

// ── HTTP: retries for rate limits and brief outages; error bodies are never printed (they can echo data) ──
async function req(url, opts, what, { raw = false, okStatus = [] } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try { res = await fetch(url, { ...opts, signal: AbortSignal.timeout(180_000) }); }
    catch (e) { if (attempt < 4) { await sleep(2000 * attempt); continue; } throw new Error(`${what}: network error`); }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(3000 * attempt); continue; }
    if (!res.ok && !okStatus.includes(res.status)) {
      let code = ''; try { const j = JSON.parse(await res.text()); code = String(j.code || j.error || j.statusCode || '').slice(0, 40); } catch {}
      const e = new Error(`${what}: HTTP ${res.status}${code ? ' (' + code + ')' : ''}`); e.status = res.status; throw e;
    }
    if (raw) return res;
    const text = await res.text(); try { return text ? JSON.parse(text) : null; } catch { return null; }
  }
}

// ── Supabase, signed in as the job's own (admin) login ──
let token = null;
async function signIn() {
  const b = await req(`${SB}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: env.SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: env.AUTOMATION_EMAIL, password: env.AUTOMATION_PASSWORD }) }, 'signing in to Supabase');
  if (!b || !b.access_token) fail('signing in to Supabase: no session returned');
  token = b.access_token;
}
const sbHeaders = extra => ({ apikey: env.SUPABASE_KEY, Authorization: `Bearer ${token}`, ...extra });
const rpc = (name, args) => req(`${SB}/rest/v1/rpc/${name}`, { method: 'POST', headers: sbHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(args || {}) }, `database step ${name}`);
async function upload(path, bytes) {
  await req(`${SB}/storage/v1/object/remake-scans/${path}`, { method: 'POST',
    headers: sbHeaders({ 'Content-Type': 'application/octet-stream', 'x-upsert': 'false', 'cache-control': '86400' }), body: bytes }, 'saving a scan');
}
async function removeObject(path) {
  try { await req(`${SB}/storage/v1/object/remake-scans`, { method: 'DELETE', headers: sbHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: [path] }) }, 'tidying up'); } catch {}
}

// ── Pilot ──
const pilotHeaders = () => ({ 'X-Api-Key': PILOT_KEY, Accept: 'application/json' });
let filesRefused = false;
async function filesOf(caseId) {
  try {
    const b = await req(`${PILOT}/cases/${encodeURIComponent(caseId)}/files`, { headers: pilotHeaders() }, 'reading a case’s file list');
    return (b && Array.isArray(b.files) ? b.files : []);
  } catch (e) {
    if (e.status === 401 || e.status === 403) { filesRefused = true; throw new Stop('Pilot refused the file list — the key in PILOT_FILES_KEY needs "Cases read" and "Case files read"'); }
    if (e.status === 404) return [];
    throw e;
  }
}
const extOf = f => String(f && f.name || '').split('.').pop().toLowerCase();
function isScan(f) {
  if (!MODEL.has(extOf(f))) return false;
  const kind = `${f.source ?? ''} ${f.scanType ?? ''} ${f.name ?? ''}`.toLowerCase();
  return !/design|restoration/.test(kind);   // the lab's own designs aren't scans
}
function jawLabel(f) {
  const t = `${f.scanType ?? ''} ${f.name ?? ''}`.toLowerCase();
  if (/upper|maxill|oberkiefer|[_\- ]u\.\w+$/.test(t)) return 'Upper scan';
  if (/lower|mandib|unterkiefer|[_\- ]l\.\w+$/.test(t)) return 'Lower scan';
  if (/bite|buccal|occlus|bissreg|registration/.test(t)) return 'Bite scan';
  return 'Scan';
}
function labelAll(files) {   // "Upper scan", "Lower scan", "Scan 1", "Scan 2"… — from the name, which itself is never kept
  const used = new Map(); let n = 0;
  return files.map(f => {
    let l = jawLabel(f); if (l === 'Scan') l = `Scan ${++n}`;
    const k = used.get(l) || 0; used.set(l, k + 1);
    return k ? `${l} ${k + 1}` : l;
  });
}
async function download(f) {
  const url = String(f.url || '');
  if (!(/^https:\/\//.test(url) || (env.SCANS_TEST_HTTP === '1' && /^http:\/\/127\.0\.0\.1[:/]/.test(url)))) throw new Error('no download link');
  try { return Buffer.from(await (await req(url, {}, 'downloading a scan', { raw: true })).arrayBuffer()); }
  catch (e) {   // a link that wants the key as well
    if (e.status === 401 || e.status === 403) return Buffer.from(await (await req(url, { headers: pilotHeaders() }, 'downloading a scan', { raw: true })).arrayBuffer());
    throw e;
  }
}

// ── blank any text in the file (names, scanner notes) — geometry untouched ──
function scrub(bytes, ext) {
  if (ext === 'stl') {
    if (bytes.length >= 84) {
      const n = bytes.readUInt32LE(80);
      if (84 + n * 50 === bytes.length) {   // binary: the 80-byte header is free text
        const out = Buffer.from(bytes); out.fill(0, 0, 80); out.write('Vitality remake scan', 0, 'ascii'); return out;
      }
    }
    const s = bytes.toString('latin1');
    if (!/^\s*solid\b/i.test(s) || !/\bfacet\b/i.test(s.slice(0, 4096))) throw new Error('not an STL');
    return Buffer.from(s.replace(/^(\s*solid)[^\r\n]*/i, '$1 scan').replace(/(\bendsolid)[^\r\n]*/gi, '$1 scan'), 'latin1');
  }
  if (ext === 'ply') {
    const head = bytes.subarray(0, Math.min(bytes.length, 65536)).toString('latin1');
    const m = head.match(/end_header\r?\n/); if (!/^ply\r?\n/.test(head) || !m) throw new Error('not a PLY');
    const end = m.index + m[0].length, nl = m[0].endsWith('\r\n') ? '\r\n' : '\n';
    const kept = head.slice(0, end).split(/\r?\n/).filter(l => l !== '' && !/^\s*(comment|obj_info)\b/i.test(l));
    return Buffer.concat([Buffer.from(kept.join(nl) + nl, 'latin1'), bytes.subarray(end)]);
  }
  throw new Error('not a 3D file');
}

// ── measure: sizes only ──
async function measure() {
  const t = await rpc('remake_scans_todo', { p_measure_days: MEASURE });
  const R = (t && t.remakes) || [];
  const seen = new Set(); let withScans = 0, files = 0, bytes = 0, unknown = 0, remakeSide = 0, origSide = 0;
  for (const r of R) {
    if (Date.now() - t0 > BUDGET_MS) { log(`  stopped after ${Math.round((Date.now() - t0) / 60000)} min — measured what was read so far`); break; }
    let any = false;
    for (const [side, id] of [['remake', r.remake], ['original', r.original]]) {
      if (!id) continue;
      const fs = (await filesOf(id)).filter(isScan);
      if (fs.length) { any = true; if (side === 'remake') remakeSide++; else origSide++; }
      for (const f of fs) { const key = `${id}:${f.id}:${f.version ?? ''}`; if (seen.has(key)) continue; seen.add(key);
        files++; const s = Number(f.size); if (Number.isFinite(s) && s > 0) bytes += s; else unknown++; }
    }
    if (any) withScans++;
  }
  const perMonth = bytes / MEASURE * 30;
  log(`Measured ${R.length} remakes entered in the last ${MEASURE} days (sizes only — nothing downloaded or stored):`);
  log(`  ${withScans} had 3D scans (on the remake: ${remakeSide}, on the original: ${origSide})`);
  log(`  ${files} scan files, ${gb(bytes)} in all${unknown ? ` (${unknown} without a size)` : ''}; ${withScans ? mb(bytes / withScans) : '0 MB'} per remake with scans`);
  log(`  At this pace copying adds about ${gb(perMonth)} a month`);
  await report('measure', { days: MEASURE, remakes: R.length, with_scans: withScans, on_remake: remakeSide, on_original: origSide, files, bytes, no_size: unknown, gb_per_month: +(perMonth / 1e9).toFixed(2) });
}
// ── kept 7 days: the files past their time are deleted (the database says which; their records stay) ──
async function release() {
  if (DRY) return { released: 0, deleted: 0 };
  let r; try { r = await rpc('remake_scans_release', { p_limit: 500 }); } catch (e) { log(`  clean-up skipped this run: ${String(e.message || e).slice(0, 120)}`); return { released: 0, deleted: 0 }; }
  const paths = (r && Array.isArray(r.paths)) ? r.paths : []; let deleted = 0, notDeleted = 0;
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100);
    try { await req(`${SB}/storage/v1/object/remake-scans`, { method: 'DELETE', headers: sbHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: batch }) }, 'removing old scans'); deleted += batch.length; }
    catch (e) { notDeleted += batch.length; log(`  some old scan files weren't removed (next run tries again): ${String(e.message || e).slice(0, 120)}`); }
  }
  log(`Kept ${r && r.keep_days || 7} days: ${r && r.released || 0} scan record(s) reached their time; ${deleted} file(s) removed from storage${notDeleted ? `, ${notDeleted} left for the next run` : ''}.`);
  return { released: (r && r.released) || 0, deleted };
}
async function report(kind, summary) { try { await rpc('remake_scans_report', { p_kind: kind, p_summary: summary }); } catch {} }   // counts only

// ── copy ──
async function copy() {
  const t = await rpc('remake_scans_todo', { p_measure_days: null });   // named, so the database finds the function (an empty call isn't matched)
  const u = (t && t.usage) || {};
  log(`Storage: ${u.gb ?? '?'} GB used (3D scans ${u.scans_gb ?? '?'} GB) of the ${u.included_gb ?? 100} GB included; spend cap ${u.spend_cap ?? '?'}${u.new_alerts ? `; ${u.new_alerts} new storage alert(s) sent` : ''}`);
  const rel = await release();   // even when copying is paused: removing old files is how it un-pauses
  if (t && t.paused) { log(t.reason === 'storage' ? 'Copying is paused: storage is at 90 GB with the spend cap on (see the storage note in the dashboard).' : 'Copying is switched off (app setting scan_copy_on).');
    await report('copy', { paused: t.reason || true, released: rel.released, deleted: rel.deleted }); return; }
  const R = ((t && t.remakes) || []).filter(r => !REQUESTS_ONLY || r.resync);
  const c = { remakes: R.length, checked: 0, found: 0, copied: 0, reused: 0, bytes: 0, skippedBig: 0, overLimit: 0, unreadable: 0, failed: 0, stoppedEarly: false,
              asked: R.filter(r => r.resync).length, released: rel.released, deleted: rel.deleted, requestsOnly: REQUESTS_ONLY };
  for (const r of R) {
    if (Date.now() - t0 > BUDGET_MS) { c.stoppedEarly = true; break; }
    const have = new Set(r.have || []);
    const one = { found: c.found, got: c.copied + c.reused, failed: c.failed };   // this remake's counts, for "asked again"
    c.checked++;
    for (const [side, id] of [['remake', r.remake], ['original', r.original]]) {
      if (!id) continue;
      const fs = (await filesOf(id)).filter(isScan), labels = labelAll(fs);
      for (let i = 0; i < fs.length; i++) {
        const f = fs[i], ver = String(f.version ?? ''), fid = String(f.id ?? ''); if (!fid) continue;
        if (have.has(`${side}:${fid}:${ver}`)) continue;
        c.found++;
        if (DRY) continue;
        if (Date.now() - t0 > BUDGET_MS) { c.stoppedEarly = true; break; }
        try {
          if (side === 'original') {   // already stored for another remake of the same original?
            const re = await rpc('remake_scan_add', { p_remake_id: r.remake, p_side: side, p_source_id: id, p_file_id: fid, p_version: ver, p_label: labels[i], p_ext: extOf(f), p_path: null });
            if (re && re.ok) { c.reused++; continue; }
          }
          if (Number(f.size) > MAX_BYTES) { c.skippedBig++; continue; }
          const raw = await download(f);
          if (raw.length > MAX_BYTES) { c.skippedBig++; continue; }
          let clean; try { clean = scrub(raw, extOf(f)); } catch { c.unreadable++; continue; }
          const path = `${r.dir}/${randomUUID()}.${extOf(f)}`;
          try { await upload(path, clean); }
          catch (e) {   // DL184: bigger than the project's upload limit (Storage → Settings) — say so, with its size, rather than "failed"
            if (e && e.status === 400 && /EntityTooLarge|too large/i.test(String(e.message))) { c.overLimit++; log(`  a ${mb(clean.length)} scan is over the storage upload limit — raise it in Supabase → Storage → Settings (the bucket allows 300 MB)`); continue; }
            throw e; }
          let added;
          try { added = await rpc('remake_scan_add', { p_remake_id: r.remake, p_side: side, p_source_id: id, p_file_id: fid, p_version: ver, p_label: labels[i], p_ext: extOf(f), p_path: path }); }
          catch (e) { await removeObject(path); throw e; }
          if (added && added.new === false) { await removeObject(path); c.reused++; continue; }   // another run got there first: keep one copy
          c.copied++; c.bytes += clean.length;
        } catch (e) { if (e instanceof Stop) throw e; c.failed++; log(`  a file wasn't copied: ${String(e.message || e).slice(0, 120)}`); }
      }
    }
    if (r.resync && !DRY && !c.stoppedEarly) {   // asked for again: say it's done, with what was found
      try { await rpc('remake_scans_resync_done', { p_remake_id: r.remake, p_found: c.found - one.found, p_copied: c.copied + c.reused - one.got }); } catch {}
    }
  }
  log(`${DRY ? 'Dry run — nothing copied. ' : ''}${REQUESTS_ONLY ? 'Only remakes asked for again. ' : ''}Remakes to check: ${c.remakes}${c.asked ? ` (${c.asked} asked for again)` : ''}; checked ${c.checked}${c.stoppedEarly ? ' (time budget reached — the rest next run)' : ''}.`);
  log(`  New scan files found: ${c.found}; copied ${c.copied} (${mb(c.bytes)}); already stored for another remake: ${c.reused}; over 300 MB: ${c.skippedBig}; over the upload limit: ${c.overLimit}; not readable as STL/PLY: ${c.unreadable}; failed: ${c.failed}`);
  await report('copy', { ...c, dry: DRY });
  if (c.failed && !c.copied && !c.reused) process.exitCode = 1;
}

(async () => {
  await signIn();
  try { MEASURE ? await measure() : await copy(); }
  catch (e) { const m = e instanceof Stop ? e.message : String(e && e.message || e).slice(0, 200); await report(MEASURE ? 'measure' : 'copy', { error: m }); fail(m); }
})();
