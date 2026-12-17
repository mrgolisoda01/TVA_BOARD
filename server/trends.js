/* Trends and the PJP roster, worked out on the server.
   Each day is boiled down once to small totals per (state, employee) and kept in memory; a comparison over weeks or
   months then only adds those totals up, so the page never has to download or crunch the raw rows. */
'use strict';

const store = require('./db');
const { P, M } = require('./core');
const { events } = require('./ingest');
const { HttpError } = require('./auth');

const DAY_MS = 86400000;
const MAX_SPAN_DAYS = 400;
const ROSTER_DAYS = 45;
const ROSTER_COLS = ['date', 'state', 'franchise', 'route', 'routeCode', 'outlet', 'outletId', 'visicooler', 'employee', 'reportingTo', 'beatPulse'];

const parse = (s) => { const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(s || '')); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : NaN; };
const str = (t) => { const d = new Date(t); return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`; };

// ---- adding aggregates together ----
// M.aggregate() gives plain sums plus a few figures derived from them. Sums add up; the derived ones are recomputed
// with the same rules as metrics.js (the test suite checks this against M.aggregate on the raw rows).
const DERIVED = new Set(['notVisited', 'coverage', 'achPct', 'durationAvg', 'status']);
function sumAggs(list) {
  const a = M.aggregate([]);
  for (const x of list) {
    for (const k in x) {
      if (DERIVED.has(k)) continue;
      const v = x[k];
      if (typeof v === 'number') a[k] = (a[k] || 0) + v;
      else if (v && typeof v === 'object') { const t = a[k] || (a[k] = {}); for (const kk in v) t[kk] = (t[kk] || 0) + v[kk]; }
    }
  }
  a.notVisited = a.outlets - a.visited;
  a.coverage = a.outlets ? a.visited / a.outlets : 0;
  a.achPct = a.target > 0 ? a.achieved / a.target : null;
  a.durationAvg = a.durationCount ? a.durationSum / a.durationCount : null;
  a.status = a.target <= 0 ? (a.achieved > 0 ? 'New volume' : 'No target')
    : a.achieved < a.target ? 'Target Not Achieved' : a.achieved > a.target ? 'Excess Achieved' : 'Target Achieved';
  return a;
}

// ---- one day -> totals per (state, employee), cached ----
const dayCache = new Map(); // dd-mm-yyyy -> [{ state, employee, label, sub, agg }]
function dayCells(date) {
  let cells = dayCache.get(date);
  if (cells) return cells;
  cells = [];
  if (store.getDay(date)) {
    const rows = P.finalize(store.visitsFor(date));
    const map = new Map();
    for (const r of rows) {
      const key = r.state + '\u0000' + r.employee;
      let c = map.get(key);
      if (!c) map.set(key, c = { state: r.state, employee: r.employee, label: r.displayName, sub: [r.area, r.franchise].filter(Boolean).join(' · '), rows: [] });
      c.rows.push(r);
    }
    cells = [...map.values()].map((c) => ({ state: c.state, employee: c.employee, label: c.label, sub: c.sub, agg: M.aggregate(c.rows) }));
  }
  dayCache.set(date, cells);
  return cells;
}

function readSide(x, name) {
  const from = parse(x && x.from), to = parse(x && x.to);
  if (isNaN(from) || isNaN(to)) throw new HttpError(400, `The ${name} period needs two dates.`);
  const side = from <= to ? { from, to } : { from: to, to: from };
  if ((side.to - side.from) / DAY_MS > MAX_SPAN_DAYS) throw new HttpError(400, 'A period can be at most 400 days long.');
  return side;
}
const daysBetween = (from, to) => { const out = []; for (let t = from; t <= to; t += DAY_MS) out.push(t); return out; };

// Same rules as the page used to apply in the browser: earlier side vs later side, same weekdays when the two
// periods are equally long and a whole number of weeks apart, then by state and by employee, plus a day-by-day series.
function compare(body) {
  let E = readSide(body.earlier, 'first'), L = readSide(body.later, 'second');
  if (E.from > L.from) { const t = E; E = L; L = t; }
  const state = typeof body.state === 'string' && body.state ? body.state : 'all';

  const memo = new Map();
  const all = (t) => dayCells(str(t));
  const cellsFor = (t) => {
    if (state === 'all') return all(t);
    let c = memo.get(t);
    if (!c) memo.set(t, c = all(t).filter((x) => x.state === state));
    return c;
  };
  const has = (t) => cellsFor(t).length > 0;
  const concat = (days) => days.flatMap(cellsFor);
  const aggOf = (cells) => (cells.length ? sumAggs(cells.map((c) => c.agg)) : null);

  let daysE = daysBetween(E.from, E.to).filter(has), daysL = daysBetween(L.from, L.to).filter(has);
  const lenE = (E.to - E.from) / DAY_MS, lenL = (L.to - L.from) / DAY_MS, gap = (L.from - E.from) / DAY_MS;
  const aligned = lenE === lenL && gap > 0 && gap % 7 === 0;
  let dropped = [], noMatch = false;
  if (aligned) {
    const shift = gap * DAY_MS;
    const matchedL = daysL.filter((t) => has(t - shift));
    if (matchedL.length) { dropped = daysL.filter((t) => !has(t - shift)).concat(daysE.filter((t) => !has(t + shift))); daysL = matchedL; daysE = matchedL.map((t) => t - shift); }
    else noMatch = daysL.length > 0 && daysE.length > 0;
  }
  const cellsE = concat(daysE), cellsL = concat(daysL);

  // day by day across both sides (at most 62 days, ending at the later side's end)
  const hi = Math.max(E.to, L.to), lo = Math.max(E.from, hi - 61 * DAY_MS);
  const stateSet = new Set();
  const days = daysBetween(lo, hi).map((t) => {
    all(t).forEach((c) => { if (c.state) stateSet.add(c.state); });
    return { date: str(t), agg: aggOf(cellsFor(t)) };
  });

  const group = (cells, mode) => {
    const map = new Map();
    for (const c of cells) {
      const key = mode === 'state' ? c.state : c.employee;
      let g = map.get(key);
      if (!g) map.set(key, g = { key, label: mode === 'state' ? c.state : c.label, sub: mode === 'state' ? '' : c.sub, aggs: [] });
      g.aggs.push(c.agg);
    }
    return [...map.values()];
  };
  const groupCmp = (mode) => {
    const map = new Map();
    group(cellsL, mode).forEach((g) => map.set(g.key, { key: g.key, label: g.label, sub: g.sub, aggL: sumAggs(g.aggs), aggE: null }));
    group(cellsE, mode).forEach((g) => {
      if (map.has(g.key)) map.get(g.key).aggE = sumAggs(g.aggs);
      else map.set(g.key, { key: g.key, label: g.label, sub: g.sub, aggL: null, aggE: sumAggs(g.aggs) });
    });
    return [...map.values()].sort((a, b) => ((b.aggL ? b.aggL.burn : -1) - (a.aggL ? a.aggL.burn : -1)) || String(a.label).localeCompare(String(b.label)));
  };

  return {
    cmp: { aligned, noMatch, daysE: daysE.map(str), daysL: daysL.map(str), dropped: dropped.map(str), aggE: aggOf(cellsE), aggL: aggOf(cellsL) },
    days, byState: groupCmp('state'), byEmp: groupCmp('employee'), states: [...stateSet].sort(),
  };
}

// ---- PJP roster: the latest row of every outlet per employee and route, over the recent weeks ----
let rosterCache = null;
function roster() {
  if (rosterCache) return rosterCache;
  const newest = store.newestDayKey();
  const latest = new Map();
  if (newest) {
    const cutoff = store.dateKey(str(parse(store.keyToDate(newest)) - ROSTER_DAYS * DAY_MS));
    for (const r of store.visitsSince(cutoff)) { // oldest first, so a later day overwrites an earlier one
      latest.set(`${r.employee}|${r.route}|${r.outletId || `${String(r.outlet).toLowerCase()}|${r.routeCode}`}`, r);
    }
  }
  rosterCache = { version: `${newest}-${latest.size}-${Date.now()}`, cols: ROSTER_COLS, rows: [...latest.values()].map((r) => ROSTER_COLS.map((c) => r[c])) };
  return rosterCache;
}

function loadReference() {
  const ref = store.getReference();
  P.setReference(ref ? ref.data : null); // burn basis used by finalize() everywhere on the server
}
loadReference();

events.on('daily', (dates) => { dates.forEach((d) => dayCache.delete(d)); rosterCache = null; });
events.on('reference', () => { loadReference(); dayCache.clear(); });

module.exports = { compare, roster, sumAggs, dayCells, clear: () => { dayCache.clear(); rosterCache = null; loadReference(); } };
