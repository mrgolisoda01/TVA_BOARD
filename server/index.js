/* Target vs Achieved Board — the server.
   Serves the page, keeps every uploaded day in its own database, and answers the page's requests under /api. */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
try { if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env')); } catch (e) { console.error('Could not read .env:', e.message); }

const express = require('express');
const compression = require('compression');
const store = require('./db');
const auth = require('./auth');
const ingest = require('./ingest');
const trends = require('./trends');
const mailer = require('./mailer');

const { HttpError } = auth;
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || undefined; // unset: every address of this computer, IPv4 and IPv6 (so both localhost and 127.0.0.1 work)
const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(compression());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  next();
});

// ---------- API ----------
const api = express.Router();
api.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  // Changes must come from the board's own page (a custom header a foreign site cannot send with the cookie).
  if (!['GET', 'HEAD'].includes(req.method) && req.get('x-requested-with') !== 'tva') return next(new HttpError(403, 'This request did not come from the board.'));
  next();
});
api.use(express.json({ limit: '2mb' }));
api.use(auth.authenticate);

api.get('/health', (req, res) => res.json({ ok: true, days: store.listDays().length }));

// ---- sign-in ----
api.post('/login', wrap(async (req, res) => {
  const body = req.body || {};
  const s = await auth.login(body.username, body.password);
  auth.setCookie(req, res, s.token);
  res.json({ ok: true, username: s.username, role: s.role });
}));
api.post('/logout', (req, res) => { auth.logout(req); auth.setCookie(req, res, ''); res.json({ ok: true }); });
api.get('/me', auth.requireUser, (req, res) => res.json(req.user));

// ---- the board: one day at a time ----
// Answers "nothing changed" (304) when the page already holds this version, so repeat visits cost almost nothing.
function cached(req, res, tag) {
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', tag);
  if (req.get('if-none-match') === tag) { res.status(304).end(); return true; }
  return false;
}
api.get('/dates', auth.requireUser, (req, res) => res.json(store.listDays()));
api.get('/board', auth.requireUser, (req, res) => {
  const date = String(req.query.date || '');
  const day = store.getDay(date);
  if (!day) throw new HttpError(404, `There is no data saved for ${date || 'that day'}.`);
  if (cached(req, res, `"day-${day.dateKey}-${day.upload_id}"`)) return;
  const rows = store.visitsFor(date);
  res.json({
    date: day.date, cols: store.VISIT_COLS, rows: rows.map((r) => store.VISIT_COLS.map((c) => r[c])),
    meta: { fileName: day.file_name, uploadedAt: day.uploaded_at, rowCount: day.row_count, warnings: store.json(day.warnings, []) },
  });
});
api.post('/uploads', auth.requireAdmin, wrap(async (req, res) => res.json(await ingest.uploadDaily(req))));

// ---- outlet report (burn basis) ----
api.get('/reference', auth.requireUser, (req, res) => {
  const ref = store.getReference();
  if (cached(req, res, `"ref-${ref ? ref.version : 0}"`)) return;
  res.json(ref);
});
api.post('/reference', auth.requireAdmin, wrap(async (req, res) => res.json(await ingest.uploadReference(req))));

// ---- trends and the PJP roster ----
api.post('/trends', auth.requireUser, (req, res) => res.json(trends.compare(req.body || {})));
api.get('/roster', auth.requireUser, (req, res) => {
  const r = trends.roster();
  if (cached(req, res, `"roster-${r.version}"`)) return;
  res.json({ cols: r.cols, rows: r.rows });
});

// ---- PJP ----
const pjpQ = {
  month: store.db.prepare('SELECT employee, month, entries, file_name, updated_at FROM pjp WHERE month = ?'),
  put: store.db.prepare(`INSERT INTO pjp (employee, month, entries, file_name, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (employee, month) DO UPDATE SET entries = excluded.entries, file_name = excluded.file_name, updated_at = excluded.updated_at`),
  routes: store.db.prepare('SELECT employee, pjp_route, route FROM pjp_routes'),
  putRoute: store.db.prepare('INSERT INTO pjp_routes (employee, pjp_route, route) VALUES (?, ?, ?) ON CONFLICT (employee, pjp_route) DO UPDATE SET route = excluded.route'),
};
const text = (v, max, what) => {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > max) throw new HttpError(400, `${what} is missing or too long.`);
  return s;
};
api.get('/pjp', auth.requireUser, (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'Pick a month.');
  res.json(pjpQ.month.all(month).map((r) => ({ employee: r.employee, month: r.month, entries: store.json(r.entries, []), file_name: r.file_name, updated_at: r.updated_at })));
});
api.put('/pjp', auth.requireAdmin, (req, res) => {
  const b = req.body || {};
  const employee = text(b.employee, 200, 'The employee'), month = String(b.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'Pick a month.');
  if (!Array.isArray(b.entries) || b.entries.length > 62) throw new HttpError(400, 'The plan is not in the expected shape.');
  const entries = b.entries.filter((e) => e && /^\d{2}-\d{2}-\d{4}$/.test(e.date)).map((e) => ({
    date: e.date, route: String(e.route == null ? '' : e.route).slice(0, 200), match: e.kind === 'off' || e.match == null ? null : String(e.match).slice(0, 200),
    kind: e.kind === 'off' ? 'off' : 'route', how: e.how == null ? null : String(e.how).slice(0, 20),
  }));
  const row = { employee, month, entries, file_name: b.file_name ? String(b.file_name).slice(0, 200) : null, updated_at: store.now() };
  pjpQ.put.run(row.employee, row.month, JSON.stringify(row.entries), row.file_name, row.updated_at);
  res.json(row);
});
api.get('/pjp/routes', auth.requireUser, (req, res) => res.json(pjpQ.routes.all()));
api.put('/pjp/routes', auth.requireAdmin, (req, res) => {
  const b = req.body || {};
  pjpQ.putRoute.run(text(b.employee, 200, 'The employee'), text(b.pjp_route, 200, 'The PJP route name'), text(b.route, 200, 'The route'));
  res.json({ ok: true });
});

// ---- settings: mail automation ----
api.get('/mail/status', auth.requireAdmin, (req, res) => res.json(mailer.status()));
api.get('/mail/schedules', auth.requireAdmin, (req, res) => res.json(mailer.listSchedules()));
api.post('/mail/schedules', auth.requireAdmin, (req, res) => res.json(mailer.createSchedule(req.body)));
api.patch('/mail/schedules/:id', auth.requireAdmin, (req, res) => res.json(mailer.updateSchedule(req.params.id, req.body)));
api.delete('/mail/schedules/:id', auth.requireAdmin, (req, res) => res.json(mailer.removeSchedule(req.params.id)));
api.get('/settings/board_url', auth.requireAdmin, (req, res) => res.json({ value: store.getSetting('board_url') || '' }));
api.put('/settings/board_url', auth.requireAdmin, (req, res) => {
  const value = String((req.body || {}).value || '').trim();
  if (value && !/^https?:\/\/\S+$/i.test(value)) throw new HttpError(400, 'The link should start with http:// or https://');
  store.setSetting('board_url', value.slice(0, 300));
  res.json({ ok: true });
});

// ---- settings: logins ----
api.get('/users', auth.requireAdmin, (req, res) => res.json(auth.listUsers()));
api.post('/users', auth.requireAdmin, wrap(async (req, res) => { const b = req.body || {}; res.json(await auth.addUser(b.username, b.role, b.password)); }));
api.delete('/users/:name', auth.requireAdmin, (req, res) => res.json(auth.removeUser(req.params.name, req.user)));
api.put('/users/:name/role', auth.requireAdmin, (req, res) => res.json(auth.setRole(req.params.name, (req.body || {}).role, req.user)));
api.put('/users/:name/password', auth.requireAdmin, wrap(async (req, res) => res.json(await auth.setPassword(req.params.name, (req.body || {}).password, req))));

api.use((req, res, next) => next(new HttpError(404, 'Not found.')));
api.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  let status = err.status || err.statusCode || 500, message = err.message;
  if (err.type === 'entity.too.large') { status = 413; message = 'That is too much data for one request.'; }
  else if (err.type === 'entity.parse.failed') { status = 400; message = 'The request was not understood.'; }
  if (status >= 500) { console.error(`${req.method} ${req.originalUrl} failed:`, err); message = 'Something went wrong on the server. Nothing was changed — try again.'; }
  if (res.headersSent) return res.end();
  res.status(status).json({ error: message });
});
app.use('/api', api);

// ---------- the page ----------
const vendor = (file) => (req, res) => res.sendFile(file, { maxAge: '7d' });
app.get('/vendor/xlsx.full.min.js', vendor(path.join(ROOT, 'node_modules', 'xlsx', 'dist', 'xlsx.full.min.js')));
app.get('/vendor/chart.umd.js', vendor(path.join(ROOT, 'node_modules', 'chart.js', 'dist', 'chart.umd.js')));
app.use(express.static(path.join(ROOT, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') })); // always revalidated, so an update shows at once

// ---------- start ----------
async function main() {
  const first = await auth.ensureFirstAdmin();
  const server = app.listen(PORT, HOST, () => {
    console.log(`\nTarget vs Achieved Board is running:  http://localhost:${PORT}`);
    console.log(`Data is kept in: ${store.DATA_DIR}`);
    if (first && first.password) {
      console.log('\n  First sign-in (also saved in data/FIRST-LOGIN.txt):');
      console.log(`    Username: ${first.username}\n    Password: ${first.password}`);
      console.log('  Change it in Settings > Logins & access.\n');
    } else if (first) console.log(`\n  Admin login "${first.username}" created with the password from ADMIN_PASSWORD.\n`);
    if (!mailer.status().configured) console.log('Email sending is not set up (optional) — see README.md.');
  });
  server.requestTimeout = 15 * 60000; // large uploads on slow connections
  server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use — set PORT to another number.` : e); process.exit(1); });

  const timers = [setInterval(() => mailer.tick(), Number(process.env.MAIL_TICK_MS) || 30000), setInterval(() => auth.purgeSessions(), 3600000)];
  auth.purgeSessions();
  const stop = () => {
    timers.forEach(clearInterval);
    server.close(() => { try { store.db.close(); } catch (e) { /* already closed */ } process.exit(0); });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
