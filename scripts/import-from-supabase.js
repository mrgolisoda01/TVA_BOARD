/* One-time: copies the history of the OLD board (the single index.html that stored everything in Supabase) into this
   app's database — every saved day, the PJP plans and route matches, the mail schedules, the board link and the
   outlet report. Logins are not copied (passwords cannot be read back); add them again in Settings.

   Run it once, with the old board's ADMIN username and password:
     PowerShell:   $env:OLD_USER="admin"; $env:OLD_PASS="your old password"; npm run import-old
   Add  -- --overwrite  to replace days that already exist here. Restart the server afterwards.

   NOTE: written from the old page's own requests; it has not been run against the live old database. */
'use strict';

const OLD = { url: 'https://bdttoukehavkxsyhxgwy.supabase.co', key: 'sb_publishable_stL6yDzgmDFNntNN0A_U4Q_qdDPNqPA' }; // the public address and key the old page used
const HIST_COLS = ['date', 'state', 'franchise', 'employee', 'reportingTo', 'outlet', 'route', 'activity', 'orderTaken', 'beatPulse', 'visicooler', 'target', 'achieved', 'orderValue', 'invoiceValue', 'collection', 'durationMin', 'outletId', 'routeCode'];

const user = process.env.OLD_USER, pass = process.env.OLD_PASS, overwrite = process.argv.includes('--overwrite');
if (!user || !pass) { console.error('Set OLD_USER and OLD_PASS (the old board\'s admin login) first — see the top of this file.'); process.exit(1); }

const store = require('../server/db');
const { splitByDate, mergeReference } = require('../server/ingest');

let token = '';
async function old(path, body) {
  const headers = { apikey: OLD.key, Authorization: 'Bearer ' + OLD.key, 'Content-Type': 'application/json' };
  if (token) headers['x-tva-token'] = token;
  const res = await fetch(`${OLD.url}/rest/v1/${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path.split('?')[0]}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const part = async (label, fn) => { try { await fn(); } catch (e) { console.error(`  ${label}: skipped — ${e.message}`); } };

(async () => {
  const login = await old('rpc/tva_login', { p_username: user, p_password: pass });
  if (!login || !login.ok) throw new Error((login && login.error) || 'The old board refused that login.');
  if (login.role !== 'admin') throw new Error('Use the old board\'s admin login.');
  token = login.token;
  console.log(`Signed in to the old board as ${login.username}.`);

  // ---- every saved day ----
  const have = new Set(store.listDays().map((d) => d.date));
  const dates = ((await old('rpc/tva_available_dates', {})) || []).map((a) => a.date).filter((d) => /^\d{2}-\d{2}-\d{4}$/.test(d));
  const want = dates.filter((d) => overwrite || !have.has(d));
  console.log(`Old board has ${dates.length} days; copying ${want.length}` + (dates.length - want.length ? ` (${dates.length - want.length} already here)` : '') + '.');
  let rowsCopied = 0;
  for (let i = 0; i < want.length; i += 3) { // a few days per request keeps each answer small
    const hist = (await old('rpc/tva_history', { p_dates: want.slice(i, i + 3) })) || [];
    for (const h of hist) {
      const rows = (h.rows || []).map((arr) => { const o = { franchiseId: '' }; HIST_COLS.forEach((k, j) => { o[k] = arr[j]; }); o.totalCrate = o.achieved; return o; });
      if (!rows.length) continue;
      const saved = store.saveDaily({ byDate: splitByDate(rows, '', []), fileName: 'Copied from the old board', storedAs: null, size: null, warnings: [], user: 'import' });
      rowsCopied += saved.rowCount;
      console.log(`  ${h.date}: ${saved.rowCount} outlets`);
    }
  }
  console.log(`Days done: ${rowsCopied} outlet rows copied.`);

  await part('PJP plans', async () => {
    const plans = (await old('tva_pjp?select=employee,month,entries,file_name,updated_at')) || [];
    const put = store.db.prepare('INSERT INTO pjp (employee, month, entries, file_name, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (employee, month) DO ' + (overwrite ? 'UPDATE SET entries = excluded.entries, file_name = excluded.file_name, updated_at = excluded.updated_at' : 'NOTHING'));
    store.tx(() => plans.forEach((p) => put.run(p.employee, p.month, JSON.stringify(p.entries || []), p.file_name || null, p.updated_at || store.now())));
    console.log(`PJP plans: ${plans.length}.`);
  });
  await part('PJP route matches', async () => {
    const maps = (await old('tva_pjp_routes?select=employee,pjp_route,route')) || [];
    const put = store.db.prepare('INSERT INTO pjp_routes (employee, pjp_route, route) VALUES (?, ?, ?) ON CONFLICT (employee, pjp_route) DO NOTHING');
    store.tx(() => maps.forEach((m) => put.run(m.employee, m.pjp_route, m.route)));
    console.log(`PJP route matches: ${maps.length}.`);
  });
  await part('Mail schedules', async () => {
    if (store.db.prepare('SELECT COUNT(*) AS n FROM mail_schedules').get().n) { console.log('Mail schedules: left alone (this app already has some).'); return; }
    const list = (await old('tva_mail_schedules?select=*&order=send_time.asc,id.asc')) || [];
    const put = store.db.prepare('INSERT INTO mail_schedules (name, send_time, report_day, recipients, active) VALUES (?, ?, ?, ?, 0)');
    store.tx(() => list.forEach((s) => put.run(s.name || 'Schedule', String(s.send_time || '10:00').slice(0, 5), s.report_day === 'previous' ? 'previous' : 'today', JSON.stringify(s.recipients || []))));
    console.log(`Mail schedules: ${list.length}, all PAUSED — press Resume in Settings once email sending is set up here (and stop the old Apps Script so reports are not sent twice).`);
  });
  await part('Board link', async () => {
    const rows = await old('tva_settings?select=value&key=eq.board_url');
    if (rows && rows[0] && rows[0].value && !store.getSetting('board_url')) { store.setSetting('board_url', rows[0].value); console.log('Board link copied.'); }
  });
  await part('Outlet report', async () => {
    const rows = await old('tva_reference?select=file_name,data,uploaded_at&kind=eq.last_month_sales&order=uploaded_at.desc,id.desc&limit=1');
    const ref = rows && rows[0];
    if (!ref || !ref.data || !ref.data.months) { console.log('Outlet report: none on the old board.'); return; }
    const cur = store.getReference();
    const data = cur && cur.data ? mergeReference(ref.data, cur.data) : ref.data; // what is already here wins for the same month
    store.saveReference({ fileName: cur ? cur.file_name : ref.file_name, data, storedAs: null, size: null, user: 'import' });
    console.log(`Outlet report: ${Object.keys(data.months).sort().join(', ')}.`);
  });

  await part('Sign out', () => old('rpc/tva_logout', {}));
  console.log('\nFinished. Restart the board server so it picks up the copied data.');
})().catch((e) => { console.error('\nImport stopped:', e.message); process.exit(1); });
