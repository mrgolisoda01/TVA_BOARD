/* Target vs Achieved Board — table.js
   Renders the "Who visited what" summary table and the outlet detail table,
   with column sorting, totals, and CSV text export. Exposes window.TVATable. */
(function (root) {
  'use strict';

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const F = () => root.TVAMetrics.fmt;

  function barClass(p) { return p >= 0.75 ? 'is-good' : p >= 0.4 ? 'is-warn' : 'is-bad'; }
  function ratioCell(part, total) {
    if (!total) return '<span class="ratio"><span class="pct">—</span></span>';
    const p = part / total;
    return `<span class="ratio"><span>${F().ratio(part, total)}</span><span class="bar ${barClass(p)}"><i style="width:${Math.round(p * 100)}%"></i></span><span class="pct">${F().pct(p)}</span></span>`;
  }
  function statusTag(status, pct) {
    const cls = { 'Target Achieved': 'tag-good', 'Excess Achieved': 'tag-good', 'Target Not Achieved': 'tag-bad', 'New volume': 'tag-info', 'No target': 'tag-muted' }[status] || '';
    const txt = status === 'Target Not Achieved' && pct !== null ? `${F().pct(pct, 1)} of target` : status;
    return `<span class="tag ${cls}">${esc(txt)}</span>`;
  }
  function pulseTag(p) {
    const cls = { Active: 'tag-good', 'To be Dormant': 'tag-warn', Dormant: 'tag-accent2', Dead: 'tag-bad', 'Non-Productive': 'tag-muted', Unmapped: 'tag-muted' }[p] || '';
    return `<span class="tag ${cls}">${esc(p)}</span>`;
  }
  function visitTag(r) {
    if (r.orderReceived) return '<span class="tag tag-good">Order received</span>';
    if (r.visited) return '<span class="tag tag-accent">Visited</span>';
    return '<span class="tag tag-muted">Not visited</span>';
  }

  // ---- Column definitions. get() returns the raw sortable value, cell() the HTML. ----
  const SUMMARY_COLS = [
    { key: 'label', label: 'Name', cls: 'name', get: (g) => g.label, cell: (g) => `<td class="name" title="${esc(g.key)}">${esc(g.label)}${g.sub ? `<small>${esc(g.sub)}</small>` : ''}</td>` },
    { key: 'role', label: 'Role', get: (g) => g.roleLabel, cell: (g) => `<td>${esc(g.roleLabel || '—')}</td>`, modes: ['employee'] },
    { key: 'manager', label: 'Reporting to', get: (g) => g.managerLabel, cell: (g) => `<td>${esc(g.managerLabel || '—')}</td>`, modes: ['employee'] },
    { key: 'employees', label: 'Employees', cls: 'num', get: (g) => g.employeeCount, cell: (g) => `<td class="num">${F().int(g.employeeCount)}</td>`, modes: ['manager', 'franchise', 'state'] },
    { key: 'state', label: 'State', get: (g) => g.stateLabel, cell: (g) => `<td>${esc(g.stateLabel)}</td>`, modes: ['employee', 'manager'] },
    { key: 'outlets', label: 'Outlets', cls: 'num', get: (g) => g.agg.outlets, cell: (g) => `<td class="num">${F().int(g.agg.outlets)}</td>` },
    { key: 'visited', label: 'Visited', get: (g) => g.agg.visited + g.agg.coverage / 10, cell: (g) => `<td>${ratioCell(g.agg.visited, g.agg.outlets)}</td>` },
    { key: 'coverage', label: 'Coverage', cls: 'num', get: (g) => g.agg.coverage, cell: (g) => `<td class="num">${F().pct(g.agg.coverage)}</td>` },
    { key: 'buying', label: 'Buying visited', get: (g) => g.agg.buying.total ? g.agg.buying.visited / g.agg.buying.total : -1, cell: (g) => `<td>${ratioCell(g.agg.buying.visited, g.agg.buying.total)}</td>` },
    { key: 'nonBuying', label: 'Non-buying visited', get: (g) => g.agg.nonBuying.total ? g.agg.nonBuying.visited / g.agg.nonBuying.total : -1, cell: (g) => `<td>${ratioCell(g.agg.nonBuying.visited, g.agg.nonBuying.total)}</td>` },
    { key: 'visi', label: 'Visicooler visited', get: (g) => g.agg.visi.total ? g.agg.visi.visited / g.agg.visi.total : -1, cell: (g) => `<td>${ratioCell(g.agg.visi.visited, g.agg.visi.total)}</td>` },
    { key: 'orders', label: 'Orders', cls: 'num', get: (g) => g.agg.ordersReceived, cell: (g) => `<td class="num">${F().int(g.agg.ordersReceived)}</td>` },
    { key: 'target', label: 'Target', cls: 'num', get: (g) => g.agg.target, cell: (g) => `<td class="num">${F().num(g.agg.target)}</td>` },
    { key: 'achieved', label: 'Achieved', cls: 'num', get: (g) => g.agg.achieved, cell: (g) => `<td class="num">${F().num(g.agg.achieved)}</td>` },
    { key: 'status', label: 'Target status', get: (g) => g.agg.achPct === null ? -1 : g.agg.achPct, cell: (g) => `<td>${statusTag(g.agg.status, g.agg.achPct)}</td>` },
    { key: 'orderValue', label: 'Order value', cls: 'num', get: (g) => g.agg.orderValue, cell: (g) => `<td class="num">${F().inr(g.agg.orderValue)}</td>` },
    { key: 'invoiceValue', label: 'Invoice value', cls: 'num', get: (g) => g.agg.invoiceValue, cell: (g) => `<td class="num">${F().inr(g.agg.invoiceValue)}</td>` },
    { key: 'collection', label: 'Collection', cls: 'num', get: (g) => g.agg.collection, cell: (g) => `<td class="num">${F().inr(g.agg.collection)}</td>` },
    { key: 'duration', label: 'Avg visit', cls: 'num', get: (g) => g.agg.durationAvg || 0, cell: (g) => `<td class="num">${F().mins(g.agg.durationAvg)}</td>` },
  ];

  const OUTLET_COLS = [
    { key: 'outlet', label: 'Outlet', cls: 'name', get: (r) => r.outlet, cell: (r) => `<td class="name">${esc(r.outlet)}<small>${esc(r.route)}${r.routeCode ? ' · ' + esc(r.routeCode) : ''}</small></td>` },
    { key: 'employee', label: 'Employee', get: (r) => r.displayName, cell: (r) => `<td title="${esc(r.employee)}">${esc(r.displayName)}</td>` },
    { key: 'franchise', label: 'Franchise', get: (r) => r.franchise, cell: (r) => `<td>${esc(r.franchise)}<br><small style="color:var(--muted)">${esc(r.state)}</small></td>` },
    { key: 'pulse', label: 'Beat Pulse', get: (r) => root.TVAMetrics.PULSE_ORDER.indexOf(r.pulse), cell: (r) => `<td>${pulseTag(r.pulse)}</td>` },
    { key: 'buying', label: 'Type', get: (r) => r.buying, cell: (r) => `<td>${esc(r.buying)}</td>` },
    { key: 'visicooler', label: 'Visicooler', get: (r) => (r.isVisicooler ? 1 : 0), cell: (r) => `<td>${r.isVisicooler ? '<span class="tag tag-info">Visicooler</span>' : '<span class="tag tag-muted">No</span>'}</td>` },
    { key: 'keyOutlet', label: 'Key outlet', get: (r) => r.keyOutlet, cell: (r) => `<td>${r.keyOutlet === 'Top Outlet' ? '<span class="tag tag-accent2">Top</span>' : r.keyOutlet ? 'Normal' : '—'}</td>` },
    { key: 'visit', label: 'Visit', get: (r) => (r.orderReceived ? 2 : r.visited ? 1 : 0), cell: (r) => `<td>${visitTag(r)}</td>` },
    { key: 'duration', label: 'Duration', cls: 'num', get: (r) => r.durationMin || 0, cell: (r) => `<td class="num">${F().mins(r.durationMin)}</td>` },
    { key: 'target', label: 'Target', cls: 'num', get: (r) => r.target || 0, cell: (r) => `<td class="num">${r.hasTarget ? F().num(r.target) : '—'}</td>` },
    { key: 'achieved', label: 'Achieved', cls: 'num', get: (r) => r.achieved || 0, cell: (r) => `<td class="num">${F().num(r.achieved || 0)}</td>` },
    { key: 'targetTag', label: 'Target tag', get: (r) => r.targetTag, cell: (r) => `<td>${statusTag(r.targetTag, null)}</td>` },
    { key: 'orderValue', label: 'Order value', cls: 'num', get: (r) => r.orderValue, cell: (r) => `<td class="num">${F().inr(r.orderValue)}</td>` },
    { key: 'invoiceValue', label: 'Invoice value', cls: 'num', get: (r) => r.invoiceValue, cell: (r) => `<td class="num">${F().inr(r.invoiceValue)}</td>` },
    { key: 'collection', label: 'Collection', cls: 'num', get: (r) => r.collection, cell: (r) => `<td class="num">${F().inr(r.collection)}</td>` },
  ];

  function sortItems(items, cols, sort) {
    const col = cols.find((c) => c.key === sort.key);
    if (!col) return items;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...items].sort((a, b) => {
      const va = col.get(a), vb = col.get(b);
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
      return String(va).localeCompare(String(vb)) * dir;
    });
  }

  function headHtml(cols, sort) {
    return '<thead><tr>' + cols.map((c) => {
      const sorted = sort.key === c.key;
      return `<th class="${c.cls === 'num' ? 'num' : ''} ${sorted ? 'is-sorted' : ''}" data-sort="${c.key}" scope="col">${esc(c.label)}${sorted ? `<span class="arrow">${sort.dir === 'asc' ? '▲' : '▼'}</span>` : ''}</th>`;
    }).join('') + '</tr></thead>';
  }

  function renderSummary(table, groups, mode, sort, selectedKey) {
    const cols = SUMMARY_COLS.filter((c) => !c.modes || c.modes.includes(mode));
    const sorted = sortItems(groups, cols, sort);
    let html = headHtml(cols, sort) + '<tbody>';
    if (!sorted.length) html += `<tr><td class="empty" colspan="${cols.length}">No rows match the current filters.</td></tr>`;
    sorted.forEach((g) => {
      const cls = (mode === 'employee' ? 'is-clickable' : '') + (selectedKey && g.key === selectedKey ? ' is-selected' : '');
      html += `<tr class="${cls}" data-key="${esc(g.key)}">` + cols.map((c) => c.cell(g)).join('') + '</tr>';
    });
    html += '</tbody>';
    if (sorted.length > 1) {
      const all = root.TVAMetrics.aggregate(groups.flatMap((g) => g.rows));
      const total = { key: '__total', label: 'All rows', sub: `${sorted.length} ${mode === 'employee' ? 'employees' : 'groups'}`, roleLabel: '', managerLabel: '', stateLabel: '', employeeCount: new Set(groups.flatMap((g) => [...g.employees])).size, agg: all };
      html += '<tfoot><tr>' + cols.map((c) => (c.key === 'role' || c.key === 'manager' || c.key === 'state') ? '<td></td>' : c.cell(total)).join('') + '</tr></tfoot>';
    }
    table.innerHTML = html;
    return cols;
  }

  function renderOutlets(table, rows, sort, limit) {
    const sorted = sortItems(rows, OUTLET_COLS, sort);
    const shown = sorted.slice(0, limit);
    let html = headHtml(OUTLET_COLS, sort) + '<tbody>';
    if (!shown.length) html += `<tr><td class="empty" colspan="${OUTLET_COLS.length}">No outlets match. Clear a filter or the search box.</td></tr>`;
    shown.forEach((r) => { html += '<tr>' + OUTLET_COLS.map((c) => c.cell(r)).join('') + '</tr>'; });
    html += '</tbody>';
    table.innerHTML = html;
    return { total: sorted.length, shown: shown.length };
  }

  const csvCell = (v) => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  function summaryCsv(groups, mode) {
    const head = ['Name', 'Role', 'Reporting to', 'State', 'Franchise', 'Employees', 'Outlets', 'Visited', 'Coverage %', 'Buying total', 'Buying visited', 'Non-buying total', 'Non-buying visited', 'Visicooler total', 'Visicooler visited', 'Orders received', 'Target (crates)', 'Achieved (crates)', 'Achieved %', 'Target status', 'Sales order value', 'Sales invoice value', 'Cash collection', 'Avg visit (min)'];
    const lines = groups.map((g) => [g.label, g.roleLabel, g.managerLabel, g.stateLabel, g.franchiseLabel, g.employeeCount, g.agg.outlets, g.agg.visited, (g.agg.coverage * 100).toFixed(1),
      g.agg.buying.total, g.agg.buying.visited, g.agg.nonBuying.total, g.agg.nonBuying.visited, g.agg.visi.total, g.agg.visi.visited, g.agg.ordersReceived,
      g.agg.target.toFixed(2), g.agg.achieved.toFixed(2), g.agg.achPct === null ? '' : (g.agg.achPct * 100).toFixed(1), g.agg.status, g.agg.orderValue, g.agg.invoiceValue, g.agg.collection, g.agg.durationAvg === null ? '' : g.agg.durationAvg.toFixed(1)]);
    return [head, ...lines].map((l) => l.map(csvCell).join(',')).join('\n');
  }
  function outletsCsv(rows) {
    const head = ['Date', 'State', 'Franchise', 'Route', 'Route code', 'Outlet', 'Outlet ID', 'Employee', 'Reporting to', 'Beat Pulse', 'Type', 'Visicooler', 'Key outlet', 'Activity status', 'Visited', 'Order received', 'Duration (min)', 'Target (crates)', 'Achieved (crates)', 'Target tag', 'Sales order value', 'Sales invoice value', 'Cash collection'];
    const lines = rows.map((r) => [r.date, r.state, r.franchise, r.route, r.routeCode, r.outlet, r.outletId, r.employee, r.manager, r.pulse, r.buying, r.isVisicooler ? 'Yes' : 'No', r.keyOutlet, r.activity,
      r.visited ? 'Yes' : 'No', r.orderReceived ? 'Yes' : 'No', r.durationMin === null ? '' : r.durationMin.toFixed(1), r.hasTarget ? r.target : '', r.achieved || 0, r.targetTag, r.orderValue, r.invoiceValue, r.collection]);
    return [head, ...lines].map((l) => l.map(csvCell).join(',')).join('\n');
  }

  // Same columns as the CSV, but with real numbers (for the Excel export) and an "All rows" total at the end.
  function summaryAoa(groups, mode) {
    const head = ['Name', 'Role', 'Reporting to', 'State', 'Franchise', 'Employees', 'Outlets', 'Visited', 'Coverage %', 'Buying total', 'Buying visited', 'Non-buying total', 'Non-buying visited', 'Visicooler total', 'Visicooler visited', 'Orders received', 'Target (crates)', 'Achieved (crates)', 'Achieved %', 'Target status', 'Sales order value', 'Sales invoice value', 'Cash collection', 'Avg visit (min)'];
    const r1 = (n) => Math.round(n * 10) / 10, r2 = (n) => Math.round(n * 100) / 100;
    const line = (g) => [g.label, g.roleLabel, g.managerLabel, g.stateLabel, g.franchiseLabel, g.employeeCount, g.agg.outlets, g.agg.visited, r1(g.agg.coverage * 100),
      g.agg.buying.total, g.agg.buying.visited, g.agg.nonBuying.total, g.agg.nonBuying.visited, g.agg.visi.total, g.agg.visi.visited, g.agg.ordersReceived,
      r2(g.agg.target), r2(g.agg.achieved), g.agg.achPct === null ? '' : r1(g.agg.achPct * 100), g.agg.status, g.agg.orderValue, g.agg.invoiceValue, g.agg.collection, g.agg.durationAvg === null ? '' : r1(g.agg.durationAvg)];
    const lines = groups.map(line);
    if (groups.length > 1) {
      const all = root.TVAMetrics.aggregate(groups.flatMap((g) => g.rows));
      lines.push(line({ label: 'All rows', roleLabel: '', managerLabel: '', stateLabel: '', franchiseLabel: '', employeeCount: new Set(groups.flatMap((g) => [...g.employees])).size, agg: all }));
    }
    return [head, ...lines];
  }

  root.TVATable = { renderSummary, renderOutlets, summaryCsv, outletsCsv, summaryAoa, SUMMARY_COLS, OUTLET_COLS };
})(typeof window !== 'undefined' ? window : globalThis);
