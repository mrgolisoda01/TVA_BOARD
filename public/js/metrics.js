/* Target vs Achieved Board — metrics.js
   Filtering, cascading dropdown options, aggregation and number formatting.
   Pure functions only; no DOM. Exposes window.TVAMetrics. */
(function (root) {
  'use strict';

  const FILTER_KEYS = ['date', 'state', 'franchise', 'employee', 'manager'];

  function matches(row, f, skipKey) {
    for (const k of FILTER_KEYS) {
      if (k === skipKey || !f[k]) continue;
      if (row[k] !== f[k]) return false;
    }
    if (f.role && skipKey !== 'role' && !row.roles.includes(f.role)) return false;
    return true;
  }

  const filterRows = (rows, f) => rows.filter((r) => matches(r, f, null));

  // Distinct values for one dropdown, respecting every other active filter (cascading)
  function options(rows, f, key) {
    const set = new Map();
    rows.forEach((r) => {
      if (!matches(r, f, key)) return;
      const v = r[key];
      if (v && !set.has(v)) set.set(v, r);
    });
    const list = [...set.keys()];
    if (key === 'date') list.sort((a, b) => root.TVAParse.dateKey(b) - root.TVAParse.dateKey(a));
    else if (key === 'employee') list.sort((a, b) => set.get(a).displayName.localeCompare(set.get(b).displayName));
    else if (key === 'manager') list.sort((a, b) => set.get(a).managerDisplay.localeCompare(set.get(b).managerDisplay));
    else list.sort((a, b) => a.localeCompare(b));
    return list;
  }

  function roleList(rows) {
    const c = new Map();
    rows.forEach((r) => r.roles.forEach((x) => c.set(x, (c.get(x) || 0) + 1)));
    const order = ['BDE', 'BDM', 'SH', 'LTE', 'NSM', 'ASM', 'RSM', 'TSM', 'SO', 'SE', 'Other'];
    return [...c.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }

  function aggregate(rows) {
    const a = {
      outlets: rows.length, visited: 0, ordersReceived: 0,
      buying: { total: 0, visited: 0 }, nonBuying: { total: 0, visited: 0 }, unmapped: { total: 0, visited: 0 },
      visi: { total: 0, visited: 0 }, nonVisi: { total: 0, visited: 0 }, top: { total: 0, visited: 0 },
      target: 0, achieved: 0, targetOutlets: 0, orderValue: 0, invoiceValue: 0, collection: 0,
      durationSum: 0, durationCount: 0, tags: {}, pulse: {},
      converted: 0, missedBuying: 0, burnCrates: 0, burn: 0, recovered: 0, burnRef: 0, burnTarget: 0,
    };
    rows.forEach((r) => {
      const v = r.visited ? 1 : 0;
      a.visited += v;
      if (r.orderReceived) a.ordersReceived++;
      if (r.converted) a.converted++;
      if (r.missedBuying) { a.missedBuying++; a.burnCrates += r.burnCrates || 0; a.burn += r.burn || 0; if (r.burnBasis === 'lastMonth') a.burnRef++; else if (r.burnBasis === 'target') a.burnTarget++; }
      a.recovered += r.recovered || 0;
      const b = r.buying === 'Buying' ? a.buying : r.buying === 'Non-Buying' ? a.nonBuying : a.unmapped;
      b.total++; b.visited += v;
      const vc = r.isVisicooler ? a.visi : a.nonVisi;
      vc.total++; vc.visited += v;
      if (r.keyOutlet === 'Top Outlet') { a.top.total++; a.top.visited += v; }
      if (r.hasTarget) { a.target += r.target; a.targetOutlets++; }
      a.achieved += r.achieved || 0;
      a.orderValue += r.orderValue || 0; a.invoiceValue += r.invoiceValue || 0; a.collection += r.collection || 0;
      if (r.visited && r.durationMin) { a.durationSum += r.durationMin; a.durationCount++; }
      a.tags[r.targetTag] = (a.tags[r.targetTag] || 0) + 1;
      a.pulse[r.pulse] = (a.pulse[r.pulse] || 0) + 1;
    });
    a.notVisited = a.outlets - a.visited;
    a.coverage = a.outlets ? a.visited / a.outlets : 0;
    a.achPct = a.target > 0 ? a.achieved / a.target : null;
    a.durationAvg = a.durationCount ? a.durationSum / a.durationCount : null;
    a.status = a.target <= 0 ? (a.achieved > 0 ? 'New volume' : 'No target')
      : a.achieved < a.target ? 'Target Not Achieved' : a.achieved > a.target ? 'Excess Achieved' : 'Target Achieved';
    return a;
  }

  const GROUPERS = {
    employee: { key: (r) => r.employee, label: (r) => r.displayName, sub: (r) => [r.area, r.franchise].filter(Boolean).join(' · ') },
    manager: { key: (r) => r.manager || '(no reporting line)', label: (r) => r.managerDisplay || 'No reporting line', sub: (r) => r.manager ? root.TVAParse.prettyName(r.manager).area : '' },
    franchise: { key: (r) => r.franchise, label: (r) => r.franchise, sub: (r) => r.state },
    state: { key: (r) => r.state, label: (r) => r.state, sub: () => '' },
  };

  function groupRows(rows, mode) {
    const g = GROUPERS[mode] || GROUPERS.employee;
    const buckets = new Map();
    rows.forEach((r) => {
      const k = g.key(r);
      if (!buckets.has(k)) buckets.set(k, { key: k, label: g.label(r), sub: g.sub(r), rows: [], roles: new Set(), states: new Set(), franchises: new Set(), managers: new Set(), employees: new Set() });
      const b = buckets.get(k);
      b.rows.push(r);
      r.roles.forEach((x) => b.roles.add(x));
      if (r.state) b.states.add(r.state);
      if (r.franchise) b.franchises.add(r.franchise);
      if (r.managerDisplay) b.managers.add(r.managerDisplay);
      b.employees.add(r.employee);
    });
    return [...buckets.values()].map((b) => Object.assign(b, {
      agg: aggregate(b.rows),
      roleLabel: [...b.roles].join(' + '),
      stateLabel: [...b.states].join(', '),
      franchiseLabel: [...b.franchises].join(', '),
      managerLabel: [...b.managers].join(', '),
      employeeCount: b.employees.size,
    }));
  }

  const PULSE_ORDER = ['Active', 'To be Dormant', 'Dormant', 'Dead', 'Non-Productive', 'Unmapped'];
  function pulseMix(rows) {
    const counts = new Map(PULSE_ORDER.map((p) => [p, { total: 0, visited: 0 }]));
    rows.forEach((r) => {
      const key = counts.has(r.pulse) ? r.pulse : 'Unmapped';
      const c = counts.get(key); c.total++; if (r.visited) c.visited++;
    });
    return PULSE_ORDER.map((p) => ({ label: p, ...counts.get(p) })).filter((x) => x.total > 0);
  }

  // Formatting (Indian grouping)
  const nfInt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
  const nfNum = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 });
  const fmt = {
    int: (n) => nfInt.format(Math.round(n || 0)),
    num: (n) => (n === null || n === undefined) ? '—' : nfNum.format(n),
    inr: (n) => '₹' + nfInt.format(Math.round(n || 0)),
    inrShort: (n) => {
      n = n || 0;
      if (Math.abs(n) >= 1e7) return '₹' + (n / 1e7).toFixed(2) + ' Cr';
      if (Math.abs(n) >= 1e5) return '₹' + (n / 1e5).toFixed(2) + ' L';
      return '₹' + nfInt.format(Math.round(n));
    },
    pct: (p, digits) => (p === null || p === undefined || isNaN(p)) ? '—' : (p * 100).toFixed(digits === undefined ? 0 : digits) + '%',
    ratio: (part, total) => `${nfInt.format(part)} / ${nfInt.format(total)}`,
    mins: (m) => (m === null || m === undefined) ? '—' : (m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`),
    date: (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); },
  };

  root.TVAMetrics = { FILTER_KEYS, filterRows, options, roleList, aggregate, groupRows, pulseMix, PULSE_ORDER, fmt };
})(typeof window !== 'undefined' ? window : globalThis);
