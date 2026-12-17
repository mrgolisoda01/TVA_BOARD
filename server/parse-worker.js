/* Runs in a background thread: reads one uploaded Excel/CSV file and hands back clean rows.
   Keeping this off the main thread means the board stays responsive for everyone while a big file is read. */
'use strict';

const fs = require('fs');
const { parentPort, workerData } = require('worker_threads');
const { XLSX, P } = require('./core');

try {
  const { file, name, kind } = workerData;
  const isCsv = /\.csv$/i.test(name);
  // cellDates off: dates arrive as Excel serial numbers and are turned into the exact day, with no time-zone shift.
  // raw for CSV: text is left as typed, so 10-11-2026 is never guessed to be an American date.
  const wb = XLSX.read(fs.readFileSync(file), { type: 'buffer', cellDates: false, dense: true, raw: isCsv });
  if (kind === 'reference') {
    parentPort.postMessage({ ok: true, reference: P.parseReference(wb) });
  } else {
    const parsed = P.parseWorkbook(wb, name);
    parentPort.postMessage({ ok: true, rows: parsed.rows.map(P.stripDerived), meta: parsed.meta });
  }
} catch (e) {
  parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
}
