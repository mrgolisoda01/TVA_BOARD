/* One-time: copies the history of the OLD board (the single index.html that stored everything in Supabase) into this
   app's database — every saved day, the PJP plans and route matches, the mail schedules, the board link and the
   outlet report. Logins are not copied (passwords cannot be read back); add them again in Settings.

   Run it once, with the old board's ADMIN username and password:
     PowerShell:   $env:OLD_USER="admin"; $env:OLD_PASS="your old password"; npm run import-old
   Add  -- --overwrite  to replace days that already exist here. Needs DATABASE_URL in .env.

   NOTE: written from the old page's own requests; it has not been run against the live old database. */
'use strict';

const OLD = { url: 'https://bdttoukehavkxsyhxgwy.supabase.co', key: 'sb_publishable_stL6yDzgmDFNntNN0A_U4Q_qdDPNqPA' }; // the public address and key the old page used
const HIST_COLS = ['date', 'state', 'franchise', 'employee', 'reportingTo', 'outlet', 'route', 'activity', 'orderTaken', 'beatPulse', 'visicooler', 'target', 'achieved', 'orderValue', 'invoiceValue', 'collection', 'durationMin', 'outletId', 'routeCode'];

const user = process.env.OLD_USER, pass = process.env.OLD_PASS, overwrite = process.argv.includes('--overwrite');
if (!user || !pass) { console.error('Set OLD_USER and OLD_PASS (the old board\'s admin login) first — see the top of this file.'); process.exit(1); }

const store = require('../server/db');
const { S } = store;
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
  const have = new Set((await store.listDays()).map((d) => d.date));
  const dates = ((await old('rpc/tva_available_dates', {})) || []).map((a) => a.date).filter((d) => /^\d{2}-\d{2}-\d{4}$/.test(d));
  const want = dates.filter((d) => overwrite || !have.has(d));
  console.log(`Old board has ${dates.length} days; copying ${want.length}` + (dates.length - want.length ? ` (${dates.length - want.length} already here)` : '') + '.');
  let rowsCopied = 0;
  for (let i = 0; i < want.length; i += 3) { // a few days per request keeps each answer small
    const hist = (await old('rpc/tva_history', { p_dates: want.slice(i, i + 3) })) || [];
    for (const h of hist) {
      const rows = (h.rows || []).map((arr) => { const o = { franchiseId: '' }; HIST_COLS.forEach((k, j) => { o[k] = arr[j]; }); o.totalCrate = o.achieved; return o; });
      if (!rows.length) continue;
      const saved = await store.saveDaily({ byDate: splitByDate(rows, '', []), fileName: 'Copied from the old board', size: null, warnings: [], user: 'import' });
      rowsCopied += saved.rowCount;
      console.log(`  ${h.date}: ${saved.rowCount} outlets`);
    }
  }
  console.log(`Days done: ${rowsCopied} outlet rows copied.`);

  await part('PJP plans', async () => {
    const plans = (await old('tva_pjp?select=employee,month,entries,file_name,updated_at')) || [];
    const put = `INSERT INTO ${S}.pjp (employee, month, entries, file_name, updated_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (employee, month) DO ` + (overwrite ? 'UPDATE SET entries = excluded.entries, file_name = excluded.file_name, updated_at = excluded.updated_at' : 'NOTHING');
    await store.tx(async (c) => { for (const p of plans) await store.run(put, [p.employee, p.month, JSON.stringify(p.entries || []), p.file_name || null, p.updated_at || store.now()], c); });
    console.log(`PJP plans: ${plans.length}.`);
  });
  await part('PJP route matches', async () => {
    const maps = (await old('tva_pjp_routes?select=employee,pjp_route,route')) || [];
    await store.tx(async (c) => { for (const m of maps) await store.run(`INSERT INTO ${S}.pjp_routes (employee, pjp_route, route) VALUES ($1, $2, $3) ON CONFLICT (employee, pjp_route) DO NOTHING`, [m.employee, m.pjp_route, m.route], c); });
    console.log(`PJP route matches: ${maps.length}.`);
  });
  await part('Mail schedules', async () => {
    if ((await store.one(`SELECT COUNT(*) AS n FROM ${S}.mail_schedules`)).n) { console.log('Mail schedules: left alone (this app already has some).'); return; }
    const list = (await old('tva_mail_schedules?select=*&order=send_time.asc,id.asc')) || [];
    await store.tx(async (c) => {
      for (const s of list) await store.run(`INSERT INTO ${S}.mail_schedules (name, send_time, report_day, recipients, active) VALUES ($1, $2, $3, $4, false)`,
        [s.name || 'Schedule', String(s.send_time || '10:00').slice(0, 5), s.report_day === 'previous' ? 'previous' : 'today', JSON.stringify(s.recipients || [])], c);
    });
    console.log(`Mail schedules: ${list.length}, all PAUSED — press Resume in Settings once email sending is set up here (and stop the old Apps Script so reports are not sent twice).`);
  });
  await part('Board link', async () => {
    const rows = await old('tva_settings?select=value&key=eq.board_url');
    if (rows && rows[0] && rows[0].value && !(await store.getSetting('board_url'))) { await store.setSetting('board_url', rows[0].value); console.log('Board link copied.'); }
  });
  await part('Outlet report', async () => {
    const rows = await old('tva_reference?select=file_name,data,uploaded_at&kind=eq.last_month_sales&order=uploaded_at.desc,id.desc&limit=1');
    const ref = rows && rows[0];
    if (!ref || !ref.data || !ref.data.months) { console.log('Outlet report: none on the old board.'); return; }
    const cur = await store.getReference();
    const saved = await store.saveReference({ fileName: cur ? cur.file_name : ref.file_name, size: null, user: 'import',
      merge: (mine) => (mine ? mergeReference(ref.data, mine) : ref.data) }); // what is already here wins for the same month
    console.log(`Outlet report: ${saved.months.join(', ')}.`);
  });

  await part('Sign out', () => old('rpc/tva_logout', {}));
  console.log('\nFinished. The board shows the copied data straight away.');
})().catch((e) => { console.error('\nImport stopped:', e.message); process.exitCode = 1; }).finally(() => store.close());
