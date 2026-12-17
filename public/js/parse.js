/* Target vs Achieved Board — parse.js
   Turns the "Target VS Achieved" Excel export (read with SheetJS) into clean rows.
   Works in the browser (window.XLSX) and in Node (global.XLSX) so the sample data
   file can be generated with the exact same code.
   Exposes: TVAParse.parseWorkbook(workbook, fileName) -> { rows, meta }
            TVAParse.finalize(rows) -> rows with derived fields
            TVAParse.prettyName(rawEmployeeName) -> { display, roles, area } */
(function (root) {
  'use strict';

  const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');

  // [field, accepted header spellings (normalized)]. The first matching column wins,
  // so duplicate headers later in the sheet (Outlet, Activity Status, Closing Asset) are ignored.
  const HEADERS = [
    ['date', ['date', 'visitdate', 'reportdate']],
    ['state', ['state']],
    ['franchise', ['franchise', 'franchisename']],
    ['franchiseId', ['franchiseid']],
    ['route', ['route', 'routename']],
    ['routeCode', ['routecode']],
    ['outlet', ['outlet', 'outletname']],
    ['outletId', ['outletid']],
    ['lat', ['latitude', 'lat']],
    ['lng', ['longitude', 'lng', 'long']],
    ['visicooler', ['visicoolerstatus', 'visicooler']],
    ['employee', ['soemployeename', 'employeename', 'soname', 'employee', 'so']],
    ['reportingTo', ['reportingto', 'manager']],
    ['duration', ['visitedduration', 'visitduration', 'duration']],
    ['glass', ['achievedglass']],
    ['glassCrate', ['achievedglasscrate']],
    ['pet', ['achievedpetbottle', 'achievedpet']],
    ['petCrate', ['achievedpetcrate']],
    ['totalBottle', ['achievedtotalbottle']],
    ['totalCrate', ['achievedtotalcrate']],
    ['orderValue', ['salesordervalue', 'saleordervalue', 'ordervalue']],
    ['openingAsset', ['openingasset']],
    ['changeAsset', ['changeasset']],
    ['closingAsset', ['closingasset']],
    ['openingBal', ['openingbalance']],
    ['invoiceValue', ['salesinvoicevalue', 'saleinvoicevalue', 'invoicevalue']],
    ['collection', ['cashcollection']],
    ['closingBal', ['closingbalance']],
    ['activity', ['activitystatus']],
    ['orderTaken', ['ordertaken']],
    ['invoiceTaken', ['invoicetaken']],
    ['paymentTaken', ['paymenttaken']],
    ['beatPulse', ['beatpulse']],
    ['target', ['target']],
    ['achieved', ['achieved']],
  ];
  const NUMERIC = ['glass', 'glassCrate', 'pet', 'petCrate', 'totalBottle', 'totalCrate', 'orderValue',
    'openingAsset', 'changeAsset', 'closingAsset', 'openingBal', 'invoiceValue', 'collection', 'closingBal', 'achieved'];
  const BUYING = ['ACTIVE', 'TO BE DORMANT', 'DORMANT', 'DEAD'];
  const KNOWN_ROLES = ['BDE', 'BDM', 'SH', 'LTE', 'NSM', 'ASM', 'RSM', 'TSM', 'SO', 'SE'];

  function mapColumns(headerRow) {
    const map = {};
    headerRow.forEach((h, i) => {
      const n = norm(h);
      if (!n) return;
      for (const [key, aliases] of HEADERS) {
        if (map[key] === undefined && aliases.includes(n)) { map[key] = i; break; }
      }
    });
    return map;
  }

  function findHeaderRow(aoa) {
    let best = { idx: -1, map: {}, score: 0 };
    for (let r = 0; r < Math.min(aoa.length, 15); r++) {
      const map = mapColumns(aoa[r] || []);
      const score = Object.keys(map).length;
      if (score > best.score) best = { idx: r, map, score };
    }
    return best;
  }

  function toNumber(v, blankAs) {
    if (v === null || v === undefined || v === '') return blankAs;
    if (typeof v === 'number') return isFinite(v) ? v : blankAs;
    const s = String(v).replace(/[₹,\s]/g, '');
    if (s === '' || s === '-') return blankAs;
    const n = Number(s);
    return isFinite(n) ? n : blankAs;
  }

  const pad2 = (n) => String(n).padStart(2, '0');
  function toDateStr(v) {
    if (v === null || v === undefined || v === '') return '';
    if (v instanceof Date && !isNaN(v)) return `${pad2(v.getDate())}-${pad2(v.getMonth() + 1)}-${v.getFullYear()}`;
    if (typeof v === 'number' && v > 20000 && v < 80000 && root.XLSX && root.XLSX.SSF) {
      const d = root.XLSX.SSF.parse_date_code(v);
      if (d) return `${pad2(d.d)}-${pad2(d.m)}-${d.y}`;
    }
    const s = String(v).trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${pad2(m[3])}-${pad2(m[2])}-${m[1]}`;
    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
    if (m) return `${pad2(m[1])}-${pad2(m[2])}-${m[3].length === 2 ? '20' + m[3] : m[3]}`;
    return s;
  }
  function dateKey(str) { // dd-mm-yyyy -> yyyymmdd for sorting
    const m = String(str).match(/^(\d{2})-(\d{2})-(\d{4})/);
    return m ? Number(m[3] + m[2] + m[1]) : 0;
  }

  function toMinutes(v) {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date && !isNaN(v)) return v.getHours() * 60 + v.getMinutes() + v.getSeconds() / 60;
    if (typeof v === 'number') return v < 1 ? v * 1440 : v;
    const parts = String(v).trim().split(':').map(Number);
    if (parts.some(isNaN)) return null;
    if (parts.length === 3) return parts[0] * 60 + parts[1] + parts[2] / 60;
    if (parts.length === 2) return parts[0] + parts[1] / 60;
    if (parts.length === 1) return parts[0] < 1 ? parts[0] * 1440 : parts[0];
    return null;
  }

  const clean = (v) => (v === null || v === undefined) ? '' : String(v).trim();

  // Sheet1-style lookup table: Route Name + Outlet Name -> Beat Pulse, Target (crates)
  function buildLookup(aoa) {
    const hdrIdx = aoa.findIndex((r) => (r || []).some((h) => norm(h) === 'beatpulse'));
    if (hdrIdx < 0) return null;
    const H = (aoa[hdrIdx] || []).map(norm);
    const col = (...names) => { for (const n of names) { const i = H.indexOf(n); if (i >= 0) return i; } return -1; };
    const cOut = col('outletname', 'outlet'), cRoute = col('routename', 'route'), cBeat = col('beatpulse');
    const cGlass = col('golisodaglasstarget'), cPet210 = col('golisodapet210mltarget'), cPet270 = col('golisodapet270mltarget');
    const cConcat = col('concat'), cTotal = col('total');
    if (cOut < 0 || cRoute < 0) return null;
    const map = new Map();
    for (let r = hdrIdx + 1; r < aoa.length; r++) {
      const row = aoa[r]; if (!row) continue;
      const key = cConcat >= 0 && row[cConcat] ? clean(row[cConcat]) : clean(row[cRoute]) + clean(row[cOut]);
      if (!key) continue;
      let target = null;
      if (cGlass >= 0 || cPet210 >= 0 || cPet270 >= 0) {
        target = (toNumber(row[cGlass], 0) / 24) + (toNumber(row[cPet210], 0) / 30) + (toNumber(row[cPet270], 0) / 30);
      } else if (cTotal >= 0) {
        target = toNumber(row[cTotal], null);
      }
      map.set(key, { beatPulse: clean(row[cBeat]), target });
    }
    return map;
  }

  function parseWorkbook(wb, fileName) {
    const XLSX = root.XLSX;
    const warnings = [];
    let main = null, lookup = null;
    for (const name of wb.SheetNames) {
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: null, raw: true });
      const found = findHeaderRow(aoa);
      const isMain = found.score >= 8 && found.map.outlet !== undefined && (found.map.activity !== undefined || found.map.employee !== undefined);
      if (isMain && (!main || found.score > main.found.score)) main = { name, aoa, found };
      else if (!isMain && !lookup) { const lk = buildLookup(aoa); if (lk) lookup = { name, map: lk }; }
    }
    if (!main) throw new Error('Could not find the report sheet. Expected columns like Outlet, Activity Status, SO / Employee Name, Beat Pulse.');
    const { map, idx } = main.found;
    const missing = ['beatPulse', 'target', 'achieved', 'visicooler', 'orderValue', 'invoiceValue'].filter((k) => map[k] === undefined);

    const rows = [];
    for (let r = idx + 1; r < main.aoa.length; r++) {
      const src = main.aoa[r]; if (!src) continue;
      const get = (k) => (map[k] === undefined ? null : src[map[k]]);
      const outlet = clean(get('outlet')), employee = clean(get('employee'));
      if (!outlet && !employee) continue;
      const row = {
        date: toDateStr(get('date')), state: clean(get('state')), franchise: clean(get('franchise')),
        franchiseId: clean(get('franchiseId')), route: clean(get('route')), routeCode: clean(get('routeCode')),
        outlet, outletId: clean(get('outletId')), lat: toNumber(get('lat'), null), lng: toNumber(get('lng'), null),
        visicooler: clean(get('visicooler')), employee, reportingTo: clean(get('reportingTo')),
        durationMin: toMinutes(get('duration')), activity: clean(get('activity')),
        orderTaken: clean(get('orderTaken')), invoiceTaken: clean(get('invoiceTaken')), paymentTaken: clean(get('paymentTaken')),
        beatPulse: clean(get('beatPulse')), target: toNumber(get('target'), null),
      };
      NUMERIC.forEach((k) => { row[k] = toNumber(get(k), 0); });
      if (map.achieved === undefined) row.achieved = row.totalCrate;
      rows.push(row);
    }

    // Fill Beat Pulse / Target from the lookup sheet when the export does not carry them
    let filled = 0;
    if (lookup) {
      rows.forEach((row) => {
        const hit = lookup.map.get(row.route + row.outlet);
        if (!hit) return;
        if (!row.beatPulse && hit.beatPulse) { row.beatPulse = hit.beatPulse; filled++; }
        if (row.target === null && hit.target !== null) { row.target = hit.target; filled++; }
      });
    }
    if (missing.length) warnings.push(`Columns not found in "${main.name}": ${missing.join(', ')}.` + (lookup ? ` Beat Pulse / Target were taken from "${lookup.name}" where possible.` : ''));
    else if (filled) warnings.push(`${filled} blank Beat Pulse / Target cells were filled from "${lookup.name}".`);
    const noBeat = rows.filter((r) => !r.beatPulse).length;
    if (noBeat) warnings.push(`${noBeat} outlet${noBeat === 1 ? '' : 's'} have no Beat Pulse match and are shown as Unmapped.`);
    const noTarget = rows.filter((r) => r.target === null || r.target === 0).length;
    if (noTarget) warnings.push(`${noTarget} outlet${noTarget === 1 ? '' : 's'} have no target.`);

    return {
      rows: finalize(rows),
      meta: { fileName: fileName || '', sheet: main.name, lookupSheet: lookup ? lookup.name : '', warnings, rowCount: rows.length, loadedAt: new Date().toISOString() },
    };
  }

  const titleCase = (s) => s.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, p, c) => p + c.toUpperCase());
  function prettyName(raw) {
    const people = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
    const roles = [], names = [], areas = [];
    people.forEach((p) => {
      const parts = p.split('_').map((s) => s.trim()).filter(Boolean);
      let role = '';
      if (parts.length > 1 && KNOWN_ROLES.includes(parts[parts.length - 1].toUpperCase())) role = parts.pop().toUpperCase();
      const area = parts.length > 1 ? parts.shift() : '';
      const name = parts.join(' ') || p;
      roles.push(role || 'Other'); areas.push(area); names.push(titleCase(name) + (role ? ` (${role})` : ''));
    });
    return { display: names.join(' + ') || String(raw || ''), roles: [...new Set(roles)], area: areas.filter(Boolean).map(titleCase).join(', ') };
  }

  function finalize(rows) {
    const managerVotes = new Map();
    rows.forEach((r) => {
      if (!r.reportingTo) return;
      const m = managerVotes.get(r.employee) || new Map();
      m.set(r.reportingTo, (m.get(r.reportingTo) || 0) + 1);
      managerVotes.set(r.employee, m);
    });
    const managerOf = new Map();
    managerVotes.forEach((votes, emp) => { managerOf.set(emp, [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]); });

    return rows.map((src) => {
      const r = Object.assign({}, src);
      ['date', 'state', 'franchise', 'franchiseId', 'route', 'routeCode', 'outlet', 'outletId', 'visicooler', 'employee', 'reportingTo', 'activity', 'orderTaken', 'beatPulse']
        .forEach((k) => { r[k] = clean(r[k]); });
      ['totalCrate', 'orderValue', 'invoiceValue', 'collection', 'achieved'].forEach((k) => { r[k] = toNumber(r[k], 0); });
      r.target = toNumber(r.target, null);
      r.durationMin = (typeof r.durationMin === 'number' && isFinite(r.durationMin)) ? r.durationMin : null;
      const act = r.activity.toLowerCase();
      const orderYes = r.orderTaken.toLowerCase() === 'yes';
      const visited = act ? act.startsWith('visited') : (r.durationMin > 0 || orderYes);
      const orderReceived = visited && ((act.includes('order received') && !act.includes('not received')) || orderYes);
      const bp = r.beatPulse.toUpperCase().replace(/\s+/g, ' ').trim();
      let buying = 'Unmapped', pulse = 'Unmapped';
      if (BUYING.includes(bp)) { buying = 'Buying'; pulse = { ACTIVE: 'Active', 'TO BE DORMANT': 'To be Dormant', DORMANT: 'Dormant', DEAD: 'Dead' }[bp]; }
      else if (bp.includes('NON') && bp.includes('PRODUCTIVE')) { buying = 'Non-Buying'; pulse = 'Non-Productive'; }
      else if (bp) { pulse = titleCase(bp); }
      const t = r.target, a = r.achieved || 0;
      const hasTarget = typeof t === 'number' && t > 0;
      const keyOutlet = !hasTarget ? '' : (t >= 3 ? 'Top Outlet' : 'Normal Outlet');
      let targetTag;
      if (!hasTarget) targetTag = a === 0 ? 'No target' : 'New volume';
      else if (a < t) targetTag = 'Target Not Achieved';
      else if (a > t) targetTag = 'Excess Achieved';
      else targetTag = 'Target Achieved';
      const who = prettyName(r.employee);
      const manager = managerOf.get(r.employee) || r.reportingTo || '';
      const missedBuying = buying === 'Buying' && !visited;
      const price = priceFor(r.state);
      // Burn basis: last month's crates ÷ 4 (one week of sales) when the outlet has history, else the target
      const ref = referenceFor(r.date);
      const lm = ref ? lastMonthCrates(r, ref) : 0;
      const weekly = lm > 0 ? lm / 4 : (hasTarget ? t : 0);
      const burnBasis = !missedBuying ? '' : lm > 0 ? 'lastMonth' : hasTarget ? 'target' : 'none';
      return Object.assign(r, {
        visited, orderReceived, buying, pulse, keyOutlet, targetTag, hasTarget,
        isVisicooler: /^visicooler$/i.test(r.visicooler.trim()),
        roles: who.roles, roleLabel: who.roles.join(' + '), displayName: who.display, area: who.area,
        manager, managerDisplay: manager ? prettyName(manager).display : '',
        dateKey: dateKey(r.date),
        converted: buying === 'Non-Buying' && orderReceived,          // non-productive outlet that placed an order = became a buying outlet
        missedBuying, bottlePrice: price,
        lastMonthCrates: lm, refMonth: ref ? ref.month : '', burnBasis, burnCrates: missedBuying ? weekly : 0,
        burn: missedBuying ? weekly * PRICING.bottlesPerCrate * price : 0, // sales lost by not visiting a buying outlet
        recovered: visited ? (r.invoiceValue || 0) : 0,               // sales invoiced through a visit
      });
    });
  }

  // ---- last-month sales reference (built from an outlet report, stored in Supabase) ----
  // { months: { 'yyyy-mm': { outletId: crates } }, outlets: { outletId: { n: name, r: routeCode, s: state } } }
  let reference = null, referenceByName = new Map();
  function setReference(ref) {
    reference = ref && ref.months ? ref : null;
    referenceByName = new Map();
    if (reference && reference.outlets) {
      for (const id in reference.outlets) { const o = reference.outlets[id]; referenceByName.set(nameKey(o.n, o.r), id); }
    }
  }
  const nameKey = (name, route) => `${String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')}|${String(route || '').trim().toUpperCase()}`;
  // The reference month for a report date: the month before it, else the latest reference month before the report's month.
  function referenceFor(dateStr) {
    if (!reference) return null;
    const m = String(dateStr || '').match(/^(\d{2})-(\d{2})-(\d{4})/);
    if (!m) return null;
    const cur = `${m[3]}-${m[2]}`;
    let y = +m[3], mo = +m[2] - 1;
    if (mo === 0) { mo = 12; y -= 1; }
    const prev = `${y}-${String(mo).padStart(2, '0')}`;
    if (reference.months[prev]) return { month: prev, crates: reference.months[prev] };
    const keys = Object.keys(reference.months).filter((k) => k < cur).sort();
    return keys.length ? { month: keys[keys.length - 1], crates: reference.months[keys[keys.length - 1]] } : null;
  }
  function lastMonthCrates(r, ref) {
    const id = String(r.outletId || '').trim();
    if (id && ref.crates[id] !== undefined) return ref.crates[id] || 0;
    const alt = referenceByName.get(nameKey(r.outlet, r.routeCode));
    return alt && ref.crates[alt] !== undefined ? ref.crates[alt] || 0 : 0;
  }
  function referenceInfo() {
    if (!reference) return null;
    const months = Object.keys(reference.months).sort();
    const stats = (reference.stats && reference.stats.perMonth) || {};
    return { months, outlets: Object.keys(reference.outlets || {}).length, perMonth: months.map((mth) => Object.assign({ month: mth, outlets: Object.keys(reference.months[mth]).length, crates: Math.round(Object.values(reference.months[mth]).reduce((a, b) => a + b, 0)) }, stats[mth] || {})) };
  }
  // Builds the reference from an outlet report workbook (same daily format, any date span): crates per outlet per month.
  function parseReference(wb) {
    let best = null;
    wb.SheetNames.forEach((name) => {
      const aoa = root.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null });
      const h = findHeaderRow(aoa);
      if (h.map.date !== undefined && h.map.totalCrate !== undefined && (h.map.outletId !== undefined || h.map.outlet !== undefined) && (!best || h.score > best.h.score)) best = { name, aoa, h };
    });
    if (!best) throw new Error('No sheet with Date, Outlet Id and Achieved Total Crate columns was found.');
    const { aoa, h } = best, c = h.map;
    const months = {}, outlets = {}, seen = {}, days = {}, range = {};
    let rows = 0;
    for (let i = h.idx + 1; i < aoa.length; i++) {
      const row = aoa[i]; if (!row) continue;
      const date = toDateStr(row[c.date]);
      const dm = date.match(/^(\d{2})-(\d{2})-(\d{4})/); if (!dm) continue;
      const id = c.outletId !== undefined && row[c.outletId] !== null && row[c.outletId] !== '' ? String(row[c.outletId]).trim() : nameKey(row[c.outlet], c.routeCode !== undefined ? row[c.routeCode] : '');
      if (!id) continue;
      rows++;
      const mth = `${dm[3]}-${dm[2]}`;
      const crates = toNumber(row[c.totalCrate], 0) || 0;
      seen[mth] = (seen[mth] || 0) + 1;
      (days[mth] = days[mth] || new Set()).add(date);
      const dk = dateKey(date), rg = range[mth] = range[mth] || { first: date, last: date };
      if (dk < dateKey(rg.first)) rg.first = date;
      if (dk > dateKey(rg.last)) rg.last = date;
      if (crates > 0) {
        months[mth] = months[mth] || {};
        months[mth][id] = Math.round(((months[mth][id] || 0) + crates) * 100) / 100;
        if (!outlets[id]) outlets[id] = { n: String(row[c.outlet] || '').trim(), r: c.routeCode !== undefined ? String(row[c.routeCode] || '').trim() : '', s: c.state !== undefined ? String(row[c.state] || '').trim() : '' };
      }
    }
    if (!rows) throw new Error('The sheet has no dated rows.');
    const monthList = Object.keys(seen).sort();
    monthList.forEach((m) => { range[m].days = days[m].size; range[m].rows = seen[m]; range[m].outlets = months[m] ? Object.keys(months[m]).length : 0; range[m].crates = months[m] ? Math.round(Object.values(months[m]).reduce((a, b) => a + b, 0)) : 0; });
    return { months, outlets, stats: { rows, months: monthList, perMonth: range } };
  }
  // Month label and a "partial" flag (the report does not reach the last few days of that month).
  function monthLabel(m) { const [y, mo] = m.split('-'); return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+mo - 1] + ' ' + y; }
  function monthIsPartial(m, info) {
    if (!info || !info.last) return false;
    const [y, mo] = m.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    const firstD = +String(info.first).slice(0, 2), lastD = +String(info.last).slice(0, 2);
    return firstD > 3 || lastD < lastDay - 2;
  }

  // Burn = target crates × bottles per crate × shop price per bottle, for buying outlets that were not visited.
  // Keep in step with CONFIG in the email sender (apps-script/Code.gs).
  const PRICING = { bottlesPerCrate: 24, perBottle: { default: 22, 'Tamil Nadu': 19 } };
  function priceFor(state) {
    const want = String(state || '').trim().toLowerCase();
    for (const k in PRICING.perBottle) { if (k !== 'default' && k.toLowerCase() === want) return PRICING.perBottle[k]; }
    return PRICING.perBottle.default;
  }

  // Fields kept when a dataset is stored (bundled sample, remembered upload). Derived fields are rebuilt by finalize().
  const RAW_KEYS = ['date', 'state', 'franchise', 'franchiseId', 'route', 'routeCode', 'outlet', 'outletId', 'visicooler', 'employee', 'reportingTo',
    'durationMin', 'activity', 'orderTaken', 'beatPulse', 'target', 'totalCrate', 'orderValue', 'invoiceValue', 'collection', 'achieved'];
  const stripDerived = (r) => { const o = {}; RAW_KEYS.forEach((k) => { o[k] = r[k]; }); return o; };

  root.TVAParse = { parseWorkbook, finalize, prettyName, toMinutes, toDateStr, dateKey, HEADERS, RAW_KEYS, stripDerived, PRICING, priceFor, setReference, referenceFor, referenceInfo, parseReference, monthLabel, monthIsPartial };
})(typeof window !== 'undefined' ? window : globalThis);
