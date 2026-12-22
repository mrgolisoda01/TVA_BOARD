/* Uploads: the page sends a file in small pieces (a single request may not be large), the pieces wait in the
   database, and when the last one is in the file is read and saved in one transaction.
   A file is either saved completely or not at all — a dropped connection or a bad file changes nothing. */
'use strict';

const path = require('path');
const store = require('./db');
const { S } = store;
const { XLSX, P } = require('./core');
const { HttpError } = require('./auth');

const MAX_BYTES = (Number(process.env.MAX_UPLOAD_MB) || 40) * 1024 * 1024;
const PART_BYTES = 4 * 1024 * 1024; // the most one piece may hold (the page sends 3 MB pieces)
const STALE_MS = 6 * 3600000; // pieces of an upload that never finished are cleared after this long
const ID_RE = /^[a-f0-9]{32}$/;

const safeName = (raw) => {
  let name = String(raw || '');
  try { name = decodeURIComponent(name); } catch (e) { /* keep as sent */ }
  name = path.basename(name.replace(/\\/g, '/')).replace(/[^\w .()\-\[\]&,+]/g, '_').trim().slice(0, 120);
  return name || 'upload.xlsx';
};
const checkName = (raw) => {
  const name = safeName(raw);
  if (!/\.(xlsx|xlsm|xls|csv)$/i.test(name)) throw new HttpError(400, 'Upload an Excel file (.xlsx, .xlsm, .xls) or a CSV file.');
  return name;
};

// ---- receiving the pieces ----
async function savePart(req) {
  const id = String(req.get('x-upload-id') || ''), n = Number(req.get('x-part'));
  checkName(req.get('x-file-name'));
  if (!ID_RE.test(id) || !Number.isInteger(n) || n < 0 || n > 2000) throw new HttpError(400, 'The upload was not understood.');
  const data = Buffer.isBuffer(req.body) ? req.body : null;
  if (!data || !data.length) throw new HttpError(400, 'That file is empty.');
  if (data.length > PART_BYTES) throw new HttpError(413, 'That piece of the file is too large.');
  const have = (await store.one(`SELECT COALESCE(SUM(octet_length(data)), 0) AS bytes FROM ${S}.upload_parts WHERE upload_id = $1 AND n <> $2`, [id, n])).bytes;
  if (have + data.length > MAX_BYTES) {
    await dropParts(id);
    throw new HttpError(413, `That file is larger than ${Math.round(MAX_BYTES / 1048576)} MB.`);
  }
  await store.run(`INSERT INTO ${S}.upload_parts (upload_id, n, data, username, created_at) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (upload_id, n) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`, [id, n, data, req.user.username, Date.now()]);
  return { ok: true, part: n };
}
const dropParts = (id) => store.run(`DELETE FROM ${S}.upload_parts WHERE upload_id = $1`, [id]);
const dropStaleParts = () => store.run(`DELETE FROM ${S}.upload_parts WHERE created_at < $1`, [Date.now() - STALE_MS]);

// Puts the pieces back together. They are removed whether or not the file turns out to be usable.
async function collect(req) {
  const body = req.body || {}, id = String(body.uploadId || '');
  const name = checkName(body.fileName);
  if (!ID_RE.test(id)) throw new HttpError(400, 'The upload was not understood.');
  try {
    const parts = await store.all(`SELECT n, data FROM ${S}.upload_parts WHERE upload_id = $1 AND username = $2 ORDER BY n`, [id, req.user.username]);
    if (!parts.length || parts.length !== Number(body.parts) || parts.some((p, i) => p.n !== i)) throw new HttpError(400, 'The upload was interrupted — try again.');
    const buffer = Buffer.concat(parts.map((p) => p.data));
    return { name, buffer, size: buffer.length };
  } finally {
    await dropParts(id).catch(() => {});
  }
}

// Reads one uploaded Excel/CSV file and hands back clean rows (or the outlet report).
function parseFile(buffer, name, kind) {
  try {
    const isCsv = /\.csv$/i.test(name);
    // cellDates off: dates arrive as Excel serial numbers and are turned into the exact day, with no time-zone shift.
    // raw for CSV: text is left as typed, so 10-11-2026 is never guessed to be an American date.
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false, dense: true, raw: isCsv });
    if (kind === 'reference') return { reference: P.parseReference(wb) };
    const parsed = P.parseWorkbook(wb, name);
    return { rows: parsed.rows.map(P.stripDerived), meta: parsed.meta };
  } catch (e) {
    throw new HttpError(400, String((e && e.message) || e));
  }
}

const validDate = (s) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(s || ''));
  if (!m) return false;
  const d = +m[1], mo = +m[2], y = +m[3];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate() && y >= 2000 && y <= 2100;
};
const pad = (n) => String(n).padStart(2, '0');
function dateFromName(name) {
  const m = /(?:^|\D)(\d{1,2})[-_.](\d{1,2})[-_.](\d{4})(?:\D|$)/.exec(name);
  const s = m ? `${pad(m[1])}-${pad(m[2])}-${m[3]}` : '';
  return validDate(s) ? s : '';
}
function todayIST() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.day}-${p.month}-${p.year}`;
}

// Sorts parsed rows into days. Rows must belong to a day: a file with no Date column takes the date in its name (or today).
function splitByDate(rows, fileName, warnings) {
  const dated = rows.filter((r) => validDate(r.date));
  let list = dated;
  if (!dated.length) {
    const fallback = dateFromName(fileName) || todayIST();
    list = rows.map((r) => Object.assign({}, r, { date: fallback }));
    warnings.push(`The file has no readable Date column, so all ${rows.length} rows were saved under ${fallback}` + (dateFromName(fileName) ? ' (the date in the file name).' : " (today's date)."));
  } else if (dated.length < rows.length) {
    warnings.push(`${rows.length - dated.length} row${rows.length - dated.length === 1 ? '' : 's'} had no readable date and were left out.`);
  }
  const byDate = new Map();
  for (const r of list) { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); }
  return byDate;
}

async function uploadDaily(req) {
  const f = await collect(req);
  const parsed = parseFile(f.buffer, f.name, 'daily');
  if (!parsed.rows.length) throw new HttpError(400, 'The report sheet has no data rows.');
  const warnings = (parsed.meta.warnings || []).slice();
  const byDate = splitByDate(parsed.rows, f.name, warnings);
  const saved = await store.saveDaily({ byDate, fileName: f.name, size: f.size, warnings, user: req.user.username });
  return { ok: true, fileName: f.name, rowCount: saved.rowCount, dates: saved.dates, replaced: saved.replaced, warnings, uploadedAt: saved.uploadedAt };
}

// The outlet report holds sales per outlet per month. Months in the new file replace the same months already stored;
// other months are kept, so last month's basis is still there after next month's report is uploaded.
function mergeReference(old, fresh) {
  if (!old || !old.months) return fresh;
  const months = Object.assign({}, old.months, fresh.months);
  const perMonth = Object.assign({}, (old.stats && old.stats.perMonth) || {}, (fresh.stats && fresh.stats.perMonth) || {});
  for (const m of fresh.stats.months) if (!fresh.months[m]) delete months[m]; // the new file covers the month and it has no sales
  const used = new Set(Object.values(months).flatMap((m) => Object.keys(m)));
  const outlets = {};
  for (const src of [old.outlets || {}, fresh.outlets || {}]) for (const id in src) if (used.has(id)) outlets[id] = src[id];
  return { months, outlets, stats: { rows: fresh.stats.rows, months: Object.keys(perMonth).sort(), perMonth } };
}

async function uploadReference(req) {
  const f = await collect(req);
  const { reference } = parseFile(f.buffer, f.name, 'reference');
  if (!reference.stats.months.length) throw new HttpError(400, 'No dated rows with Achieved Total Crate were found.');
  const row = await store.saveReference({ fileName: f.name, merge: (current) => mergeReference(current, reference), size: f.size, user: req.user.username });
  const pm = reference.stats.perMonth;
  return { ok: true, fileName: f.name, months: reference.stats.months.map((m) => ({ month: m, outlets: pm[m].outlets, crates: pm[m].crates })), allMonths: row.months };
}

module.exports = { savePart, uploadDaily, uploadReference, dropStaleParts, splitByDate, mergeReference, validDate, todayIST, parseFile };
