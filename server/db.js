/* Storage: a Postgres database (Supabase), reached through DATABASE_URL.
   Each day's visits are kept as one compressed block, so a day is read or replaced in a single step, and every
   save is a transaction — it is all-or-nothing. Nothing is kept on the server's own disk. */
'use strict';

require('./env');
const zlib = require('zlib');
const { promisify } = require('util');
const { Pool, types } = require('pg');

types.setTypeParser(20, Number); // bigint (counts, expiry times) as plain numbers

const S = process.env.DB_SCHEMA || 'tva';
if (!/^[a-z_][a-z0-9_]*$/.test(S)) throw new Error('DB_SCHEMA must be a plain lowercase name.');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set — see .env.example.');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_MAX) || 4, idleTimeoutMillis: 5000, connectionTimeoutMillis: 15000,
});
pool.on('error', (e) => console.error('Database connection dropped:', e.message));
try { require('@vercel/functions').attachDatabasePool(pool); } catch (e) { /* not on Vercel */ }

const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);
const pack = async (value) => gzip(Buffer.from(JSON.stringify(value)));
const unpack = async (buf) => JSON.parse((await gunzip(buf)).toString());

const all = async (text, params, c) => (await (c || pool).query(text, params)).rows;
const one = async (text, params, c) => (await (c || pool).query(text, params)).rows[0] || null;
const run = async (text, params, c) => (await (c || pool).query(text, params)).rowCount;

// All-or-nothing: either every statement inside fn is saved, or none is. fn gets the connection to pass along.
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (e2) { /* already rolled back */ }
    throw e;
  } finally { c.release(); }
}
// One writer at a time for the same thing, even when several copies of the server are running.
const lock = (c, name) => c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${S}:${name}`]);

// The fields kept for every visit row — the same list the page uses (TVAParse.RAW_KEYS), in the same order.
const VISIT_COLS = ['date', 'state', 'franchise', 'franchiseId', 'route', 'routeCode', 'outlet', 'outletId', 'visicooler', 'employee', 'reportingTo',
  'durationMin', 'activity', 'orderTaken', 'beatPulse', 'target', 'totalCrate', 'orderValue', 'invoiceValue', 'collection', 'achieved'];
const NUMERIC_COLS = new Set(['durationMin', 'target', 'totalCrate', 'orderValue', 'invoiceValue', 'collection', 'achieved']);

const now = () => new Date().toISOString();
const dateKey = (s) => { const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(s)); return m ? Number(m[3] + m[2] + m[1]) : 0; };
const keyToDate = (k) => { const s = String(k); return `${s.slice(6, 8)}-${s.slice(4, 6)}-${s.slice(0, 4)}`; };
const json = (s, fallback) => { try { return s == null ? fallback : JSON.parse(s); } catch (e) { return fallback; } };

// ---- days and visits ----
const DAY_META = 'date_key AS "dateKey", date, row_count, upload_id, file_name, uploaded_at, warnings';
const toObjects = (block) => block.rows.map((arr) => { const o = {}; for (let i = 0; i < block.cols.length; i++) o[block.cols[i]] = arr[i]; return o; });

const listDays = async () => (await all(`SELECT date, row_count, file_name, uploaded_at FROM ${S}.days ORDER BY date_key DESC`))
  .map((d) => ({ date: d.date, rows: d.row_count, fileName: d.file_name, uploadedAt: d.uploaded_at }));
const getDay = (date) => one(`SELECT ${DAY_META} FROM ${S}.days WHERE date_key = $1`, [dateKey(date)]);
// One day as it is stored: { cols, rows } with each row an array in the order of cols.
async function dayBlock(date) {
  const r = await one(`SELECT data FROM ${S}.days WHERE date_key = $1`, [dateKey(date)]);
  return r ? unpack(r.data) : { cols: VISIT_COLS, rows: [] };
}
const visitsFor = async (date) => toObjects(await dayBlock(date));
// Several days at once: Map of dd-mm-yyyy -> row objects.
async function visitsForKeys(keys) {
  const out = new Map();
  if (!keys.length) return out;
  for (const r of await all(`SELECT date, data FROM ${S}.days WHERE date_key = ANY($1::int[])`, [keys])) out.set(r.date, toObjects(await unpack(r.data)));
  return out;
}
// Every row from a day onwards, oldest day first.
async function visitsSince(key) {
  const out = [];
  for (const r of await all(`SELECT data FROM ${S}.days WHERE date_key >= $1 ORDER BY date_key`, [key])) for (const row of toObjects(await unpack(r.data))) out.push(row);
  return out;
}
// Changes whenever any day is added or replaced.
async function daysVersion() {
  const r = await one(`SELECT COALESCE(MAX(date_key), 0) AS newest, COALESCE(MAX(upload_id), 0) AS upload, COUNT(*) AS days FROM ${S}.days`);
  return { newest: r.newest, version: `${r.newest}-${r.upload}-${r.days}` };
}

const cell = (row, c) => {
  const v = row[c];
  if (NUMERIC_COLS.has(c)) return typeof v === 'number' && isFinite(v) ? v : null;
  return v == null ? '' : String(v);
};

// Saves one parsed daily file: each day in it replaces whatever was stored for that day; other days are untouched.
async function saveDaily({ byDate, fileName, size, warnings, user }) {
  const dates = [...byDate.keys()].sort((a, b) => dateKey(b) - dateKey(a)); // newest first
  const blocks = new Map();
  for (const d of dates) blocks.set(d, await pack({ cols: VISIT_COLS, rows: byDate.get(d).map((r) => VISIT_COLS.map((c) => (c === 'date' ? d : cell(r, c)))) }));
  return tx(async (c) => {
    await lock(c, 'daily');
    const at = now();
    const rowCount = dates.reduce((n, d) => n + byDate.get(d).length, 0);
    const had = new Set((await all(`SELECT date FROM ${S}.days WHERE date_key = ANY($1::int[])`, [dates.map(dateKey)], c)).map((r) => r.date));
    const up = await one(`INSERT INTO ${S}.uploads (kind, file_name, size, row_count, dates, warnings, uploaded_by, uploaded_at) VALUES ('daily', $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [fileName, size, rowCount, JSON.stringify(dates), JSON.stringify(warnings), user, at], c);
    for (const d of dates) {
      await run(`INSERT INTO ${S}.days (date_key, date, row_count, upload_id, file_name, uploaded_at, warnings, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (date_key) DO UPDATE SET date = excluded.date, row_count = excluded.row_count, upload_id = excluded.upload_id, file_name = excluded.file_name,
          uploaded_at = excluded.uploaded_at, warnings = excluded.warnings, data = excluded.data, cells = NULL, cells_ref = NULL`,
        [dateKey(d), d, byDate.get(d).length, up.id, fileName, at, JSON.stringify(warnings), blocks.get(d)], c);
    }
    return { uploadId: up.id, dates, rowCount, replaced: dates.filter((d) => had.has(d)), uploadedAt: at };
  });
}

async function latestUpload() {
  const u = await one(`SELECT file_name, uploaded_at, dates FROM ${S}.uploads WHERE kind = 'daily' ORDER BY id DESC LIMIT 1`);
  return u ? { file_name: u.file_name, uploaded_at: u.uploaded_at, dates: json(u.dates, []) } : null;
}

// ---- outlet report (burn basis) ----
const shapeRef = (r) => (r ? { file_name: r.file_name, months: json(r.months, []), outlet_count: r.outlet_count, data: json(r.data, null), uploaded_at: r.uploaded_at, version: r.version } : null);
const getReference = async (c) => shapeRef(await one(`SELECT * FROM ${S}.reference WHERE id = 1`, [], c));
const referenceVersion = async () => { const r = await one(`SELECT version FROM ${S}.reference WHERE id = 1`); return r ? r.version : 0; };
// merge(current data or null) gives the data to store, so reading the old report and writing the new one cannot interleave.
async function saveReference({ fileName, merge, size, user }) {
  return tx(async (c) => {
    await lock(c, 'reference');
    const cur = await getReference(c);
    const data = merge(cur && cur.data), at = now();
    const months = Object.keys(data.months).sort();
    const outletCount = new Set(months.flatMap((m) => Object.keys(data.months[m]))).size;
    await run(`INSERT INTO ${S}.reference (id, file_name, months, outlet_count, data, uploaded_at, version) VALUES (1, $1, $2, $3, $4, $5, 1)
      ON CONFLICT (id) DO UPDATE SET file_name = excluded.file_name, months = excluded.months, outlet_count = excluded.outlet_count,
        data = excluded.data, uploaded_at = excluded.uploaded_at, version = ${S}.reference.version + 1`,
      [fileName, JSON.stringify(months), outletCount, JSON.stringify(data), at], c);
    await run(`INSERT INTO ${S}.uploads (kind, file_name, size, row_count, dates, warnings, uploaded_by, uploaded_at) VALUES ('reference', $1, $2, $3, $4, '[]', $5, $6)`,
      [fileName, size, data.stats ? data.stats.rows : null, JSON.stringify(months), user, at], c);
    return getReference(c);
  });
}

// ---- settings ----
const getSetting = async (key) => { const r = await one(`SELECT value FROM ${S}.settings WHERE key = $1`, [key]); return r ? r.value : null; };
const setSetting = (key, value) => run(`INSERT INTO ${S}.settings (key, value, updated_at) VALUES ($1, $2, $3)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [key, value == null ? null : String(value), now()]);

module.exports = {
  S, pool, all, one, run, tx, lock, pack, unpack, now, json, dateKey, keyToDate, VISIT_COLS,
  listDays, getDay, dayBlock, visitsFor, visitsForKeys, visitsSince, daysVersion, saveDaily, latestUpload,
  getReference, referenceVersion, saveReference, getSetting, setSetting,
  close: () => pool.end(),
};
