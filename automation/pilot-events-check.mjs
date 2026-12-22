// ════════════════════════════════════════════════════════════════════════════
//  Pilot LMS — does Pilot log WHY a due date changed? (read-only check, Dec 2026)
//
//  Reads only. Prints NAMES and COUNTS — never values: Pilot's list of event
//  types (the same list the hourly pull reads for hold history), and for each
//  event type about dates / due dates / scheduling, how many records it has, the
//  NAMES of the fields each record carries, and which kinds of actor make them
//  (user, automation…). It also lists the date-related field NAMES on a case.
//  Nothing is written anywhere. THIS REPO IS PUBLIC: the log holds no case,
//  doctor, patient or note — only Pilot's own type and field names.
//
//  Secret: PILOT_API_KEY. Node 20+, no dependencies.
// ════════════════════════════════════════════════════════════════════════════
const env = process.env;
const PILOT = (env.PILOT_API_BASE || 'https://api.pilotlms.com/api/v1').replace(/\/+$/, '');
const log = (...a) => console.log(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const headers = () => ({ 'X-Api-Key': env.PILOT_API_KEY, Accept: 'application/json' });
const parseMaybe = v => { if (v && typeof v === 'object') return v; try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch { return null; } };
const DATEISH = /due|date|deadline|resched|schedul|delay|deliver|ship|eta|promis|turnaround|tat/i;

async function get(path, what) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try { res = await fetch(PILOT + path, { headers: headers() }); }
    catch { if (attempt < 4) { await sleep(2000 * attempt); continue; } throw new Error(`${what}: network error`); }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(3000 * attempt); continue; }
    if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);   // the status only — error bodies can echo data
    try { return await res.json(); } catch { return null; }
  }
}
// field names only, nested one level (e.g. "changes.dueDate.from")
function keyNames(o, prefix = '', depth = 0, out = new Set()) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const k of Object.keys(o)) {
    const name = prefix ? prefix + '.' + k : k; out.add(name);
    const v = parseMaybe(o[k]);
    if (depth < 2 && v && !Array.isArray(v)) keyNames(v, name, depth + 1, out);
  }
  return out;
}

async function main() {
  if (!env.PILOT_API_KEY) throw new Error('missing secret: PILOT_API_KEY');
  // 1. Pilot's event types
  const defs = await get('/analytics/events/definitions', "reading Pilot's event list");
  const list = Array.isArray(defs) ? defs : (defs && Array.isArray(defs.data) ? defs.data : []);
  log(`Pilot event types: ${list.length}.`);
  const defKeys = new Set(); list.forEach(d => d && Object.keys(d).forEach(k => defKeys.add(k)));
  log(`  Fields on an event type: ${[...defKeys].sort().join(', ') || 'none'}.`);
  const bySubject = {};
  for (const d of list) { const s = String(d && d.subjectType || '(none)'); (bySubject[s] = bySubject[s] || []).push(d); }
  for (const [s, ds] of Object.entries(bySubject).sort()) {
    log(`  ${s}: ${ds.length} — ${ds.map(d => `${d.name}${d.displayName && d.displayName !== d.name ? ` ("${d.displayName}")` : ''}${d.isActive === false ? ' [off]' : ''}`).join('; ')}`);
  }
  // 2. the event types about dates: how many records, which fields, which actors (names and counts only)
  const dateDefs = list.filter(d => d && d.name && DATEISH.test(`${d.name} ${d.displayName || ''} ${d.description || ''}`));
  log(`\nEvent types about dates / due dates / scheduling: ${dateDefs.length}${dateDefs.length ? '' : ' — Pilot does not seem to log due-date changes as events.'}`);
  for (const d of dateDefs) {
    try {
      const body = await get(`/analytics/events/definitions/${encodeURIComponent(d.name)}/records?page=1&limit=100`, `reading ${d.name}`);
      const rows = body && Array.isArray(body.data) ? body.data : [];
      const total = body && body.meta && body.meta.totalCount != null ? Number(body.meta.totalCount) : null;
      const rec = new Set(), props = new Set(), actors = {}, subj = {};
      let newest = '', oldest = '';
      for (const r of rows) {
        keyNames(r, '', 0, rec);
        keyNames(parseMaybe(r && r.properties), 'properties', 0, props);
        const a = String(r && r.actorType || '(none)'); actors[a] = (actors[a] || 0) + 1;
        const s = String(r && r.subjectType || '(none)'); subj[s] = (subj[s] || 0) + 1;
        const t = String(r && r.timestamp || '').slice(0, 10); if (t) { if (!newest || t > newest) newest = t; if (!oldest || t < oldest) oldest = t; }
      }
      log(`  ${d.name}: ${total != null ? total : rows.length} records${rows.length ? ` (sampled ${rows.length}, ${oldest} to ${newest})` : ''}.`);
      log(`    record fields: ${[...rec].sort().join(', ') || 'none'}`);
      log(`    property fields: ${[...props].sort().join(', ') || 'none'}`);
      log(`    actors: ${Object.entries(actors).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'} · subjects: ${Object.entries(subj).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
    } catch (e) { log(`  ${d.name}: could not be read (${String(e.message).replace(/^.*?: /, '')}).`); }
  }
  // 3. a case's own date fields (names only) — e.g. an original due date kept next to the current one
  try {
    const body = await get('/cases?Page=1&Limit=5', 'reading 5 cases (field names only)');
    const rows = body && Array.isArray(body.data) ? body.data : [];
    const names = new Set(); rows.forEach(r => keyNames(r, '', 0, names));
    const dated = [...names].filter(n => DATEISH.test(n) || /reason|history|log|audit|change/i.test(n)).sort();
    log(`\nDate / reason / history field NAMES on a case (${rows.length} read): ${dated.join(', ') || 'none'}.`);
    if (rows[0] && rows[0].id) {
      const one = await get(`/cases/${encodeURIComponent(String(rows[0].id))}`, 'reading one case (field names only)');
      const n1 = [...keyNames(one && one.data ? one.data : one)].filter(n => DATEISH.test(n) || /reason|history|log|audit|change/i.test(n)).sort();
      log(`  …on a single case read: ${n1.join(', ') || 'none'}.`);
    }
  } catch (e) { log(`\nCase fields: could not be read (${String(e.message).replace(/^.*?: /, '')}).`); }
}
main().catch(e => { console.log(`::error::${String(e && e.message || e).slice(0, 200)}`); process.exit(1); });
