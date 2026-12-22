/* End-to-end check: starts the real server on a throw-away copy of the tables (schema "tva_test" in the same database —
   the real data in "tva" is never touched), uploads real Excel/CSV files built from the
   bundled sample, and checks every part of the API — including that the server-side Trends totals equal what the
   page's own aggregation gives on the raw rows.   Run: npm test */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

process.env.DB_SCHEMA = 'tva_test'; // before the database module loads
const store = require('../server/db');
const { ddl, TABLES } = require('../server/schema');
const { XLSX, P, M } = require('../server/core');

const ROOT = path.join(__dirname, '..');
const CRON_SECRET = 'test-cron-secret-1234';
const PORT = 41000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}/api/`;
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample.json'), 'utf8'));

// ---- build upload files in the shape of the real export ----
const HEAD = ['Date', 'State', 'Franchise', 'Franchise Id', 'Route', 'Route Code', 'Outlet', 'Outlet Id', 'Visicooler Status', 'SO / Employee Name', 'Reporting To',
  'Visited Duration', 'Achieved Total Crate', 'Sales Order Value', 'Sales Invoice Value', 'Cash Collection', 'Activity Status', 'Order Taken', 'Beat Pulse', 'Target', 'Achieved'];
const serial = (d) => { const [dd, mm, yy] = d.split('-').map(Number); return (Date.UTC(yy, mm - 1, dd) - Date.UTC(1899, 11, 30)) / 86400000; };
const hms = (min) => { const s = Math.round(min * 60 * 1000) / 1000; return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(Math.round((s % 60) * 1000) / 1000).padStart(2, '0')}`; }; // CSV exports carry durations as h:mm:ss text
const line = (r, date, asText) => [asText ? date : { t: 'n', v: serial(date), z: 'dd-mm-yyyy' }, r.state, r.franchise, r.franchiseId, r.route, r.routeCode, r.outlet, r.outletId, r.visicooler, r.employee, r.reportingTo,
  r.durationMin == null ? null : (asText ? hms(r.durationMin) : { t: 'n', v: r.durationMin / 1440, z: '[h]:mm:ss' }), r.totalCrate, r.orderValue, r.invoiceValue, r.collection, r.activity, r.orderTaken, r.beatPulse, r.target, r.achieved];
function workbook(parts, type) { // parts: [[date, rows]]
  const aoa = [['Target VS Achived report'], [], HEAD];
  parts.forEach(([date, rows]) => rows.forEach((r) => aoa.push(line(r, date, type === 'csv'))));
  const ws = XLSX.utils.aoa_to_sheet(type === 'csv' ? aoa.slice(2) : aoa);
  if (type === 'csv') return Buffer.from(XLSX.utils.sheet_to_csv(ws), 'utf8');
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Target VS Achived');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
// a different-looking day: some outlets dropped, every 3rd one flips between visited and not visited
const vary = (rows, n) => rows.filter((_, i) => i % 7 !== n).map((r, i) => (i % 3 === n % 3 ? Object.assign({}, r, r.activity.startsWith('Visited')
  ? { activity: 'Not Visited - Order Not Received', orderTaken: 'No', totalCrate: 0, achieved: 0, orderValue: 0, invoiceValue: 0, collection: 0, durationMin: null }
  : { activity: 'Visited - Order Received', orderTaken: 'Yes', totalCrate: 2, achieved: 2, orderValue: 700, invoiceValue: 650, collection: 600, durationMin: 6.5 }) : r));
const DAYS = { '10-10-2026': sample.rows, '03-10-2026': vary(sample.rows, 1), '09-10-2026': vary(sample.rows, 2), '08-10-2026': vary(sample.rows, 3), '02-10-2026': vary(sample.rows, 4) };

// ---- tiny HTTP client that keeps the sign-in cookie ----
function client() {
  let cookie = '';
  const call = async (method, p, body, extra) => {
    const headers = Object.assign({ 'x-requested-with': 'tva' }, cookie ? { cookie } : {}, extra || {});
    let payload = body;
    if (body !== undefined && !Buffer.isBuffer(body)) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(BASE + p, { method, headers, body: payload });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const txt = await res.text(); let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = txt; }
    return { status: res.status, data, headers: res.headers };
  };
  return {
    get: (p, h) => call('GET', p, undefined, h), post: (p, b, h) => call('POST', p, b, h), put: (p, b) => call('PUT', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p),
    // the way the page uploads: the file in pieces, then one request that says "that was all of it"
    upload: async (p, name, buf, partBytes) => {
      const id = crypto.randomBytes(16).toString('hex'), size = partBytes || 3 * 1024 * 1024, parts = Math.max(1, Math.ceil(buf.length / size));
      for (let n = 0; n < parts; n++) {
        const r = await call('POST', 'uploads/parts', buf.subarray(n * size, (n + 1) * size), { 'x-upload-id': id, 'x-part': String(n), 'x-file-name': encodeURIComponent(name), 'content-type': 'application/octet-stream' });
        if (r.status !== 200) return r;
      }
      return call('POST', p, { uploadId: id, fileName: name, parts });
    },
  };
}

let server = null;
function startServer() {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, [path.join(ROOT, 'server', 'start.js')], {
      env: Object.assign({}, process.env, { DB_SCHEMA: 'tva_test', PORT: String(PORT), HOST: '127.0.0.1', ADMIN_USER: 'boss', ADMIN_PASSWORD: 'first-pass-1', SMTP_TEST: 'json', CRON_SECRET, GMAIL_USER: '', SMTP_HOST: '' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const seen = (b) => { out += b; if (/is running/.test(out)) resolve(); };
    server.stdout.on('data', seen); server.stderr.on('data', (b) => { out += b; process.stderr.write(b); });
    server.on('exit', (c) => reject(new Error('server exited early (' + c + '):\n' + out)));
    setTimeout(() => reject(new Error('server did not start:\n' + out)), 15000);
  });
}
const stopServer = () => new Promise((resolve) => { if (!server) return resolve(); server.removeAllListeners('exit'); server.on('exit', resolve); server.kill(); server = null; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const near = (a, b, where) => {
  if (typeof a === 'number' && typeof b === 'number') { assert.ok(Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b)), `${where}: ${a} vs ${b}`); return; }
  if (a && b && typeof a === 'object' && typeof b === 'object') { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) near(a[k], b[k], `${where}.${k}`); return; }
  assert.strictEqual(a, b, where);
};
let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log('  ok  ' + name); };

(async () => {
  if (store.S !== 'tva_test') throw new Error('The test must only ever use the tva_test schema.');
  for (const t of TABLES) await store.pool.query(`DROP TABLE IF EXISTS tva_test.${t} CASCADE`); // start from empty test tables
  await store.pool.query(ddl('tva_test'));
  await startServer();
  const admin = client(), anon = client();
  const dayRows = async (date) => { const r = await admin.get('board?date=' + date); assert.strictEqual(r.status, 200, 'board ' + date); return r.data.rows.map((a) => Object.fromEntries(r.data.cols.map((c, i) => [c, a[i]]))); };

  await step('nothing is readable without a sign-in', async () => {
    for (const p of ['me', 'dates', 'board?date=10-10-2026', 'reference', 'roster', 'users', 'pjp?month=2026-10']) assert.strictEqual((await anon.get(p)).status, 401, p);
    assert.strictEqual((await anon.upload('uploads', 'x.xlsx', Buffer.from('x'))).status, 401);
  });
  await step('sign-in: wrong password refused, right one accepted, 5 misses pause the login', async () => {
    assert.strictEqual((await anon.post('login', { username: 'boss', password: 'nope' })).status, 401);
    const ok = await admin.post('login', { username: 'boss', password: 'first-pass-1' });
    assert.strictEqual(ok.status, 200); assert.strictEqual(ok.data.role, 'admin');
    assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
    assert.deepStrictEqual((await admin.get('me')).data, { username: 'boss', role: 'admin' });
    await admin.post('users', { username: 'lockme', role: 'viewer', password: 'secret-1' });
    const x = client(); let last;
    for (let i = 0; i < 6; i++) last = await x.post('login', { username: 'lockme', password: 'wrong' + i });
    assert.strictEqual(last.status, 429);
    assert.strictEqual((await x.post('login', { username: 'lockme', password: 'secret-1' })).status, 429, 'paused even with the right password');
  });
  await step('a change without the page header is refused', async () => {
    const res = await fetch(BASE + 'logout', { method: 'POST' });
    assert.strictEqual(res.status, 403);
  });

  await step('upload an Excel day: every row is stored exactly', async () => {
    assert.deepStrictEqual((await admin.get('dates')).data, []);
    const up = await admin.upload('uploads', 'Target_Vs_Achived__today_10-10-2026.xlsx', workbook([['10-10-2026', DAYS['10-10-2026']]]));
    assert.strictEqual(up.status, 200, JSON.stringify(up.data));
    assert.deepStrictEqual(up.data.dates, ['10-10-2026']); assert.strictEqual(up.data.rowCount, sample.rows.length); assert.deepStrictEqual(up.data.replaced, []);
    const got = await dayRows('10-10-2026');
    assert.strictEqual(got.length, sample.rows.length);
    got.forEach((r, i) => near(r, P.stripDerived(sample.rows[i]), `row ${i}`));
  });
  await step('a CSV day and a two-day Excel file land on their own days; earlier days stay', async () => {
    const csv = await admin.upload('uploads', 'report 03-10-2026.csv', workbook([['03-10-2026', DAYS['03-10-2026']]], 'csv'));
    assert.strictEqual(csv.status, 200, JSON.stringify(csv.data)); assert.deepStrictEqual(csv.data.dates, ['03-10-2026']);
    const two = await admin.upload('uploads', 'two days.xlsx', workbook([['08-10-2026', DAYS['08-10-2026']], ['09-10-2026', DAYS['09-10-2026']]]));
    assert.deepStrictEqual(two.data.dates, ['09-10-2026', '08-10-2026']);
    await admin.upload('uploads', 'report 02-10-2026.xlsx', workbook([['02-10-2026', DAYS['02-10-2026']]]));
    const dates = (await admin.get('dates')).data;
    assert.deepStrictEqual(dates.map((d) => d.date), ['10-10-2026', '09-10-2026', '08-10-2026', '03-10-2026', '02-10-2026']);
    for (const d of Object.keys(DAYS)) {
      const got = await dayRows(d);
      assert.strictEqual(got.length, DAYS[d].length, d);
      got.forEach((r, i) => near(r, P.stripDerived(Object.assign({}, DAYS[d][i], { date: d })), `${d} row ${i}`));
    }
  });
  await step('uploading a day again replaces it — no duplicates', async () => {
    const again = await admin.upload('uploads', 'again.xlsx', workbook([['10-10-2026', DAYS['10-10-2026'].slice(0, 500)]]));
    assert.deepStrictEqual(again.data.replaced, ['10-10-2026']);
    assert.strictEqual((await dayRows('10-10-2026')).length, 500);
    await admin.upload('uploads', 'Target_Vs_Achived__today_10-10-2026.xlsx', workbook([['10-10-2026', DAYS['10-10-2026']]]));
    assert.strictEqual((await dayRows('10-10-2026')).length, sample.rows.length);
  });
  await step('a broken or wrong file changes nothing', async () => {
    const before = (await admin.get('dates')).data;
    const bad = await admin.upload('uploads', 'broken.xlsx', Buffer.from('this is not a spreadsheet at all'));
    assert.strictEqual(bad.status, 400); assert.ok(bad.data.error);
    assert.strictEqual((await admin.upload('uploads', 'notes.pdf', Buffer.from('%PDF'))).status, 400);
    const other = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(other, XLSX.utils.aoa_to_sheet([['Name', 'Qty'], ['a', 1]]), 'S');
    assert.strictEqual((await admin.upload('uploads', 'other.xlsx', XLSX.write(other, { type: 'buffer', bookType: 'xlsx' }))).status, 400);
    assert.deepStrictEqual((await admin.get('dates')).data, before);
    assert.strictEqual((await store.one('SELECT COUNT(*) AS n FROM tva_test.upload_parts')).n, 0, 'failed uploads leave nothing behind');
  });
  await step('a file sent in many small pieces is put back together exactly; a missing piece saves nothing', async () => {
    const file = workbook([['10-10-2026', DAYS['10-10-2026']]]);
    const up = await admin.upload('uploads', 'Target_Vs_Achived__today_10-10-2026.xlsx', file, 20000);
    assert.strictEqual(up.status, 200, JSON.stringify(up.data)); assert.ok(file.length > 60000, 'the file really was split');
    const got = await dayRows('10-10-2026');
    assert.strictEqual(got.length, sample.rows.length);
    got.forEach((r, i) => near(r, P.stripDerived(sample.rows[i]), `row ${i}`));
    const id = 'ab'.repeat(16), head = { 'x-upload-id': id, 'x-file-name': 'gap.xlsx', 'content-type': 'application/octet-stream' };
    await admin.post('uploads/parts', file.subarray(0, 20000), Object.assign({ 'x-part': '0' }, head));
    await admin.post('uploads/parts', file.subarray(40000, 60000), Object.assign({ 'x-part': '2' }, head));
    assert.strictEqual((await admin.post('uploads', { uploadId: id, fileName: 'gap.xlsx', parts: 3 })).status, 400);
    assert.strictEqual((await store.one('SELECT COUNT(*) AS n FROM tva_test.upload_parts')).n, 0);
  });
  await step('the board answers "not changed" when the page already has the day', async () => {
    const first = await admin.get('board?date=10-10-2026');
    const tag = first.headers.get('etag'); assert.ok(tag);
    assert.strictEqual((await admin.get('board?date=10-10-2026', { 'if-none-match': tag })).status, 304);
    assert.strictEqual((await admin.get('board?date=01-01-2020')).status, 404);
  });

  // ---- trends: server totals must equal the page's own aggregation over the raw rows ----
  const local = {}; // date -> finalized rows, as the page would compute them
  const checkTrends = async (label, earlier, later, state, expectE, expectL) => {
    const r = await admin.post('trends', { earlier, later, state });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const pick = (dates) => dates.flatMap((d) => local[d] || []).filter((x) => state === 'all' || x.state === state);
    assert.deepStrictEqual(r.data.cmp.daysE, expectE, label + ' daysE'); assert.deepStrictEqual(r.data.cmp.daysL, expectL, label + ' daysL');
    const rowsE = pick(expectE), rowsL = pick(expectL);
    near(r.data.cmp.aggE, rowsE.length ? M.aggregate(rowsE) : null, label + ' aggE');
    near(r.data.cmp.aggL, rowsL.length ? M.aggregate(rowsL) : null, label + ' aggL');
    for (const mode of ['state', 'employee']) {
      const want = new Map();
      M.groupRows(rowsL, mode).forEach((g) => want.set(g.key, { label: g.label, sub: g.sub, aggL: g.agg, aggE: null }));
      M.groupRows(rowsE, mode).forEach((g) => { if (want.has(g.key)) want.get(g.key).aggE = g.agg; else want.set(g.key, { label: g.label, sub: g.sub, aggL: null, aggE: g.agg }); });
      const got = mode === 'state' ? r.data.byState : r.data.byEmp;
      assert.strictEqual(got.length, want.size, `${label} ${mode} groups`);
      got.forEach((g) => { const w = want.get(g.key); assert.ok(w, `${label} ${mode} ${g.key}`); assert.strictEqual(g.label, w.label); assert.strictEqual(g.sub, w.sub); near(g.aggL, w.aggL, `${label} ${mode} ${g.key} L`); near(g.aggE, w.aggE, `${label} ${mode} ${g.key} E`); });
    }
    return r.data;
  };
  const loadLocal = async () => { for (const d of Object.keys(DAYS)) local[d] = P.finalize(await dayRows(d)); };
  await step('trends: day vs day, week vs week (same weekdays only), custom range, one state', async () => {
    await loadLocal();
    const day = await checkTrends('day', { from: '03-10-2026', to: '03-10-2026' }, { from: '10-10-2026', to: '10-10-2026' }, 'all', ['03-10-2026'], ['10-10-2026']);
    assert.strictEqual(day.cmp.aligned, true);
    assert.deepStrictEqual(day.days.filter((d) => d.agg).map((d) => d.date), ['03-10-2026', '08-10-2026', '09-10-2026', '10-10-2026']);
    assert.ok(day.states.includes('Andhra Pradesh'));
    // weeks 28 Sep–4 Oct vs 5–11 Oct: Fri 2 ↔ Fri 9 and Sat 3 ↔ Sat 10 match; Thu 8 has no partner and is left out
    const week = await checkTrends('week', { from: '28-09-2026', to: '04-10-2026' }, { from: '05-10-2026', to: '11-10-2026' }, 'all', ['02-10-2026', '03-10-2026'], ['09-10-2026', '10-10-2026']);
    assert.deepStrictEqual(week.cmp.dropped, ['08-10-2026']);
    await checkTrends('uneven', { from: '01-10-2026', to: '04-10-2026' }, { from: '08-10-2026', to: '10-10-2026' }, 'Maharashtra', ['02-10-2026', '03-10-2026'], ['08-10-2026', '09-10-2026', '10-10-2026']);
    assert.strictEqual((await admin.post('trends', { earlier: { from: 'x', to: 'y' }, later: { from: '10-10-2026', to: '10-10-2026' } })).status, 400);
  });

  await step('outlet report: burn switches to last month\'s sales, months are merged not lost', async () => {
    assert.strictEqual((await admin.get('reference')).data, null);
    const sept = sample.rows.slice(0, 300).map((r, i) => Object.assign({}, r, { totalCrate: (i % 5) + 1 }));
    const up = await admin.upload('reference', 'outlets september.xlsx', workbook([['05-09-2026', sept], ['20-09-2026', sept]]));
    assert.strictEqual(up.status, 200, JSON.stringify(up.data));
    assert.deepStrictEqual(up.data.months.map((m) => m.month), ['2026-09']);
    const ref = (await admin.get('reference')).data;
    assert.deepStrictEqual(ref.months, ['2026-09']); assert.ok(ref.outlet_count > 250);
    P.setReference(ref.data); await loadLocal(); // the page finalises with the reference — so must the server
    const withRef = await checkTrends('with reference', { from: '03-10-2026', to: '03-10-2026' }, { from: '10-10-2026', to: '10-10-2026' }, 'all', ['03-10-2026'], ['10-10-2026']);
    assert.ok(withRef.cmp.aggL.burnRef > 0, 'some outlets now burn on last month\'s sales');
    const aug = await admin.upload('reference', 'outlets august.csv', workbook([['10-08-2026', sept.slice(0, 50)]], 'csv'));
    assert.strictEqual(aug.status, 200, JSON.stringify(aug.data));
    assert.deepStrictEqual((await admin.get('reference')).data.months, ['2026-08', '2026-09'], 'September is still there after August is added');
  });

  await step('PJP: roster covers every recent day, plans and route matches are saved', async () => {
    const r = (await admin.get('roster')).data;
    const emp = r.cols.indexOf('employee'), date = r.cols.indexOf('date');
    assert.ok(r.rows.length >= sample.rows.length * 0.9);
    assert.ok(new Set(r.rows.map((x) => x[emp])).size >= new Set(sample.rows.map((x) => x.employee)).size);
    assert.ok(r.rows.some((x) => x[date] === '10-10-2026'));
    const body = { employee: 'NELLORE_ SHAIK SADIQ_BDE', month: '2026-10', file_name: 'pjp.xlsx', entries: [{ date: '01-10-2026', route: 'WEEK OFF', kind: 'off', match: null }, { date: '02-10-2026', route: 'Mypadu 5', match: 'NELLORE_MUTUKURU_MYPADU _ROUTE 5', kind: 'route', how: 'manual' }] };
    const saved = await admin.put('pjp', body);
    assert.strictEqual(saved.status, 200); assert.ok(saved.data.updated_at);
    await admin.put('pjp', Object.assign({}, body, { entries: body.entries.slice(0, 1) })); // upsert, not a second row
    const month = (await admin.get('pjp?month=2026-10')).data;
    assert.strictEqual(month.length, 1); assert.strictEqual(month[0].entries.length, 1); assert.strictEqual(month[0].entries[0].kind, 'off');
    await admin.put('pjp/routes', { employee: body.employee, pjp_route: 'MYPADU 5', route: 'NELLORE_MUTUKURU_MYPADU _ROUTE 5' });
    assert.deepStrictEqual((await admin.get('pjp/routes')).data, [{ employee: body.employee, pjp_route: 'MYPADU 5', route: 'NELLORE_MUTUKURU_MYPADU _ROUTE 5' }]);
  });

  await step('logins: viewers can look but not change; the last admin is protected', async () => {
    assert.strictEqual((await admin.post('users', { username: 'viewer1', role: 'viewer', password: 'look-only' })).status, 200);
    assert.strictEqual((await admin.post('users', { username: 'viewer1', role: 'viewer', password: 'look-only' })).status, 409);
    assert.strictEqual((await admin.post('users', { username: 'x', role: 'viewer', password: 'look-only' })).status, 400);
    assert.strictEqual((await admin.post('users', { username: 'shorty', role: 'viewer', password: '123' })).status, 400);
    const v = client();
    assert.strictEqual((await v.post('login', { username: 'VIEWER1', password: 'look-only' })).data.role, 'viewer');
    assert.strictEqual((await v.get('board?date=10-10-2026')).status, 200);
    assert.strictEqual((await v.post('trends', { earlier: { from: '03-10-2026', to: '03-10-2026' }, later: { from: '10-10-2026', to: '10-10-2026' } })).status, 200);
    for (const [m, p, b] of [['get', 'users'], ['get', 'mail/schedules'], ['put', 'pjp', {}], ['post', 'mail/schedules', {}], ['put', 'settings/board_url', { value: '' }]]) assert.strictEqual((await v[m](p, b)).status, 403, p);
    assert.strictEqual((await v.upload('uploads', 'x.xlsx', workbook([['11-10-2026', sample.rows.slice(0, 5)]]))).status, 403);
    assert.strictEqual((await admin.del('users/boss')).status, 400);
    assert.strictEqual((await admin.put('users/boss/role', { role: 'viewer' })).status, 400);
    assert.strictEqual((await admin.put('users/viewer1/password', { password: 'new-pass-9' })).status, 200);
    assert.strictEqual((await v.get('me')).status, 401, 'a changed password signs that login out');
    assert.strictEqual((await admin.del('users/viewer1')).status, 200);
    assert.strictEqual((await client().post('login', { username: 'viewer1', password: 'new-pass-9' })).status, 401);
    const users = (await admin.get('users')).data;
    assert.deepStrictEqual(users.map((u) => u.username).sort(), ['boss', 'lockme']);
    assert.ok(!/hash|salt/.test(JSON.stringify(users)), 'password hashes never leave the server');
  });

  await step('mail: schedules are validated and saved, "Send now" is picked up, the board link is saved', async () => {
    const st = (await admin.get('mail/status')).data;
    assert.strictEqual(st.configured, true); assert.strictEqual(st.latestUpload.file_name, 'Target_Vs_Achived__today_10-10-2026.xlsx');
    assert.strictEqual((await admin.post('mail/schedules', { name: 'x', send_time: '10:00', recipients: ['not-an-email'] })).status, 400);
    const s = (await admin.post('mail/schedules', { name: 'Morning', send_time: '10:00', report_day: 'today', recipients: ['A@example.com', 'a@example.com'], active: false })).data;
    assert.deepStrictEqual(s.recipients, ['a@example.com']);
    const now = (await admin.patch('mail/schedules/' + s.id, { send_now: true })).data; // sent before the answer comes back
    assert.match(now.last_status, /^(Sent|Skipped — no data)/, now.last_status); // the test data has no rows for today (IST), so "Skipped" is the expected answer
    assert.strictEqual((await admin.get('mail/schedules')).data[0].last_status, now.last_status);
    // a schedule that is due is sent once by the daily job, however often the job runs
    const due = (await admin.post('mail/schedules', { name: 'Due', send_time: '00:00', report_day: 'previous', recipients: ['b@example.com'] })).data;
    await store.run('UPDATE tva_test.mail_schedules SET last_run_date = NULL WHERE id = $1', [due.id]);
    assert.strictEqual((await anon.get('cron/daily')).status, 401);
    assert.strictEqual((await anon.get('cron/daily', { authorization: 'Bearer wrong' })).status, 401);
    const job = await anon.get('cron/daily', { authorization: 'Bearer ' + CRON_SECRET });
    assert.strictEqual(job.status, 200, JSON.stringify(job.data));
    assert.match((await admin.get('mail/schedules')).data.find((x) => x.id === due.id).last_status, /^(Sent|Skipped — no data)/);
    assert.strictEqual((await anon.get('cron/daily', { authorization: 'Bearer ' + CRON_SECRET })).data.sent, 0, 'not sent a second time');
    assert.strictEqual((await admin.del('mail/schedules/' + due.id)).status, 200);
    assert.strictEqual((await admin.put('settings/board_url', { value: 'ftp://nope' })).status, 400);
    await admin.put('settings/board_url', { value: 'https://board.example.com' });
    assert.strictEqual((await admin.get('settings/board_url')).data.value, 'https://board.example.com');
    assert.strictEqual((await admin.del('mail/schedules/' + s.id)).status, 200);
  });

  await step('everything is still there after the server restarts', async () => {
    const before = { dates: (await admin.get('dates')).data, rows: await dayRows('03-10-2026'), ref: (await admin.get('reference')).data.months };
    await stopServer(); await startServer();
    assert.deepStrictEqual((await admin.get('me')).data, { username: 'boss', role: 'admin' }, 'the sign-in survives a restart');
    assert.deepStrictEqual((await admin.get('dates')).data, before.dates);
    assert.deepStrictEqual(await dayRows('03-10-2026'), before.rows);
    assert.deepStrictEqual((await admin.get('reference')).data.months, before.ref);
    assert.strictEqual((await admin.get('pjp?month=2026-10')).data.length, 1);
    await checkTrends('after restart', { from: '03-10-2026', to: '03-10-2026' }, { from: '10-10-2026', to: '10-10-2026' }, 'all', ['03-10-2026'], ['10-10-2026']);
  });

  await step('the page and its scripts are served', async () => {
    for (const p of ['', 'css/app.css', 'js/app.js', 'js/parse.js', 'vendor/xlsx.full.min.js', 'vendor/chart.umd.js']) {
      const res = await fetch(`http://127.0.0.1:${PORT}/${p}`); assert.strictEqual(res.status, 200, p); await res.arrayBuffer();
    }
  });

  console.log(`\n${passed} checks passed.`);
})().catch((e) => { console.error('\nFAILED:', e); process.exitCode = 1; })
  .finally(async () => { await stopServer(); await store.close().catch(() => {}); });
