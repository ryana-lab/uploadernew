// ════════════════════════════════════════════════════════════════════════════
//  Pilot LMS → Supabase: the morning pull
//
//  Runs the two saved Query Studio reports in Pilot (invoices and production)
//  for yesterday plus the days before it, ONE DAY PER REQUEST, and loads them
//  through the SAME database loaders the dashboard uses, in the same order.
//  Re-running is always safe: invoice lines already stored are skipped by
//  fingerprint, and production tasks already stored are updated, not added.
//
//  THIS REPO IS PUBLIC, SO ITS LOGS ARE PUBLIC. This script prints only dates,
//  counts and step names — never a name, an address, a figure or a row.
//
//  Needs (GitHub → Settings → Secrets and variables → Actions):
//    PILOT_API_KEY        a Pilot service-account key (read-only role)
//    AUTOMATION_EMAIL     the Supabase login made for this job
//    AUTOMATION_PASSWORD
//    SUPABASE_URL, SUPABASE_KEY   the publishable values the dashboard uses
//  Optional:
//    INVOICE_REPORT       saved report name in Pilot     (default "JG")
//    PRODUCTION_REPORT    saved report name in Pilot     (default "Per-Employee New")
//    DAYS_BACK            invoice days to pull, ending END_DATE (default 3)
//    PROD_DAYS_BACK       production days to re-check, ending END_DATE (default 14) —
//                         a task scanned in today is often finished days later, and
//                         re-reading it records the completion
//    END_DATE             last day to pull, YYYY-MM-DD   (default today, Chicago time)
//    DRY_RUN=1            fetch and check only — load nothing
//    STATUS_FILE          where to write the counts-only run summary
//    PILOT_API_BASE       default https://api.pilotlms.com/api/v1
//    CASES=0              skip the case pull (the Daily Report's data)
//    CASES_DAYS_BACK      cases entered in the last N days (default 21; up to 400 for a first fill)
//    REMAKE_LOOKUPS_MAX   remakes whose original case is looked up per run (default 150)
//    REFRESH_MAX          cases that left production since the last pull, re-read one by one (default 400)
//    HOLD_EVENTS=0        skip reading Pilot's hold events (the Hold tab's history)
//    HOLD_EVENTS_MAX_PAGES  pages of 200 events read per hold event (default 40)
//    CASE_EVENTS=0        skip reading Pilot's due-date changes and the events that explain them (DL214)
//    CASE_EVENTS_HOURS    how far back each run looks for them (default 48; the database keeps each once)
//    CASE_EVENTS_MAX_PAGES  pages of 200 read per event type (default 5)
//
//  THE DAILY REPORT'S CASES (Dec 2026). Besides the two saved reports, the pull reads
//  Pilot's case list (GET /cases): every case entered in the last CASES_DAYS_BACK days,
//  plus every case still in production. For each case it keeps ONLY: dates (entered,
//  released to production, due, ship-by, shipped, invoiced), status, hold (reason, since), remake flag,
//  doctor / office / sales rep, and each product line's name, product type, quantity
//  and remake reason. The patient's name, the doctor's and billing notes, custom fields
//  and teeth are never copied out of Pilot's answer — the row is built field by field.
//  For a new remake it also asks for the case it redoes, to know when that one shipped.
//  HOLDS (Dec 2026, the Hold tab): each case's latest hold dates (on / off) and reason are
//  kept, and the database records every hold it sees, one row per hold. Pilot's own "case put
//  on hold" events fill in the past, with their reasons — only the case, the time, the reason
//  and who did it (lab user, automation…) are copied; the log prints counts and field NAMES
//  only. A case the table still has as in production that wasn't in today's lists (it shipped,
//  or was cancelled) is re-read on its own, so its status and hold stay current.
//  DUE-DATE CHANGES (DL214, Dec 2026): Pilot's "Case due date changed" events — the case, when, who (the lab user),
//  the old and new due date and how many days it moved — and, to explain them, the events on the same case around the
//  same time (put on / taken off hold, patient's appointment moved, next round, products added / changed / removed,
//  shipping route, case type, doctor, remake round, a note added). Only the case, the event's name and time, who did it,
//  and a due-date change's dates are copied — never patient, doctor or note text, nor appointment dates. GOING FORWARD
//  ONLY: the database keeps nothing older than when this was switched on. The log prints counts only.
//  The Pilot key needs "Cases read" and "Case Line Items read" for this part. If it is
//  refused, the invoices and production still load and the log says what to change.
//  Node 20+, no dependencies.
// ════════════════════════════════════════════════════════════════════════════
import { writeFileSync } from 'node:fs';

const env = process.env;
const PILOT = (env.PILOT_API_BASE || 'https://api.pilotlms.com/api/v1').replace(/\/+$/, '');
const INVOICE_REPORT = env.INVOICE_REPORT || 'JG';
const PRODUCTION_REPORT = env.PRODUCTION_REPORT || 'Per-Employee New';
const DAYS_BACK = Math.max(1, Math.min(31, parseInt(env.DAYS_BACK || '3', 10) || 3));
const PROD_DAYS_BACK = Math.max(1, Math.min(31, parseInt(env.PROD_DAYS_BACK || '14', 10) || 14));
const DRY_RUN = /^(1|true|yes)$/i.test(env.DRY_RUN || '');
const CHUNK = 2000;   // rows per staging request — the dashboard's size
const clampInt = (v, lo, hi, dflt) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt; };
const CASES_ON = !/^(0|false|no|off)$/i.test(env.CASES || '1');
const CASES_DAYS_BACK = clampInt(env.CASES_DAYS_BACK, 1, 400, 21);
const CASES_PAGE = clampInt(env.CASES_PAGE, 10, 500, 100);
const CASES_MAX_PAGES = clampInt(env.CASES_MAX_PAGES, 1, 2000, 600);
const REMAKE_LOOKUPS_MAX = clampInt(env.REMAKE_LOOKUPS_MAX, 0, 5000, 150);
const REFRESH_MAX = clampInt(env.REFRESH_MAX, 0, 5000, 400);
const HOLD_EVENTS_ON = !/^(0|false|no|off)$/i.test(env.HOLD_EVENTS || '1');
const HOLD_EVENTS_MAX_PAGES = clampInt(env.HOLD_EVENTS_MAX_PAGES, 1, 500, 40);
const CASE_EVENTS_ON = !/^(0|false|no|off)$/i.test(env.CASE_EVENTS || '1');   // DL214
const CASE_EVENTS_HOURS = clampInt(env.CASE_EVENTS_HOURS, 1, 24 * 14, 48);
const CASE_EVENTS_MAX_PAGES = clampInt(env.CASE_EVENTS_MAX_PAGES, 1, 100, 5);
const CASE_EVENT_TYPES = ['case_due_date_changed', 'case_appointment_date_changed', 'case_round_changed', 'case_taken_off_hold', 'case_put_on_hold',
  'case_product_added', 'case_product_removed', 'case_product_changed', 'case_shipping_route_changed', 'case_type_changed',
  'case_customer_changed', 'case_remake_round_changed', 'case_note_added'];
// DL121 (Dec 2026): the hourly run during the workday — CASES ONLY (no invoice or production report), so new cases,
// holds and shipments reach the dashboard within the hour. The full pull (overnight and early morning) is unchanged.
const CASES_ONLY = /^(1|true|yes)$/i.test(env.CASES_ONLY || '');
const PRICELISTS_ON = !/^(0|false|no)$/i.test(env.PRICELISTS || '');   // DL151: which price list each customer is on (daily runs)

// The invoice loader reads exactly these names (salesly_lab_bridge.sql). The
// reports spell some differently ("Remake_Percent"), so columns are matched
// ignoring case and anything the loader doesn't read is left out.
const INVOICE_COLS = ['Case_Number', 'Case_Status', 'Case_Received_Date', 'Days_On_Hold', 'On_Hold_Reason', 'Tooth_Number', 'Shade',
  'Dentist_Last_Name', 'Dentist_First_Name', 'Invoice_Date', 'Quantity', 'Unit_Price', 'phone', 'Net_Cost', 'Product_ID', 'Product_Name',
  'email', 'address', 'Scanner_Source', 'Transaction_Type', 'Remake', 'Product_Remake', 'Remake_Qty', 'Remake_Discount', 'Remake_percent',
  'Remake_Reason', 'Shipped', 'state', 'city', 'dd', 'pracname', 'Put_On_Hold_Date', 'Put_Off_Hold_Date',
  // the NEW JG layout (Nov 2026): price before credit, and the credit applied — case-level credits
  'Gross_Cost', 'Credit_Discount_Amount'];
// The production loader reads these (salesly_production_tasks.sql). "patient"
// is NOT among them: patient names are dropped here, before anything is sent.
const PRODUCTION_COLS = ['employee', 'attribution', 'workstation', 'department', 'scan_in_date', 'started_at', 'resolved_at', 'is_completed',
  'task_id', 'task_name', 'case_number', 'product_name', 'product_type', 'units', 'planned_minutes', 'subtask_id', 'subtask_name',
  'subtask_is_completed'];

const log = (...a) => console.log(...a);
const fail = msg => { throw new Error(msg); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── dates: Chicago calendar days ────────────────────────────────────────────
function chicagoToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
function daysToPull(n) {
  // the window ends TODAY (Chicago): the 11 pm run then captures the day it runs on,
  // and the morning run completes it. Re-sending a day is harmless — the loader
  // recognises lines it already has.
  const end = /^\d{4}-\d{2}-\d{2}$/.test(env.END_DATE || '') ? env.END_DATE : chicagoToday();
  return Array.from({ length: n }, (_, i) => addDays(end, i - n + 1));
}
// "2026-10-21", "2026-10-21T00:00:00" or "10/21/2026" → "2026-10-21"
function dayOf(v) {
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return '';
}

// ── HTTP with retries (rate limits and brief outages) ───────────────────────
async function http(url, opts, what) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try { res = await fetch(url, opts); }
    catch (e) { if (attempt < 4) { await sleep(2000 * attempt); continue; } fail(`${what}: network error`); }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(3000 * attempt); continue; }
    const text = await res.text();
    let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      // Error bodies can echo data back, so only the status and a code are
      // printed — except our own loaders' fixed messages, which carry no data.
      const msg = String((body && (body.message || body.msg || body.error_description)) || '');
      const KNOWN = [[/Admins only/i, "the job's Supabase login is not an admin — set its role to admin in the reps table"],
                     [/invalid_grant|Invalid login credentials/i, 'AUTOMATION_EMAIL / AUTOMATION_PASSWORD were not accepted'],
                     [/staging is empty|stage is empty/i, 'nothing reached the staging table']];
      const hit = KNOWN.find(([re]) => re.test(msg) || re.test(String(body && body.error || '')));
      const code = body && (body.code || body.error_code || body.error) ? ` (${String(body.code || body.error_code || body.error).slice(0, 40)})` : '';
      fail(`${what}: HTTP ${res.status}${code}${hit ? ' — ' + hit[1] : ''}`);
    }
    return body;
  }
}

// ── Pilot ───────────────────────────────────────────────────────────────────
const pilotHeaders = () => ({ 'X-Api-Key': env.PILOT_API_KEY, Accept: 'application/json' });
async function findReport(name) {
  const body = await http(`${PILOT}/insights?query=${encodeURIComponent(name)}&limit=100`, { headers: pilotHeaders() }, `finding report "${name}"`);
  const list = (body && Array.isArray(body.data)) ? body.data : [];
  const exact = list.filter(x => String(x.name || '').trim().toLowerCase() === name.trim().toLowerCase());
  if (exact.length === 1) return exact[0].id;
  if (!exact.length) fail(`report "${name}" not found in Pilot — check INVOICE_REPORT / PRODUCTION_REPORT and the service account's access`);
  fail(`${exact.length} reports in Pilot are named "${name}" — rename one so the name is unique`);
}
async function runReport(id, name, from, to) {
  const span = from === to ? from : `${from} → ${to}`;
  const url = `${PILOT}/insights/${encodeURIComponent(id)}/data?dateFilter=${encodeURIComponent(from + 'rangeTo' + to)}`;
  const body = await http(url, { headers: pilotHeaders() }, `running "${name}" for ${span}`);
  if (!body) fail(`"${name}" for ${span}: empty response`);
  if (body.errorMessage) fail(`"${name}" for ${span}: Pilot could not run the report`);
  const data = body.sqlData || body.behaviorData;
  if (!data || !Array.isArray(data.columns)) fail(`"${name}" is not a table (SQL) report — the job needs the Query Studio table version`);
  // A run returns at most 5,000 rows. If Pilot says it cut the result off, stop
  // rather than load days that may be incomplete.
  if (data.truncated) fail(`"${name}" returned over 5,000 rows and Pilot cut it off — set its saved date range to the last 7 days`);
  const cols = data.columns.map(c => String(typeof c === 'object' && c ? (c.name ?? c.label ?? '') : c));
  return (data.rows || []).map(r => Object.fromEntries(cols.map((c, i) => [c, Array.isArray(r) ? r[i] : r[c]])));
}

// Pilot's SQL reports ignore the requested dates when their SQL sets its own
// range, so keep only lines dated inside the window — never more, never twice.
function inWindow(rows, col, days, what) {
  const want = new Set(days), seen = new Map(); const kept = [];
  rows.forEach(r => { const d = dayOf(r[col]); seen.set(d || '(no date)', (seen.get(d || '(no date)') || 0) + 1); if (want.has(d)) kept.push(r); });
  const outside = rows.length - kept.length, ds = [...seen.keys()].filter(d => d !== '(no date)').sort();
  if (outside) log(`  ${what}: Pilot sent ${rows.length} rows dated ${ds[0]} → ${ds[ds.length - 1]}; kept the ${kept.length} inside ${days[0]} → ${days[days.length - 1]}, ignored ${outside} outside it (the report's own date range overrides the request).`);
  return { kept, perDay: days.map(d => [d, seen.get(d) || 0]) };
}

// keep only the loader's columns, matched ignoring case; values as text
function shape(rows, wanted) {
  if (!rows.length) return { rows: [], missing: [] };
  const byLower = new Map(Object.keys(rows[0]).map(k => [k.trim().toLowerCase(), k]));
  const map = wanted.map(w => [w, byLower.get(w.toLowerCase())]);
  const missing = map.filter(([, src]) => !src).map(([w]) => w);
  return {
    rows: rows.map(r => Object.fromEntries(map.map(([w, src]) => [w, src == null || r[src] == null ? '' : String(r[src])]))),
    missing
  };
}

// ── Supabase (signed in as the job's own login) ─────────────────────────────
let token = null;
async function signIn() {
  const body = await http(`${env.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: env.SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: env.AUTOMATION_EMAIL, password: env.AUTOMATION_PASSWORD })
  }, 'signing in to Supabase');
  if (!body || !body.access_token) fail('signing in to Supabase: no session returned');
  token = body.access_token;
}
async function rpc(name, args) {
  return http(`${env.SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {})
  }, `database step ${name}`);
}

// ── Pilot cases → the Daily Report ──────────────────────────────────────────
const str = v => (v == null ? '' : String(v)).trim();
const numOr0 = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const tsOrNull = v => { const t = str(v); return t && !isNaN(Date.parse(t)) ? t : null; };
// ONE case → the row the database keeps. Built field by field from a whitelist, so nothing
// else in Pilot's answer (patient, notes, custom fields, teeth…) can come along.
function caseRow(c) {
  const items = (Array.isArray(c.caseLineItems) ? c.caseLineItems : [])
    .filter(li => li && (li.productType == null || li.productType === 'Product'))        // no materials, no shipping
    .map(li => {
      const it = { p: str(li.productName || (li.product && li.product.name)), t: str(li.product && li.product.productType), q: numOr0(li.productQuantity) };
      if (li.isRemake) { it.r = true; it.rr = str(li.remakeReason); }
      return it;
    });
  const cu = c.customer || {};
  return {
    case_id: str(c.id), case_number: str(c.caseNumber), status: str(c.status), is_remake: !!c.isRemake,
    remake_round: Number.isFinite(Number(c.remakeRound)) ? Number(c.remakeRound) : null,
    created_at: tsOrNull(c.createdAt), released_at: tsOrNull(c.scheduledDate), due_at: tsOrNull(c.dueDate),
    ship_by_at: tsOrNull(c.autoShipByDate), shipped_at: tsOrNull(c.shippedDate), invoiced_at: tsOrNull(c.invoicedDate),
    is_on_hold: !!c.isOnHold, hold_reason: str(c.holdReason), put_on_hold_at: tsOrNull(c.putOnHoldDate), put_off_hold_at: tsOrNull(c.putOffHoldDate), case_type: str(c.caseType),
    customer_name: str(cu.name), doctor_name: str(cu.doctor && cu.doctor.name), office_name: str(cu.office && cu.office.name),
    office_group: str(cu.office && cu.office.group), sales_rep: str(cu.salesRep && cu.salesRep.fullName),
    units: items.reduce((t, i) => t + i.q, 0), items
  };
}
const caseHint = e => /HTTP 40[13]/.test(String(e && e.message)) ? ' — the Pilot service account needs "Cases read" and "Case Line Items read" (Pilot → Settings → Service Accounts → its role)' : '';
// one listing of /cases, page by page. Sorted newest-entered first, so it can stop at the window's start
// even if Pilot ignores the date filter.
async function listCases(params, what, sinceIso) {
  const out = []; let page = 1, total = null, sortedOk = true, prevT = Infinity;
  for (;;) {
    const q = new URLSearchParams({ ...params, Page: String(page), Limit: String(CASES_PAGE) });
    const body = await http(`${PILOT}/cases?${q}`, { headers: pilotHeaders() }, `reading ${what} (page ${page})`);
    const rows = body && Array.isArray(body.data) ? body.data : [];
    if (body && body.meta && body.meta.totalCount != null) total = Number(body.meta.totalCount);
    let older = false;
    for (const r of rows) {
      const t = Date.parse(r && r.createdAt);
      if (Number.isFinite(t)) { if (t > prevT + 1000) sortedOk = false; prevT = t; if (sinceIso && t < Date.parse(sinceIso)) older = true; }
      out.push(r);
    }
    if (!rows.length) break;
    if (sinceIso && older && sortedOk) break;                        // past the window's start
    const per = (body.meta && Number(body.meta.limit)) || CASES_PAGE;
    if (total != null && page * per >= total) break;
    if (page >= (sortedOk ? CASES_MAX_PAGES : 100)) { log(`  ${what}: stopped after ${page} pages${sortedOk ? '' : ' (Pilot did not sort by entry date, so the page limit is lower)'}.`); break; }
    page++;
  }
  return { rows: out, total, pages: page };
}
async function pullCases(today) {
  const sinceDay = addDays(today, -CASES_DAYS_BACK), sinceIso = sinceDay + 'T05:00:00Z';   // ≈ midnight Chicago
  const groups = JSON.stringify([{ operator: 'AND', filters: [{ property: 'createdAt', condition: '≥', value: sinceIso }] }]);
  const base = { SortColumn: 'createdAt', SortDirection: 'desc' };
  let recent;
  try { recent = await listCases({ ...base, groups }, 'cases entered since ' + sinceDay, sinceIso); }
  catch (e) {
    if (!/HTTP 400/.test(String(e.message))) throw e;              // Pilot didn't take the date filter: sort-and-stop alone
    recent = await listCases(base, 'cases entered since ' + sinceDay + ' (no filter)', sinceIso);
  }
  const live = await listCases({ ...base, filter: 'status:Live' }, 'cases in production', null);
  const byId = new Map();
  for (const c of recent.rows) { const t = Date.parse(c && c.createdAt); if (c && c.id && (!Number.isFinite(t) || t >= Date.parse(sinceIso))) byId.set(c.id, c); }
  let liveOnly = 0;
  for (const c of live.rows) if (c && c.id && c.status === 'Live' && !byId.has(c.id)) { byId.set(c.id, c); liveOnly++; }
  const rows = [...byId.values()].map(caseRow).filter(r => r.case_id);
  const raw = recent.rows.concat(live.rows);
  for (const c of raw) if (c && c.isRemake) { REMAKE_SHAPE.cases++; remakeShape(c, REMAKE_SHAPE.list); }   // DL135: field names only
  await remakeShapeSample(raw);
  return { rows, recentPages: recent.pages, livePages: live.pages, liveOnly, sinceDay, fieldNames: caseFieldNames(raw) };
}
// Dec 11 (DL129): which of Pilot's fields could say a case is OUTSOURCED — field NAMES and how many of the cases read
// (entered lately, or in production) have each one filled. Never a value (the one exception: the statuses, which are Pilot's own words).
const OUTSOURCE_HINT = /outsourc|vendor|partner|supplier|sub.?lab|manufactur|location|station|task|step|stage|workflow|route|sent|external|third/i;
function caseFieldNames(cases) {
  const top = new Map(), item = new Map(), statuses = new Map();
  const filled = v => v != null && v !== '' && v !== false && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
  const walk = (o, m, pre, depth) => { if (!o || typeof o !== 'object' || depth > 2) return;
    for (const k of Object.keys(o)) { const name = pre + k, v = o[k];
      if (OUTSOURCE_HINT.test(name)) m.set(name, (m.get(name) || 0) + (filled(v) ? 1 : 0));
      if (v && typeof v === 'object' && !Array.isArray(v) && !/customer|patient|doctor|office|address|contact|user|employee/i.test(k)) walk(v, m, name + '.', depth + 1); } };
  for (const c of cases || []) {
    if (!c) continue; walk(c, top, '', 0);
    if (c.status) statuses.set(String(c.status), (statuses.get(String(c.status)) || 0) + 1);
    for (const li of (Array.isArray(c.caseLineItems) ? c.caseLineItems : [])) walk(li, item, 'caseLineItems.', 1);
  }
  const fmt = m => [...m.entries()].map(([k, n]) => `${k} (${n} filled)`).join(', ') || 'none';
  return `on cases: ${fmt(top)}; on their line items: ${fmt(item)}; statuses: ${[...statuses.entries()].map(([k, n]) => k + ' ' + n).join(', ') || '—'}`;
}
// Dec 14 (DL135): does Pilot say WHICH TEETH of a line were remade? The field NAMES on remake cases' line items (and
// inside what they hold — teeth, say), with how many came back filled and how many are true. Never a value; nothing
// under a patient, customer, doctor, office, note or instruction is even looked at.
const REMAKE_SHAPE = { list: new Map(), detail: new Map(), cases: 0, detailCases: 0 };
const REMAKE_SHAPE_SAMPLE = 8;   // recent multi-line remakes read one by one for the check (GET /cases/{id})
function remakeShape(c, m) {
  if (!c || typeof c !== 'object') return;
  const skip = /patient|customer|doctor|office|address|contact|user|employee|note|comment|instruction|name$/i;
  const add = (name, v) => { const e = m.get(name) || m.set(name, { n: 0, t: 0 }).get(name);
    if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) e.n++; if (v === true) e.t++; };
  const walkObj = (o, pre, depth) => { if (!o || typeof o !== 'object' || depth > 4) return;
    for (const k of Object.keys(o)) { if (skip.test(k)) continue; const name = pre + k, v = o[k]; add(name, v);
      if (Array.isArray(v)) { for (const x of v.slice(0, 60)) if (x && typeof x === 'object') walkObj(x, name + '[].', depth + 1); }
      else if (v && typeof v === 'object') walkObj(v, name + '.', depth + 1); } };
  for (const k of Object.keys(c)) if (/remake|tooth|teeth/i.test(k) && !skip.test(k)) { add(k, c[k]); if (c[k] && typeof c[k] === 'object') walkObj(Array.isArray(c[k]) ? { '[]': c[k] } : c[k], k + '.', 1); }
  for (const li of (Array.isArray(c.caseLineItems) ? c.caseLineItems : [])) walkObj(li, 'caseLineItems[].', 0);
}
function remakeShapeReport() {
  const fmt = m => [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, e]) => `${k} (${e.n}${e.t ? `, ${e.t} true` : ''})`).join(', ') || 'none';
  return `from ${REMAKE_SHAPE.cases} remake case${REMAKE_SHAPE.cases === 1 ? '' : 's'} in the lists: ${fmt(REMAKE_SHAPE.list)}` +
         ` || from ${REMAKE_SHAPE.detailCases} read one by one: ${fmt(REMAKE_SHAPE.detail)}`;
}
// …and kept in the dashboard's settings (names and counts only), so the answer can be read without opening this log
async function remakeShapeSave() {
  if (!token || !REMAKE_SHAPE.cases) return;
  try {
    await fetch(`${env.SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/app_settings?on_conflict=key`, {
      method: 'POST', headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ key: 'pilot_remake_fields', value: JSON.stringify({ at: new Date().toISOString(), report: remakeShapeReport() }) }]) });
  } catch (e) { /* optional */ }
}
async function remakeShapeSample(raw) {
  const pick = (raw || []).filter(c => c && c.isRemake && Array.isArray(c.caseLineItems) && c.caseLineItems.length >= 2).slice(0, REMAKE_SHAPE_SAMPLE);
  for (const c of pick) {
    try { const d = await http(`${PILOT}/cases/${encodeURIComponent(str(c.id))}`, { headers: pilotHeaders() }, 'reading a remake (field check)');
          REMAKE_SHAPE.detailCases++; remakeShape(d, REMAKE_SHAPE.detail); } catch (e) { /* counts only — a miss is fine */ }
  }
}
// counts only: how often each field came back filled (no values are ever printed)
function caseFieldReport(rows) {
  const pct = f => rows.length ? Math.round(100 * rows.filter(f).length / rows.length) + '%' : '—';
  const lines = rows.flatMap(r => r.items), remade = lines.filter(i => i.r);
  return `released ${pct(r => r.released_at)}, ship-by ${pct(r => r.ship_by_at)}, shipped ${pct(r => r.shipped_at)}, due ${pct(r => r.due_at)}, ` +
         `doctor ${pct(r => r.doctor_name)}, office ${pct(r => r.office_name)}, product lines ${pct(r => r.items.length)}; ` +
         `product type on ${lines.length ? Math.round(100 * lines.filter(i => i.t).length / lines.length) + '%' : '—'} of lines; ` +
         `${rows.filter(r => r.is_remake || r.items.some(i => i.r)).length} remakes, reason on ${remade.length ? Math.round(100 * remade.filter(i => i.rr).length / remade.length) + '%' : '—'} of remade lines`;
}
// a new remake: which case does it redo, and when did that one ship?
async function findOriginals(rows, todayDay) {
  const lookback = Date.parse(addDays(todayDay, -Math.max(7, Math.min(CASES_DAYS_BACK, 400))) + 'T05:00:00Z');
  const want = rows.filter(r => r.is_remake && Date.parse(r.created_at || 0) >= lookback).map(r => r.case_id);
  if (!want.length || !REMAKE_LOOKUPS_MAX) return { asked: 0, found: 0, failed: 0 };
  let need = want;
  try { const res = await rpc('lab_cases_need_original', { p_ids: want }); if (Array.isArray(res)) need = res; } catch (e) { /* ask for all */ }
  need = need.slice(0, REMAKE_LOOKUPS_MAX);
  const byId = new Map(rows.map(r => [r.case_id, r]));
  let found = 0, failed = 0;
  for (const id of need) {
    try {
      const c = await http(`${PILOT}/cases/${encodeURIComponent(id)}`, { headers: pilotHeaders() }, 'reading a remake');
      const orig = c && str(c.linkedToCaseId);
      if (!orig) continue;
      const o = await http(`${PILOT}/cases/${encodeURIComponent(orig)}`, { headers: pilotHeaders() }, "reading a remake's original case");
      const r = byId.get(id); if (!r) continue;
      r.linked_to_case_id = orig; r.original_shipped_at = tsOrNull(o && o.shippedDate);
      if (r.original_shipped_at) found++;
    } catch (e) { failed++; }
  }
  return { asked: need.length, found, failed };
}

// a case the table still has as in production but that wasn't in today's lists: it shipped, was
// invoiced or cancelled since. Re-read each one (GET /cases/{id}) — status, dates and hold only.
async function refreshLeftProduction(seen) {
  if (!REFRESH_MAX) return { asked: 0 };
  let open = [];
  try { const res = await rpc('lab_cases_open_ids'); if (Array.isArray(res)) open = res; } catch (e) { return { asked: 0, error: 'could not list open cases' }; }
  const need = open.filter(id => id && !seen.has(id)), ask = need.slice(0, REFRESH_MAX), rows = [];
  let gone = 0, failed = 0;
  for (const id of ask) {
    try {
      const c = await http(`${PILOT}/cases/${encodeURIComponent(id)}`, { headers: pilotHeaders() }, 'reading a case that left production');
      if (!c || !c.id) { failed++; continue; }
      rows.push({ case_id: str(c.id), status: str(c.status), due_at: tsOrNull(c.dueDate), ship_by_at: tsOrNull(c.autoShipByDate), shipped_at: tsOrNull(c.shippedDate),
        invoiced_at: tsOrNull(c.invoicedDate), is_on_hold: !!c.isOnHold, hold_reason: str(c.holdReason), put_on_hold_at: tsOrNull(c.putOnHoldDate), put_off_hold_at: tsOrNull(c.putOffHoldDate) });
    } catch (e) {
      if (/HTTP 404/.test(String(e.message))) { rows.push({ case_id: id, status: 'Deleted', is_on_hold: false }); gone++; } else failed++;
    }
  }
  let updated = 0;
  for (let i = 0; i < rows.length; i += 200) { const r = await rpc('lab_cases_refresh', { p_rows: rows.slice(i, i + 200) }); updated += Number(r && r.updated || 0); }
  return { asked: ask.length, waiting: need.length - ask.length, updated, gone, failed };
}
// Pilot's hold events (its analytics events whose name has "hold", e.g. case_put_on_hold), newest first,
// back to the window's start. Only the case, the time, the hold reason and who did it are kept.
const parseMaybe = v => { if (v && typeof v === 'object') return v; try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch { return null; } };
const pickReason = p => { if (!p) return null; for (const k of Object.keys(p)) if (/hold.?reason|^reason$/i.test(k) && typeof p[k] === 'string' && p[k].trim()) return p[k].trim().slice(0, 120); return null; };
async function pullHoldEvents(sinceIso) {
  const out = { defs: [], on: [], off: [], keys: new Set(), skipped: '' };
  let defs;
  try { defs = await http(`${PILOT}/analytics/events/definitions`, { headers: pilotHeaders() }, "reading Pilot's event list"); }
  catch (e) { out.skipped = String(e.message).replace(/^.*?: /, '').slice(0, 80); return out; }
  const list = Array.isArray(defs) ? defs : (defs && Array.isArray(defs.data) ? defs.data : []);
  const holdDefs = list.filter(d => d && d.name && /hold/i.test(d.name + ' ' + (d.displayName || '')) && (!d.subjectType || /^case$/i.test(d.subjectType)) && d.isActive !== false);
  if (!holdDefs.length) { out.skipped = 'no hold events in Pilot\'s event list'; return out; }
  const since = Date.parse(sinceIso);
  for (const d of holdDefs) {
    const kind = /(off|remov|releas|resum|lift|clear|unhold|taken)/i.test(d.name + ' ' + (d.displayName || '')) ? 'off' : 'on';
    let n = 0, note = '';
    for (let page = 1; page <= HOLD_EVENTS_MAX_PAGES; page++) {
      let body;
      try { body = await http(`${PILOT}/analytics/events/definitions/${encodeURIComponent(d.name)}/records?page=${page}&limit=200`, { headers: pilotHeaders() }, `reading ${d.name}`); }
      catch (e) { note = ' — ' + String(e.message).replace(/^.*?: /, '').slice(0, 60); break; }
      const rows = body && Array.isArray(body.data) ? body.data : [];
      let older = false;
      for (const r of rows) {
        const t = tsOrNull(r && r.timestamp); if (!t) continue;
        if (Date.parse(t) < since) { older = true; continue; }
        if (r.subjectType && !/^case$/i.test(String(r.subjectType))) continue;
        const id = str(r.subjectId); if (!id) continue;
        const p = parseMaybe(r.properties);
        if (p) Object.keys(p).forEach(k => out.keys.add(k));
        if (kind === 'on') out.on.push({ case_id: id, at: t, reason: pickReason(p), actor: str(r.actorType).slice(0, 40) || null });
        else out.off.push({ case_id: id, at: t });
        n++;
      }
      if (!rows.length || older) break;
      const total = body && body.meta && Number(body.meta.totalCount);
      if (total && page * 200 >= total) break;
      if (page === HOLD_EVENTS_MAX_PAGES) note = ` — stopped at ${page} pages`;
    }
    out.defs.push(`${d.name} (${kind === 'on' ? 'put on hold' : 'off hold'}): ${n}${note}`);
  }
  return out;
}

// DL214: Pilot's due-date changes and the events that explain them — a fixed set of fields per event, nothing else.
const byOf = v => { if (v == null) return null; if (typeof v === 'object') v = v.fullName || v.name || v.displayName || v.email || v.id; const t = str(v); return t ? t.slice(0, 80) : null; };
const byShape = v => !v ? 'none' : /^[0-9a-f-]{20,}$/i.test(v) ? 'id' : /@/.test(v) ? 'email' : 'name';
function caseEventRow(name, r) {
  if (!r || (r.subjectType && !/^case$/i.test(String(r.subjectType)))) return null;
  const id = str(r.id), case_id = str(r.subjectId), at = tsOrNull(r.timestamp); if (!id || !case_id || !at) return null;
  const p = parseMaybe(r.properties) || {};
  const row = { id, name, case_id, at, actor: str(r.actorType).slice(0, 40) || null, by: byOf(p.performedBy) };
  if (name === 'case_due_date_changed') Object.assign(row, { due_from: str(p.previousDueDate) || null, due_to: str(p.dueDate) || null,
    days: p.daysMoved == null ? null : String(p.daysMoved), later: typeof p.movedLater === 'boolean' ? String(p.movedLater) : null });
  if (p.round != null && /^\d{1,4}$/.test(String(p.round))) row.round = String(p.round);
  return row;
}
async function pullCaseEvents(sinceIso) {
  const since = Date.parse(sinceIso), out = { rows: [], per: [], shapes: {} };
  for (const name of CASE_EVENT_TYPES) {
    let n = 0, note = '';
    for (let page = 1; page <= CASE_EVENTS_MAX_PAGES; page++) {
      let body;
      try { body = await http(`${PILOT}/analytics/events/definitions/${encodeURIComponent(name)}/records?page=${page}&limit=200`, { headers: pilotHeaders() }, `reading ${name}`); }
      catch (e) { note = ' (' + String(e.message).replace(/^.*?: /, '').slice(0, 40) + ')'; break; }
      const rows = body && Array.isArray(body.data) ? body.data : [];
      let older = false;
      for (const r of rows) {
        const t = Date.parse(r && r.timestamp); if (!Number.isFinite(t)) continue;
        if (t < since) { older = true; continue; }
        const row = caseEventRow(name, r); if (!row) continue;
        out.rows.push(row); n++;
        if (name === 'case_due_date_changed') { const k = byShape(row.by); out.shapes[k] = (out.shapes[k] || 0) + 1; }
      }
      if (!rows.length || older) break;
      const total = body && body.meta && Number(body.meta.totalCount);
      if (total && page * 200 >= total) break;
      if (page === CASE_EVENTS_MAX_PAGES) note = ' (page limit)';
    }
    out.per.push(`${name.replace(/^case_/, '')} ${n}${note}`);
  }
  return out;
}

// ── main ────────────────────────────────────────────────────────────────────
const status = { ran_at: new Date().toISOString(), ok: false, dry_run: DRY_RUN, days: [], invoices: {}, production: {} };
async function main() {
  const need = ['PILOT_API_KEY', 'AUTOMATION_EMAIL', 'AUTOMATION_PASSWORD', 'SUPABASE_URL', 'SUPABASE_KEY'].filter(k => !env[k]);
  if (need.length) fail('missing secrets: ' + need.join(', '));
  if (CASES_ONLY) {   // DL121: the hourly run — cases only
    const lastDay = daysToPull(1)[0]; status.mode = 'cases-only'; status.days = [lastDay];
    log(`Pilot cases-only pull — entered in the last ${CASES_DAYS_BACK} days plus everything still in production${DRY_RUN ? ' — DRY RUN, nothing will be loaded' : ''}`);
    if (DRY_RUN) { const pc = await pullCases(lastDay); status.cases = { fetched: pc.rows.length }; log(`Cases: ${pc.rows.length} read. Dry run complete — nothing loaded.`); status.ok = true; return; }
    await signIn(); log('Signed in to Supabase.');
    await loadCases(lastDay);
    status.ok = true; log('Done.'); return;
  }
  const days = daysToPull(DAYS_BACK), prodDays = daysToPull(PROD_DAYS_BACK); status.days = days; status.production_days = [prodDays[0], prodDays[prodDays.length - 1]];
  log(`Pilot pull — invoices ${days[0]} → ${days[days.length - 1]} (${days.length} days), production ${prodDays[0]} → ${prodDays[prodDays.length - 1]} (${prodDays.length} days)${DRY_RUN ? ' — DRY RUN, nothing will be loaded' : ''}`);

  const invId = await findReport(INVOICE_REPORT), prodId = await findReport(PRODUCTION_REPORT);
  log(`Found both reports in Pilot.`);

  // fetch: ONE request per report for the whole window
  let invMissing = new Set(), prodMissing = new Set(), patientDropped = false;
  const si = shape(await runReport(invId, INVOICE_REPORT, days[0], days[days.length - 1]), INVOICE_COLS);
  si.missing.forEach(m => invMissing.add(m));
  const invW = inWindow(si.rows, 'Invoice_Date', days, 'invoices');
  const inv = invW.kept;
  invW.perDay.forEach(([d, n]) => log(`  invoices   ${d}: ${n} lines`));
  const rp = await runReport(prodId, PRODUCTION_REPORT, prodDays[0], prodDays[prodDays.length - 1]);
  if (rp.length && Object.keys(rp[0]).some(k => /patient/i.test(k))) patientDropped = true;
  const sp = shape(rp, PRODUCTION_COLS);   // "patient" isn't a wanted column, so it never leaves this step
  sp.missing.forEach(m => prodMissing.add(m));
  const prodW = inWindow(sp.rows, 'scan_in_date', prodDays, 'production');
  const prod = prodW.kept;
  log(`  production ${prodDays[0]} → ${prodDays[prodDays.length - 1]}: ${prod.length} rows (${prod.filter(r => /^(yes|true|1)$/i.test(String(r.is_completed))).length} complete)`);
  if (patientDropped) log('Patient column removed from production rows before loading.');
  // missing optional columns are fine; missing key ones are not
  const invKey = ['Case_Number', 'Invoice_Date', 'Product_Name', 'Net_Cost', 'Dentist_Last_Name', 'pracname'].filter(c => invMissing.has(c));
  const prodKey = ['employee', 'task_id', 'scan_in_date', 'units'].filter(c => prodMissing.has(c));
  if (invKey.length) fail(`the invoice report is missing columns the loader needs: ${invKey.join(', ')}`);
  if (prodKey.length) fail(`the production report is missing columns the loader needs: ${prodKey.join(', ')}`);
  if (invMissing.size) log(`Note: invoice report has no ${[...invMissing].join(', ')} (left blank).`);

  if (DRY_RUN) {
    status.ok = true; status.invoices.fetched = inv.length; status.production.fetched = prod.length;
    if (CASES_ON) {
      try {
        const pc = await pullCases(days[days.length - 1]);
        log(`Cases (Daily Report): ${pc.rows.length} — entered since ${pc.sinceDay} (${pc.recentPages} pages) plus ${pc.liveOnly} older still in production (${pc.livePages} pages).`);
        log(`  Fields filled: ${caseFieldReport(pc.rows)}.`); log(`  Fields that could mark an outsourced case (names only): ${pc.fieldNames}.`);
        log(`  Remake line-item fields (names only — which teeth were remade?): ${remakeShapeReport()}.`); await remakeShapeSave();
        status.cases = { fetched: pc.rows.length };
        log(`  Holds: ${pc.rows.filter(r => r.is_on_hold).length} on hold now; ${pc.rows.filter(r => r.put_on_hold_at).length} with a hold date, ${pc.rows.filter(r => r.put_off_hold_at).length} with an off-hold date.`);
        if (HOLD_EVENTS_ON) { const he = await pullHoldEvents(pc.sinceDay + 'T05:00:00Z');
          log(he.skipped ? `  Hold events: not read (${he.skipped}).` : `  Hold events: ${he.defs.join('; ')} — fields: ${[...he.keys].sort().join(', ') || 'none'}.`); }
      } catch (e) { log(`::warning::Cases (Daily Report) could not be read: ${String(e.message).slice(0, 160)}${caseHint(e)}`); status.cases = { error: String(e.message).slice(0, 160) }; }
    }
    if (PRICELISTS_ON) await loadPriceLists(true);   // DL151
    log('Dry run complete — nothing loaded.'); return;
  }

  await signIn();
  log('Signed in to Supabase.');

  // ── invoices: send every line in the window. The loader recognises a line
  //    it already has by its identity (case + product + tooth, within a day) and
  //    UPDATES it — a credit, a $0 remake or a re-dated invoice changes the stored
  //    line instead of adding a second one. Nothing is ever stored twice.
  //    REPLACE: the JG report is a complete export of its days, so once the SQL
  //    is on the NEW layout (it has Gross_Cost), lines no longer in it — voided
  //    invoices, superseded versions — are removed for those days. Never on the
  //    old layout (it has no credit lines), and the database refuses a replace
  //    that would remove more than 10% of a window (a truncated export).
  const newLayout = !invMissing.has('Gross_Cost');
  status.invoices = { fetched: inv.length, loaded: 0, updated: 0, removed: 0, replaced: 0, layout: newLayout ? 'new (with credits)' : 'old' };
  if (inv.length) {
    await rpc('lab_stage_reset');
    for (let i = 0; i < inv.length; i += CHUNK) await rpc('lab_stage_rows', { p_rows: inv.slice(i, i + CHUNK) });
    let batch = null, loaded = 0, updated = 0, removed = 0, replaced = 0, skipped = false;
    for (let guard = 0; guard < 200; guard++) {
      const ch = await rpc('lab_load_chunk', { p_batch: batch, p_source: `pilot-auto ${days[0]}..${days[days.length - 1]}`, p_limit: 4000, p_replace: newLayout });   // 4,000 lines a request: inside the 8-second limit for signed-in requests
      batch = ch.batch_id; loaded += Number(ch.loaded || 0); updated += Number(ch.updated || 0); removed += Number(ch.removed || 0);
      replaced += Number(ch.replaced || 0); skipped = skipped || !!ch.replace_skipped;
      if (ch.done) break;
    }
    Object.assign(status.invoices, { loaded, updated, removed, replaced, replace_skipped: skipped });
    log(`Invoices (${newLayout ? 'new layout, with credits' : 'old layout'}): ${inv.length} lines sent — ${loaded} new, ${updated} already stored (updated)` +
        `${removed - replaced ? `, ${removed - replaced} surplus copies removed` : ''}${replaced ? `, ${replaced} no longer in the export removed` : ''}.`);
    if (skipped) log('WARNING: the database refused to replace these days — over 10% of the stored lines are missing from this export. Check the JG report.');
  } else {
    log('Invoices: Pilot sent no lines for these days.');
  }

  // ── production: one load for the whole window; the loader updates tasks it
  //    already has, so re-reading 14 days records tasks finished since
  let pTouched = 0;
  if (prod.length) {
    await rpc('ptask_stage_reset');
    for (let i = 0; i < prod.length; i += CHUNK) await rpc('ptask_stage_rows', { p_rows: prod.slice(i, i + CHUNK) });
    const res = await rpc('ptask_load', { p_source: `pilot-auto ${prodDays[0]}..${prodDays[prodDays.length - 1]}` });
    pTouched = Number((res && (res.rows ?? res.loaded ?? res.rows_loaded ?? res.touched)) || 0);
  }
  status.production = { fetched: prod.length, loaded: pTouched };
  log(prod.length ? `Production: ${prod.length} rows sent; ${pTouched} task rows added or updated.` : 'Production: no rows for these days.');

  if (CASES_ON) await loadCases(days[days.length - 1]);
  if (PRICELISTS_ON) await loadPriceLists();   // DL151: never stops the run
  status.ok = true;
  log('Done.');
}

// ── DL151: price lists — which one each Pilot customer is on (GET /customers), for Doctor Detail and the email box.
//    Only the customer's ids, doctor, office, state, price list and status are kept (a whitelist, like the cases).
//    DL168 (Dec 16): and the office's shipping address and ZIP — the practice's address, for mailers and box labels
//    (UPS Mail Innovations). Nothing about a patient. A problem here never stops the run; the log shows counts only.
const stateOf = addr => { const m = String(addr || '').match(/\b([A-Z]{2})\s+\d{5}(?:-\d{4})?\b/); return m ? m[1] : ''; };
const zipOf = addr => { const m = String(addr || '').match(/\b[A-Z]{2}\s+(\d{5})(?:-\d{4})?\b/g); return m ? m[m.length - 1].replace(/^[A-Z]{2}\s+/, '').slice(0, 5) : ''; };
// Pilot's shippingAddress is text ("123 Main St, Chicago, IL 60601"); should one come as an object, its parts are joined the same way
const addrStr = a => typeof a === 'string' ? a : a && typeof a === 'object'
  ? [a.line1 || a.address1 || a.addressLine1 || a.street, a.line2 || a.address2 || a.addressLine2,
     [a.city, [a.state || a.stateCode || a.region, a.zip || a.zipCode || a.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ')]
      .map(x => (x == null ? '' : String(x)).trim()).filter(Boolean).join('\n') : '';
const addrText = addr => addrStr(addr).replace(/\r/g, '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, 300);
function customerRow(c) {
  const d = c && c.doctor || {}, o = c && c.office || {}, pl = c && c.productPriceListLabel || {};
  return { customer_id: str(c && c.id), customer_number: str(c && c.customerNumber), name: str(c && c.name).slice(0, 300),
    doctor_id: str(c && (c.doctorId || d.id)), doctor_name: str(d.name), office_id: str(c && (c.officeId || o.id)), office_name: str(o.name),
    office_group: str(o.group), state: stateOf(addrStr(o.shippingAddress)), zip: zipOf(addrStr(o.shippingAddress)), ship_address: addrText(o.shippingAddress),
    price_list: str(pl.label), status: str(c && c.status) };
}
async function readCustomers() {
  const rows = [], LIMIT = 100;
  for (let page = 1; page <= 300; page++) {
    const body = await http(`${PILOT}/customers?Page=${page}&Limit=${LIMIT}`, { headers: pilotHeaders() }, `reading customers (page ${page})`);
    const list = body && Array.isArray(body.data) ? body.data : [];
    list.forEach(c => { const r = customerRow(c); if (r.customer_id) rows.push(r); });
    const total = Number(body && body.meta && body.meta.totalCount) || 0;
    if (!list.length || list.length < LIMIT || (total && rows.length >= total)) break;
  }
  return rows;
}
async function loadPriceLists(dry) {
  try {
    const rows = await readCustomers();
    const lists = new Set(rows.map(r => r.price_list).filter(Boolean)).size, none = rows.filter(r => !r.price_list).length, zips = rows.filter(r => r.zip).length;
    if (dry) { status.price_lists = { fetched: rows.length, lists }; log(`Price lists: ${rows.length} customers read — ${lists} different price lists, ${none} with none set (dry run, nothing stored).`); return; }
    if (!rows.length) { status.price_lists = { fetched: 0 }; log('Price lists: Pilot listed no customers — nothing changed.'); return; }
    const run = 'run-' + Date.now().toString(36);
    let loaded = 0, removed = 0;
    for (let i = 0; i < rows.length; i += 1000) {
      const r = await rpc('pilot_customers_load', { p_rows: rows.slice(i, i + 1000), p_run: run, p_last: i + 1000 >= rows.length });
      loaded += Number((r && r.rows) || 0); removed += Number((r && r.removed) || 0);
    }
    status.price_lists = { fetched: rows.length, loaded, removed, lists };
    log(`Price lists: ${rows.length} customers read — ${lists} different price lists, ${none} with none set; ${loaded} stored${removed ? `, ${removed} no longer in Pilot removed` : ''}. ${zips} with a shipping ZIP.`);
  } catch (e) {
    status.price_lists = { error: String(e.message).slice(0, 160) };
    log(`::warning::Price lists were not loaded: ${String(e.message).slice(0, 160)}${/HTTP 40[13]/.test(String(e.message)) ? ' — the Pilot service account may need read access to Customers' : ''}`);
  }
}

// ── cases, for the Daily Report and the dashboard's live views. A problem here never undoes the invoices or production.
async function loadCases(lastDay) {
    try {
      const pc = await pullCases(lastDay);
      log(`Cases (Daily Report): ${pc.rows.length} read — entered since ${pc.sinceDay} (${pc.recentPages} pages) plus ${pc.liveOnly} older still in production.`);
      log(`  Fields filled: ${caseFieldReport(pc.rows)}.`); log(`  Fields that could mark an outsourced case (names only): ${pc.fieldNames}.`);
        log(`  Remake line-item fields (names only — which teeth were remade?): ${remakeShapeReport()}.`); await remakeShapeSave();
      const orig = await findOriginals(pc.rows, lastDay);
      if (orig.asked) log(`  Remakes: looked up ${orig.asked} original case${orig.asked === 1 ? '' : 's'} — ${orig.found} with a ship date${orig.failed ? `, ${orig.failed} could not be read` : ''}.`);
      let ins = 0, upd = 0;
      for (let i = 0; i < pc.rows.length; i += 500) {
        const res = await rpc('lab_cases_upsert', { p_rows: pc.rows.slice(i, i + 500) });
        ins += Number(res && res.inserted || 0); upd += Number(res && res.updated || 0);
      }
      status.cases = { fetched: pc.rows.length, inserted: ins, updated: upd, originals: orig.found };
      log(`  Saved: ${ins} new, ${upd} updated.`);
      // cases that left production since the last pull
      try {
        const rf = await refreshLeftProduction(new Set(pc.rows.map(r => r.case_id)));
        if (rf.asked) log(`  Left production since the last pull: ${rf.asked} re-read — ${rf.updated} updated${rf.gone ? `, ${rf.gone} deleted in Pilot` : ''}${rf.failed ? `, ${rf.failed} could not be read` : ''}${rf.waiting ? `; ${rf.waiting} more next run` : ''}.`);
        status.cases.refreshed = rf.updated || 0;
      } catch (e) { log(`::warning::Cases that left production were not re-read: ${String(e.message).slice(0, 120)}`); }
      // the Hold tab's history: Pilot's hold events
      if (HOLD_EVENTS_ON) {
        try {
          const he = await pullHoldEvents(pc.sinceDay + 'T05:00:00Z');
          if (he.skipped) log(`  Hold events: not read (${he.skipped}) — the Hold tab still records every hold the pulls see.`);
          else {
            let added = 0, matched = 0, offs = 0;
            for (let i = 0; i < Math.max(he.on.length, he.off.length); i += 1000) {
              const r = await rpc('lab_case_holds_events', { p_on: he.on.slice(i, i + 1000), p_off: he.off.slice(i, i + 1000) });
              added += Number(r && r.on_added || 0); matched += Number(r && r.on_matched || 0); offs += Number(r && r.off_set || 0);
            }
            log(`  Hold events: ${he.defs.join('; ')} — ${added} holds added, ${matched} already known, ${offs} off-hold times set. Fields: ${[...he.keys].sort().join(', ') || 'none'}.`);
            status.cases.hold_events = he.on.length + he.off.length;
          }
        } catch (e) { log(`::warning::Hold events were not loaded: ${String(e.message).slice(0, 120)}`); }
      }
      // DL214: due-date changes and what explains them (going forward only — the database drops anything older)
      if (CASE_EVENTS_ON) {
        try {
          const ce = await pullCaseEvents(new Date(Date.now() - CASE_EVENTS_HOURS * 3600e3).toISOString());
          // due-date changes first, so each batch can keep the events that explain them
          ce.rows.sort((a, b) => (a.name === 'case_due_date_changed' ? 0 : 1) - (b.name === 'case_due_date_changed' ? 0 : 1));
          let due = 0, causes = 0, old = 0;
          if (!DRY_RUN) for (let i = 0; i < ce.rows.length; i += 1000) {
            const r = await rpc('lab_case_events_load', { p_rows: ce.rows.slice(i, i + 1000) });
            due += Number(r && r.due_changes_added || 0); causes += Number(r && r.causes_added || 0); old += Number(r && r.before_start || 0);
          }
          log(`  Due-date changes (last ${CASE_EVENTS_HOURS} h): read ${ce.per.join(', ')} — ${due} new due-date changes kept, ${causes} explaining events kept${old ? `, ${old} from before this was switched on left out` : ''}. Who-changed-it shape: ${Object.entries(ce.shapes).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`);
          status.cases.due_changes = due;
        } catch (e) { log(`::warning::Due-date changes were not loaded: ${String(e.message).slice(0, 120)}`); }
      }
    } catch (e) {
      status.cases = { error: String(e.message).slice(0, 160) };
      log(`::warning::Cases (Daily Report) were not loaded: ${String(e.message).slice(0, 160)}${caseHint(e)}. Invoices and production above are fine.`);
    }
}

main().catch(e => {
  status.ok = false; status.error = String(e && e.message || e).slice(0, 200);
  console.error('FAILED: ' + status.error);
  process.exitCode = 1;
}).finally(() => {
  if (env.STATUS_FILE) { try { writeFileSync(env.STATUS_FILE, JSON.stringify(status, null, 2) + '\n'); } catch {} }
});
