/* Target vs Achieved Board — the web app itself: the page's requests under /api, and (when run on a computer) the page.
   It keeps nothing in memory or on disk that matters, so it runs equally as a normal server (server/start.js) or as
   a Vercel Function (index.js). */
'use strict';

require('./env');
const path = require('path');
const express = require('express');
const compression = require('compression');
const store = require('./db');
const auth = require('./auth');
const ingest = require('./ingest');
const trends = require('./trends');
const mailer = require('./mailer');

const { S } = store;
const { HttpError } = auth;
const ROOT = path.join(__dirname, '..');
const ON_VERCEL = !!process.env.VERCEL;
const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

// Work that may finish after the answer has gone out (Vercel keeps the function alive for it).
function background(promise) {
  const p = Promise.resolve(promise).catch((e) => console.error('Background work failed:', e));
  try { require('@vercel/functions').waitUntil(p); } catch (e) { /* not on Vercel */ }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(compression());
if (!ON_VERCEL) { // on Vercel the same headers are set for every answer in vercel.json
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });
}

// ---------- API ----------
const api = express.Router();
api.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

// ---- the daily job (Vercel Cron, see vercel.json): due emails and housekeeping ----
async function dailyJob() {
  const sent = await mailer.tick();
  await auth.purgeSessions();
  await ingest.dropStaleParts();
  return { ok: true, sent };
}
api.get('/cron/daily', wrap(async (req, res) => {
  const secret = process.env.CRON_SECRET || '';
  if (!secret || req.get('authorization') !== `Bearer ${secret}`) throw new HttpError(401, 'Not allowed.');
  res.json(await dailyJob());
}));

api.use((req, res, next) => {
  // Changes must come from the board's own page (a custom header a foreign site cannot send with the cookie).
  if (!['GET', 'HEAD'].includes(req.method) && req.get('x-requested-with') !== 'tva') return next(new HttpError(403, 'This request did not come from the board.'));
  next();
});
api.use(express.json({ limit: '2mb' }));
api.use(auth.authenticate);

// While someone is using the board, due emails are checked about once a minute (there is no clock-watching server).
let lastMailCheck = 0;
api.use((req, res, next) => {
  if (req.user && Date.now() - lastMailCheck > 60000) { lastMailCheck = Date.now(); background(mailer.tick()); }
  next();
});

api.get('/health', wrap(async (req, res) => res.json({ ok: true, days: (await store.listDays()).length })));

// ---- sign-in ----
api.post('/login', wrap(async (req, res) => {
  const body = req.body || {};
  const s = await auth.login(body.username, body.password);
  auth.setCookie(req, res, s.token);
  res.json({ ok: true, username: s.username, role: s.role });
}));
api.post('/logout', wrap(async (req, res) => { await auth.logout(req); auth.setCookie(req, res, ''); res.json({ ok: true }); }));
api.get('/me', auth.requireUser, (req, res) => res.json(req.user));

// ---- the board: one day at a time ----
// Answers "nothing changed" (304) when the page already holds this version, so repeat visits cost almost nothing.
function cached(req, res, tag) {
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', tag);
  if (req.get('if-none-match') === tag) { res.status(304).end(); return true; }
  return false;
}
api.get('/dates', auth.requireUser, wrap(async (req, res) => res.json(await store.listDays())));
api.get('/board', auth.requireUser, wrap(async (req, res) => {
  const date = String(req.query.date || '');
  const day = await store.getDay(date);
  if (!day) throw new HttpError(404, `There is no data saved for ${date || 'that day'}.`);
  if (cached(req, res, `"day-${day.dateKey}-${day.upload_id}"`)) return;
  const block = await store.dayBlock(date);
  res.json({
    date: day.date, cols: block.cols, rows: block.rows,
    meta: { fileName: day.file_name, uploadedAt: day.uploaded_at, rowCount: day.row_count, warnings: store.json(day.warnings, []) },
  });
}));
// A file arrives in pieces (uploads/parts), then one request says "that was all of it" and it is read and saved.
api.post('/uploads/parts', auth.requireAdmin, express.raw({ type: 'application/octet-stream', limit: '4mb' }), wrap(async (req, res) => res.json(await ingest.savePart(req))));
api.post('/uploads', auth.requireAdmin, wrap(async (req, res) => res.json(await ingest.uploadDaily(req))));

// ---- outlet report (burn basis) ----
api.get('/reference', auth.requireUser, wrap(async (req, res) => {
  if (cached(req, res, `"ref-${await store.referenceVersion()}"`)) return;
  res.json(await store.getReference());
}));
api.post('/reference', auth.requireAdmin, wrap(async (req, res) => res.json(await ingest.uploadReference(req))));

// ---- trends and the PJP roster ----
api.post('/trends', auth.requireUser, wrap(async (req, res) => res.json(await trends.compare(req.body || {}))));
api.get('/roster', auth.requireUser, wrap(async (req, res) => {
  const r = await trends.roster();
  if (cached(req, res, `"roster2-${r.version}"`)) return;
  res.json({ cols: r.cols, rows: r.rows });
}));

// ---- PJP ----
const text = (v, max, what) => {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > max) throw new HttpError(400, `${what} is missing or too long.`);
  return s;
};
api.get('/pjp', auth.requireUser, wrap(async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'Pick a month.');
  const rows = await store.all(`SELECT employee, month, entries, file_name, updated_at FROM ${S}.pjp WHERE month = $1`, [month]);
  res.json(rows.map((r) => ({ employee: r.employee, month: r.month, entries: store.json(r.entries, []), file_name: r.file_name, updated_at: r.updated_at })));
}));
api.put('/pjp', auth.requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const employee = text(b.employee, 200, 'The employee'), month = String(b.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'Pick a month.');
  if (!Array.isArray(b.entries) || b.entries.length > 62) throw new HttpError(400, 'The plan is not in the expected shape.');
  const entries = b.entries.filter((e) => e && /^\d{2}-\d{2}-\d{4}$/.test(e.date)).map((e) => ({
    date: e.date, route: String(e.route == null ? '' : e.route).slice(0, 200), match: e.kind === 'off' || e.match == null ? null : String(e.match).slice(0, 200),
    kind: e.kind === 'off' ? 'off' : 'route', how: e.how == null ? null : String(e.how).slice(0, 20),
  }));
  const row = { employee, month, entries, file_name: b.file_name ? String(b.file_name).slice(0, 200) : null, updated_at: store.now() };
  await store.run(`INSERT INTO ${S}.pjp (employee, month, entries, file_name, updated_at) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (employee, month) DO UPDATE SET entries = excluded.entries, file_name = excluded.file_name, updated_at = excluded.updated_at`,
    [row.employee, row.month, JSON.stringify(row.entries), row.file_name, row.updated_at]);
  res.json(row);
}));
api.get('/pjp/routes', auth.requireUser, wrap(async (req, res) => res.json(await store.all(`SELECT employee, pjp_route, route FROM ${S}.pjp_routes`))));
api.put('/pjp/routes', auth.requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  await store.run(`INSERT INTO ${S}.pjp_routes (employee, pjp_route, route) VALUES ($1, $2, $3) ON CONFLICT (employee, pjp_route) DO UPDATE SET route = excluded.route`,
    [text(b.employee, 200, 'The employee'), text(b.pjp_route, 200, 'The PJP route name'), text(b.route, 200, 'The route')]);
  res.json({ ok: true });
}));

// ---- settings: mail automation ----
api.get('/mail/status', auth.requireAdmin, wrap(async (req, res) => res.json(await mailer.status())));
api.get('/mail/schedules', auth.requireAdmin, wrap(async (req, res) => res.json(await mailer.listSchedules())));
api.post('/mail/schedules', auth.requireAdmin, wrap(async (req, res) => res.json(await mailer.createSchedule(req.body))));
api.patch('/mail/schedules/:id', auth.requireAdmin, wrap(async (req, res) => res.json(await mailer.updateSchedule(req.params.id, req.body))));
api.delete('/mail/schedules/:id', auth.requireAdmin, wrap(async (req, res) => res.json(await mailer.removeSchedule(req.params.id))));
api.get('/settings/board_url', auth.requireAdmin, wrap(async (req, res) => res.json({ value: await store.getSetting('board_url') || '' })));
api.put('/settings/board_url', auth.requireAdmin, wrap(async (req, res) => {
  const value = String((req.body || {}).value || '').trim();
  if (value && !/^https?:\/\/\S+$/i.test(value)) throw new HttpError(400, 'The link should start with http:// or https://');
  await store.setSetting('board_url', value.slice(0, 300));
  res.json({ ok: true });
}));

// ---- settings: logins ----
api.get('/users', auth.requireAdmin, wrap(async (req, res) => res.json(await auth.listUsers())));
api.post('/users', auth.requireAdmin, wrap(async (req, res) => { const b = req.body || {}; res.json(await auth.addUser(b.username, b.role, b.password)); }));
api.delete('/users/:name', auth.requireAdmin, wrap(async (req, res) => res.json(await auth.removeUser(req.params.name, req.user))));
api.put('/users/:name/role', auth.requireAdmin, wrap(async (req, res) => res.json(await auth.setRole(req.params.name, (req.body || {}).role, req.user))));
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
// On Vercel everything in "public" is served straight from its network and never reaches this code.
app.use(express.static(path.join(ROOT, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') })); // always revalidated, so an update shows at once

module.exports = app;
module.exports.dailyJob = dailyJob;
