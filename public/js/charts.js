/* Target vs Achieved Board — charts.js
   Chart.js rendering. Colors are read from the CSS tokens at render time so the
   charts follow the light/dark theme. Exposes window.TVACharts.render(filteredRows, employeeGroups). */
(function (root) {
  'use strict';

  const instances = {};
  let firstRender = true;

  function tokens() {
    const cs = getComputedStyle(document.documentElement);
    const t = (n) => cs.getPropertyValue(n).trim();
    return {
      fg: t('--fg'), muted: t('--muted'), line: t('--line'), line2: t('--line-2'), surface: t('--surface'),
      accent: t('--accent'), accent2: t('--accent-2'), good: t('--good'), warn: t('--warn'), bad: t('--bad'), info: t('--info'),
      body: t('--font-body') || 'sans-serif', mono: t('--font-mono') || 'monospace',
    };
  }

  function alpha(hex, a) {
    const h = hex.replace('#', '');
    if (h.length !== 3 && h.length !== 6) return hex;
    const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(f, 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }

  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const F = () => root.TVAMetrics.fmt;

  function baseOptions(T, extra) {
    return Object.assign({
      responsive: true, maintainAspectRatio: false,
      animation: firstRender ? { duration: 500 } : false,
      plugins: {
        legend: { position: 'bottom', labels: { color: T.muted, usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 14, font: { family: T.body, size: 11 } } },
        tooltip: {
          backgroundColor: T.fg, titleColor: T.surface, bodyColor: T.surface, padding: 10, cornerRadius: 8, displayColors: true, boxPadding: 4,
          titleFont: { family: T.body, weight: '600' }, bodyFont: { family: T.mono, size: 11 },
        },
      },
    }, extra || {});
  }

  function axis(T, opts) {
    return Object.assign({ grid: { color: alpha(T.line, 0.55), drawBorder: false }, border: { display: false }, ticks: { color: T.muted, font: { family: T.body, size: 11 } } }, opts || {});
  }

  function mount(id, config, heightPx, emptyMsg) {
    const canvas = document.getElementById(id);
    if (!canvas) return;
    const box = canvas.parentElement;
    if (heightPx) box.style.height = heightPx + 'px';
    let empty = box.querySelector('.chart-empty');
    const noData = !config.data.labels.length || !config.data.datasets.some((d) => d.data.some((v) => v));
    if (noData) {
      if (instances[id]) { instances[id].destroy(); delete instances[id]; }
      canvas.hidden = true;
      if (!empty) { empty = document.createElement('div'); empty.className = 'chart-empty'; box.appendChild(empty); }
      empty.textContent = emptyMsg || 'No outlets match the current filters';
      return;
    }
    if (empty) empty.remove();
    canvas.hidden = false;
    if (instances[id]) instances[id].destroy();
    instances[id] = new Chart(canvas, config);
  }

  function coverageByType(agg, T) {
    const cats = [
      ['Buying', agg.buying], ['Non-buying', agg.nonBuying], ['Visicooler', agg.visi], ['All outlets', { total: agg.outlets, visited: agg.visited }],
    ];
    if (agg.unmapped.total) cats.splice(2, 0, ['Unmapped', agg.unmapped]);
    mount('chCoverageType', {
      type: 'bar',
      data: {
        labels: cats.map((c) => c[0]),
        datasets: [
          { label: 'Visited', data: cats.map((c) => c[1].visited), backgroundColor: T.accent, borderRadius: 6, borderSkipped: false, maxBarThickness: 46 },
          { label: 'Not visited', data: cats.map((c) => c[1].total - c[1].visited), backgroundColor: alpha(T.muted, 0.28), borderRadius: 6, borderSkipped: false, maxBarThickness: 46 },
        ],
      },
      options: baseOptions(T, {
        scales: { x: axis(T, { stacked: true, grid: { display: false } }), y: axis(T, { stacked: true, beginAtZero: true, ticks: { precision: 0, color: T.muted } }) },
        plugins: Object.assign(baseOptions(T).plugins, {
          tooltip: Object.assign(baseOptions(T).plugins.tooltip, {
            callbacks: {
              label: (ctx) => {
                const c = cats[ctx.dataIndex][1];
                const pct = c.total ? Math.round((ctx.raw / c.total) * 100) : 0;
                return ` ${ctx.dataset.label}: ${F().int(ctx.raw)} of ${F().int(c.total)} (${pct}%)`;
              },
            },
          }),
        }),
      }),
    });
  }

  function donut(id, labels, values, colors, T, centerId, centerBig, centerSmall, extraLabel) {
    mount(id, {
      type: 'doughnut',
      data: { labels, datasets: [{ data: values, backgroundColor: colors, borderColor: T.surface, borderWidth: 2, hoverOffset: 6 }] },
      options: baseOptions(T, {
        cutout: '68%',
        plugins: Object.assign(baseOptions(T).plugins, {
          tooltip: Object.assign(baseOptions(T).plugins.tooltip, {
            callbacks: {
              label: (ctx) => {
                const total = values.reduce((s, v) => s + v, 0);
                const pct = total ? Math.round((ctx.raw / total) * 100) : 0;
                return ` ${F().int(ctx.raw)} outlets (${pct}%)` + (extraLabel ? extraLabel(ctx.dataIndex) : '');
              },
            },
          }),
        }),
      }),
    });
    const center = document.getElementById(centerId);
    if (center) {
      const show = values.some((v) => v);
      center.hidden = !show;
      center.innerHTML = show ? `<b>${centerBig}</b><span>${centerSmall}</span>` : '';
    }
  }

  function employeeBars(id, groups, T, datasets, labelFn, tooltipFn, stacked, emptyMsg, rowLabel) {
    const labels = groups.map((g) => trunc(rowLabel ? rowLabel(g) : g.label, 34));
    const height = Math.max(240, 30 * groups.length + 90);
    mount(id, {
      type: 'bar',
      data: { labels, datasets },
      options: baseOptions(T, {
        indexAxis: 'y',
        scales: {
          x: axis(T, { stacked, beginAtZero: true, ticks: { precision: 0, color: T.muted, callback: (v) => labelFn ? labelFn(v) : v } }),
          y: axis(T, { stacked, grid: { display: false }, ticks: { color: T.fg, autoSkip: false, font: { family: T.body, size: 11 } } }),
        },
        plugins: Object.assign(baseOptions(T).plugins, {
          tooltip: Object.assign(baseOptions(T).plugins.tooltip, {
            callbacks: { title: (items) => groups[items[0].dataIndex].label, label: (ctx) => tooltipFn(ctx, groups[ctx.dataIndex]) },
          }),
        }),
      }),
    }, height, emptyMsg);
  }

  function render(filtered, groups) {
    if (typeof Chart === 'undefined') return;
    const T = tokens();
    const M = root.TVAMetrics;
    const agg = M.aggregate(filtered);
    const bar = (color) => ({ backgroundColor: color, borderRadius: 5, borderSkipped: false, maxBarThickness: 22 });

    coverageByType(agg, T);

    const mix = M.pulseMix(filtered);
    const pulseColor = { Active: T.good, 'To be Dormant': T.warn, Dormant: T.accent2, Dead: T.bad, 'Non-Productive': alpha(T.muted, 0.5), Unmapped: alpha(T.muted, 0.22) };
    const buyingShare = agg.outlets ? Math.round((agg.buying.total / agg.outlets) * 100) : 0;
    donut('chBeatMix', mix.map((m) => m.label), mix.map((m) => m.total), mix.map((m) => pulseColor[m.label]), T,
      'beatMixCenter', buyingShare + '%', 'buying outlets', (i) => ` · ${F().int(mix[i].visited)} visited`);

    const visitedNoOrder = agg.visited - agg.ordersReceived;
    donut('chOutcome', ['Order received', 'Visited, no order', 'Not visited'], [agg.ordersReceived, visitedNoOrder, agg.notVisited],
      [T.good, T.accent2, alpha(T.muted, 0.28)], T, 'outcomeCenter', F().pct(agg.coverage), 'visited');

    const byCoverage = [...groups].sort((a, b) => b.agg.coverage - a.agg.coverage || b.agg.visited - a.agg.visited);
    employeeBars('chCoverageEmp', byCoverage, T, [
      Object.assign({ label: 'Buying visited', data: byCoverage.map((g) => g.agg.buying.visited) }, bar(T.accent)),
      Object.assign({ label: 'Non-buying visited', data: byCoverage.map((g) => g.agg.nonBuying.visited + g.agg.unmapped.visited) }, bar(T.accent2)),
      Object.assign({ label: 'Not visited', data: byCoverage.map((g) => g.agg.notVisited) }, bar(alpha(T.muted, 0.28))),
    ], null, (ctx, g) => ` ${ctx.dataset.label}: ${F().int(ctx.raw)} · coverage ${F().pct(g.agg.coverage)} (${F().int(g.agg.visited)}/${F().int(g.agg.outlets)})`, true);

    const byTarget = [...groups].sort((a, b) => b.agg.target - a.agg.target);
    employeeBars('chTargetEmp', byTarget, T, [
      Object.assign({ label: 'Target (crates)', data: byTarget.map((g) => Math.round(g.agg.target * 10) / 10) }, bar(alpha(T.muted, 0.32))),
      Object.assign({ label: 'Achieved (crates)', data: byTarget.map((g) => Math.round(g.agg.achieved * 10) / 10) }, bar(T.accent)),
    ], null, (ctx, g) => ` ${ctx.dataset.label}: ${F().num(ctx.raw)} · achieved ${F().pct(g.agg.achPct, 1)}`, false, 'No targets in the current selection',
    (g) => `${trunc(g.label, 22)} · ${g.agg.achPct === null ? 'no target' : F().pct(g.agg.achPct, 1)}`);

    const bySales = [...groups].sort((a, b) => b.agg.orderValue - a.agg.orderValue);
    employeeBars('chSalesEmp', bySales, T, [
      Object.assign({ label: 'Sales order value', data: bySales.map((g) => g.agg.orderValue) }, bar(T.accent)),
      Object.assign({ label: 'Sales invoice value', data: bySales.map((g) => g.agg.invoiceValue) }, bar(T.info)),
      Object.assign({ label: 'Cash collection', data: bySales.map((g) => g.agg.collection) }, bar(T.accent2)),
    ], (v) => F().inrShort(v), (ctx) => ` ${ctx.dataset.label}: ${F().inr(ctx.raw)}`, false, 'No sales in the current selection');

    firstRender = false;
  }

  // Trends page: one bar pair per day (burn vs recovered) with coverage % as a line on the right axis.
  function renderTrend(days) {
    if (typeof Chart === 'undefined') return;
    const T = tokens();
    const withData = days.filter((d) => d.hasData);
    mount('chTrend', {
      type: 'bar',
      data: {
        labels: days.map((d) => d.label),
        datasets: [
          { type: 'bar', label: 'Burn (not visited)', data: days.map((d) => d.hasData ? Math.round(d.burn) : null), backgroundColor: alpha(T.bad, 0.85), borderRadius: 5, borderSkipped: false, maxBarThickness: 26, yAxisID: 'y', order: 2 },
          { type: 'bar', label: 'Recovered (invoiced)', data: days.map((d) => d.hasData ? Math.round(d.recovered) : null), backgroundColor: alpha(T.good, 0.85), borderRadius: 5, borderSkipped: false, maxBarThickness: 26, yAxisID: 'y', order: 2 },
          { type: 'line', label: 'Coverage %', data: days.map((d) => d.hasData ? Math.round(d.coverage * 1000) / 10 : null), borderColor: T.accent, backgroundColor: T.accent, pointRadius: 3, pointHoverRadius: 5, borderWidth: 2, tension: 0.3, spanGaps: true, yAxisID: 'y2', order: 1 },
        ],
      },
      options: baseOptions(T, {
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: axis(T, { grid: { display: false } }),
          y: axis(T, { beginAtZero: true, ticks: { color: T.muted, callback: (v) => F().inrShort(v) } }),
          y2: axis(T, { position: 'right', beginAtZero: true, max: 100, grid: { display: false }, ticks: { color: T.muted, callback: (v) => v + '%' } }),
        },
        plugins: Object.assign(baseOptions(T).plugins, {
          tooltip: Object.assign(baseOptions(T).plugins.tooltip, {
            callbacks: {
              title: (items) => days[items[0].dataIndex].title,
              label: (ctx) => {
                const d = days[ctx.dataIndex];
                if (ctx.dataset.yAxisID === 'y2') return ` Coverage: ${F().pct(d.coverage)} (${F().int(d.visited)} of ${F().int(d.outlets)})`;
                return ` ${ctx.dataset.label}: ${F().inr(ctx.raw)}` + (ctx.datasetIndex === 0 ? ` · ${F().int(d.missedBuying)} buying outlets missed` : ` · ${F().num(d.achieved)} crates`);
              },
            },
          }),
        }),
      }),
    }, 320, withData.length ? '' : 'No days with data in this range');
  }

  root.TVACharts = { render, renderTrend };
})(typeof window !== 'undefined' ? window : globalThis);
