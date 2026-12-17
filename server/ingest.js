/* Uploads: the file is streamed to disk, read in a background thread, then saved in one transaction.
   A file is either saved completely or not at all — a dropped connection or a bad file changes nothing. */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { EventEmitter } = require('events');
const store = require('./db');
const { HttpError } = require('./auth');

const MAX_BYTES = (Number(process.env.MAX_UPLOAD_MB) || 150) * 1024 * 1024;
const KEEP_FILES = Number(process.env.KEEP_FILES) || 120; // original uploads kept on disk as a safety copy
const events = new EventEmitter(); // 'daily' (dates) and 'reference' — lets the caches drop what changed

const safeName = (raw) => {
  let name = String(raw || '');
  try { name = decodeURIComponent(name); } catch (e) { /* keep as sent */ }
  name = path.basename(name.replace(/\\/g, '/')).replace(/[^\w .()\-\[\]&,+]/g, '_').trim().slice(0, 120);
  return name || 'upload.xlsx';
};

// Streams the request body to data/files and resolves with where it landed.
function receive(req) {
  return new Promise((resolve, reject) => {
    const name = safeName(req.get('x-file-name'));
    if (!/\.(xlsx|xlsm|xls|csv)$/i.test(name)) { req.resume(); reject(new HttpError(400, 'Upload an Excel file (.xlsx, .xlsm, .xls) or a CSV file.')); return; }
    const storedAs = `${new Date().toISOString().replace(/[:.]/g, '-')}_${name}`;
    const file = path.join(store.FILES_DIR, storedAs);
    const out = fs.createWriteStream(file);
    let size = 0, done = false;
    const fail = (err) => { if (done) return; done = true; out.destroy(); fs.rm(file, { force: true }, () => {}); reject(err); };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) { req.unpipe(out); req.resume(); fail(new HttpError(413, `That file is larger than ${Math.round(MAX_BYTES / 1048576)} MB.`)); }
    });
    req.on('aborted', () => fail(new HttpError(400, 'The upload was interrupted.')));
    req.on('error', () => fail(new HttpError(400, 'The upload was interrupted.')));
    out.on('error', (e) => fail(new HttpError(500, 'The server could not store the file: ' + e.message)));
    out.on('finish', () => {
      if (done) return;
      if (!size) { fail(new HttpError(400, 'That file is empty.')); return; }
      done = true; resolve({ name, storedAs, file, size });
    });
    req.pipe(out);
  });
}

function parseInWorker(file, name, kind) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'parse-worker.js'), { workerData: { file, name, kind } });
    let settled = false;
    w.once('message', (m) => { settled = true; m.ok ? resolve(m) : reject(new HttpError(400, m.error)); });
    w.once('error', (e) => { if (!settled) { settled = true; reject(new HttpError(400, 'The file could not be read: ' + (e.message || e))); } });
    w.once('exit', (code) => { if (!settled) reject(new HttpError(500, `Reading the file stopped unexpectedly (code ${code}). It may be too large for this server's memory.`)); });
  });
}

// One upload is read and saved at a time; the next waits its turn.
let queue = Promise.resolve();
const inTurn = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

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

function prune() { // keep the newest original files, delete older ones
  try {
    const keep = new Set(store.storedFiles().slice(0, KEEP_FILES));
    for (const f of fs.readdirSync(store.FILES_DIR)) if (!keep.has(f)) fs.rm(path.join(store.FILES_DIR, f), { force: true }, () => {});
  } catch (e) { console.error('Could not tidy the stored files:', e.message); }
}

async function uploadDaily(req) {
  const f = await receive(req);
  return inTurn(async () => {
    try {
      const parsed = await parseInWorker(f.file, f.name, 'daily');
      if (!parsed.rows.length) throw new HttpError(400, 'The report sheet has no data rows.');
      const warnings = (parsed.meta.warnings || []).slice();
      const byDate = splitByDate(parsed.rows, f.name, warnings);
      const saved = store.saveDaily({ byDate, fileName: f.name, storedAs: f.storedAs, size: f.size, warnings, user: req.user.username });
      events.emit('daily', saved.dates);
      prune();
      return { ok: true, fileName: f.name, rowCount: saved.rowCount, dates: saved.dates, replaced: saved.replaced, warnings, uploadedAt: saved.uploadedAt };
    } catch (e) {
      fs.rm(f.file, { force: true }, () => {});
      throw e;
    }
  });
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
  const f = await receive(req);
  return inTurn(async () => {
    try {
      const { reference } = await parseInWorker(f.file, f.name, 'reference');
      if (!reference.stats.months.length) throw new HttpError(400, 'No dated rows with Achieved Total Crate were found.');
      const current = store.getReference();
      const row = store.saveReference({ fileName: f.name, data: mergeReference(current && current.data, reference), storedAs: f.storedAs, size: f.size, user: req.user.username });
      events.emit('reference');
      prune();
      const pm = reference.stats.perMonth;
      return { ok: true, fileName: f.name, months: reference.stats.months.map((m) => ({ month: m, outlets: pm[m].outlets, crates: pm[m].crates })), allMonths: row.months };
    } catch (e) {
      fs.rm(f.file, { force: true }, () => {});
      throw e;
    }
  });
}

module.exports = { uploadDaily, uploadReference, events, splitByDate, mergeReference, validDate, todayIST, parseInWorker };
