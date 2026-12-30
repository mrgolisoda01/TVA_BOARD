/* Target vs Achieved Board — app.js
   Wires everything together: data loading from the board's own server (upload, drag-drop, one day at a time),
   filters, KPI tiles, charts, tables, theme changes. */
(function () {
  'use strict';

  const M = window.TVAMetrics, P = window.TVAParse, C = window.TVACharts, T = window.TVATable;
  const $ = (id) => document.getElementById(id);
  const PAGE = 50;

  const state = {
    data: null,      // { rows, meta } — the one day shown on the board
    dates: [],       // every day the server holds, newest first: [{ date, rows, fileName, uploadedAt }]
    boardDate: '',   // dd-mm-yyyy of the day on the board
    boardCache: new Map(), // date -> raw day from the server, so flipping between days is instant
    roster: null,    // latest status of every outlet over the recent weeks — the PJP routes and counts come from it
    filters: { date: '', state: '', franchise: '', employee: '', manager: '', role: '' },
    groupBy: 'employee',
    summarySort: { key: 'visited', dir: 'desc' },
    outlet: { q: '', visit: 'all', chips: new Set(), sort: { key: 'visit', dir: 'desc' }, limit: PAGE },
    view: 'board',
    reference: null, // outlet report: { file_name, months, outlet_count, data, uploaded_at }
  };
  let uploading = false; // one upload at a time

  // ---------- helpers ----------
  let toastTimer;
  function toast(msg, isError, isWarn) {
    const el = $('toast');
    el.textContent = msg; el.classList.toggle('is-error', !!isError); el.classList.toggle('is-warn', !isError && !!isWarn); el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, isError || isWarn ? 8000 : 3500);
  }
  function openModal(title, text, body) {
    $('modalTitle').textContent = title; $('modalText').textContent = text; $('modalArea').value = body; $('modal').hidden = false;
    $('modalArea').focus(); $('modalArea').select();
  }
  async function copyText(text, what) {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied to clipboard.`); }
    catch (e) { openModal('Copy manually', 'Clipboard access was refused here. Select the text below and copy it.', text); }
  }
  // A message that stays up while something long is running (an upload); the next toast() replaces it.
  function progress(msg) {
    const el = $('toast');
    el.textContent = msg; el.classList.remove('is-error', 'is-warn'); el.hidden = false;
    clearTimeout(toastTimer);
  }

  // ---------- server API ----------
  // Everything is stored on the board's own server. The sign-in is an HttpOnly cookie, so no token is kept in the page.
  async function api(path, opts) {
    opts = opts || {};
    const headers = { 'x-requested-with': 'tva' };
    let body = opts.body;
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(body); }
    let res;
    try {
      res = await fetch('/api/' + path, { method: opts.method || 'GET', headers, body, keepalive: !!opts.keepalive, credentials: 'same-origin' });
    } catch (e) {
      const err = new Error('the server could not be reached — check the connection'); err.status = 0; throw err;
    }
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`.trim();
      try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* no JSON body */ }
      const err = new Error(msg); err.status = res.status;
      if (res.status === 401 && !opts.anonymous) signedOut();
      throw err;
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  // Sends a file as-is (no reading in the browser, so the page never freezes) and reports how far the upload is.
  // It travels in pieces small enough for one request each; the server reads and saves it once the last piece is in.
  const PART_BYTES = 3 * 1024 * 1024;
  function sendPart(id, n, blob, name, onSent) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/uploads/parts');
      xhr.setRequestHeader('x-requested-with', 'tva');
      xhr.setRequestHeader('x-upload-id', id);
      xhr.setRequestHeader('x-part', String(n));
      xhr.setRequestHeader('x-file-name', encodeURIComponent(name));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onSent(e.loaded); };
      xhr.onload = () => {
        let j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(j); return; }
        if (xhr.status === 401) signedOut();
        reject(new Error((j && j.error) || `${xhr.status} ${xhr.statusText}`.trim()));
      };
      xhr.onerror = () => reject(new Error('the connection dropped during the upload'));
      xhr.send(blob);
    });
  }
  async function uploadFile(path, file, onProgress) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    const parts = Math.max(1, Math.ceil(file.size / PART_BYTES));
    for (let n = 0; n < parts; n++) {
      const from = n * PART_BYTES;
      await sendPart(id, n, file.slice(from, from + PART_BYTES), file.name, (sent) => { if (onProgress && file.size) onProgress(Math.min(0.99, (from + sent) / file.size)); });
    }
    if (onProgress) onProgress(1);
    return api(path, { method: 'POST', body: { uploadId: id, fileName: file.name, parts } });
  }
  const toObjects = (cols, rows) => rows.map((arr) => { const o = {}; for (let i = 0; i < cols.length; i++) o[cols[i]] = arr[i]; return o; });

  // ---------- sign-in ----------
  const auth = { username: '', role: '' };
  const isAdmin = () => auth.role === 'admin';
  function clearAuth() { auth.username = ''; auth.role = ''; }
  function showLogin(message) {
    document.body.classList.add('is-anon'); delete document.body.dataset.role;
    $('login').hidden = false;
    $('loginError').textContent = message || ''; $('loginError').hidden = !message;
    $('loginBtn').disabled = false; $('loginBtn').textContent = 'Sign in';
    setTimeout(() => $('loginUser').focus(), 50);
  }
  function signedOut() { // the server no longer accepts the sign-in
    if (!auth.username) return;
    clearAuth(); showLogin('Your sign-in has expired — please sign in again.');
  }
  function applyRole() {
    document.body.dataset.role = auth.role;
    $('authWho').innerHTML = `<b>${auth.username.replace(/[&<>]/g, '')}</b> (${auth.role === 'admin' ? 'admin' : 'viewer'})`;
    if (!isAdmin() && state.view === 'settings') showView('board');
  }
  let initialHash = location.hash;
  function enterApp() {
    $('login').hidden = true; document.body.classList.remove('is-anon');
    applyRole();
    if (initialHash === '#settings') showView(isAdmin() ? 'settings' : 'board');
    else if (initialHash === '#trends') showView('trends');
    else if (initialHash === '#pjp') showView('pjp');
    initialHash = '';
    boot();
  }
  async function start() {
    try {
      const me = await api('me', { anonymous: true });
      auth.username = me.username; auth.role = me.role;
      enterApp();
    } catch (e) {
      if (e.status === 401) showLogin('');
      else { console.error(e); showLogin('Could not reach the board right now (' + (e.message || e) + '). Check the connection and try again.'); }
    }
  }
  async function submitLogin(e) {
    e.preventDefault();
    const btn = $('loginBtn'); btn.disabled = true; btn.textContent = 'Signing in…';
    $('loginError').hidden = true;
    try {
      const r = await api('login', { method: 'POST', anonymous: true, body: { username: $('loginUser').value.trim(), password: $('loginPass').value } });
      auth.username = r.username; auth.role = r.role;
      $('loginPass').value = '';
      enterApp();
    } catch (err) {
      showLogin(err.status ? (err.message || 'Could not sign in.') : 'Could not reach the board: ' + (err.message || err));
      $('loginPass').select();
    }
  }
  async function signOut() {
    try { await api('logout', { method: 'POST', anonymous: true }); } catch (e) { /* the cookie is dropped by the reload anyway */ }
    clearAuth();
    location.hash = ''; location.reload();
  }
  // ---------- outlet report (last month's sales) — burn basis only ----------
  // The outlet report saved for everyone, or null. Only the per-outlet monthly crates are stored, never the visits,
  // so it changes nothing on the board or in Trends except how burn is worked out.
  async function fetchReference() {
    const row = await api('reference');
    return row && row.data && row.data.months ? row : null;
  }
  function applyReference(row) {
    state.reference = row || null;
    P.setReference(row ? row.data : null);
    renderBurnLine();
  }
  function renderBurnLine() {
    const el = $('burnLine'), ref = state.reference, info = P.referenceInfo();
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    if (!ref || !info || !info.months.length) {
      el.innerHTML = 'Burn basis: target × 24 bottles × shop price. Upload the <b>Outlet report</b> to use last month\'s sales ÷ 4 instead.';
      el.hidden = false; return;
    }
    const parts = info.perMonth.map((m) => {
      const partial = P.monthIsPartial(m.month, m);
      return `${P.monthLabel(m.month)}: ${M.fmt.int(m.outlets)} outlets` + (partial ? ` <span class="is-warn">(partial, ${esc(String(m.first).slice(0, 5))} to ${esc(String(m.last).slice(0, 5))})</span>` : '');
    });
    el.innerHTML = `Burn basis: last month\'s sales ÷ 4 · ${parts.join(' · ')} · <b>${esc(ref.file_name || 'outlet report')}</b>` + (ref.uploaded_at ? `, ${esc(M.fmt.date(ref.uploaded_at))}` : '');
    el.title = 'Outlet report used only for burn: ' + info.perMonth.map((m) => `${P.monthLabel(m.month)} ${m.first || ''}–${m.last || ''}: ${M.fmt.int(m.outlets)} outlets with sales, ${M.fmt.int(m.crates)} crates`).join('; ') +
      '. Burn per buying outlet not visited = its last-month crates ÷ 4 × 24 bottles × shop price; outlets with no last-month sales use their target instead.';
    el.hidden = false;
  }
  // One-line definition of burn for the data in view: which basis was used, and for how many outlets.
  function burnDefinition(agg) {
    const info = P.referenceInfo();
    if (!info || !info.months.length) return 'Burn = target × 24 bottles × shop price on buying outlets not visited';
    const ref = agg ? agg.burnRef || 0 : 0, tgt = agg ? agg.burnTarget || 0 : 0;
    return 'Burn = last month\'s crates ÷ 4 × 24 bottles × shop price on buying outlets not visited' +
      (ref || tgt ? ` (${M.fmt.int(ref)} outlet${ref === 1 ? '' : 's'} from the outlet report, ${M.fmt.int(tgt)} on target)` : '');
  }
  async function loadReferenceFile(file) {
    if (!file) return;
    if (!isAdmin()) { toast('Only the admin login can upload the outlet report.', false, true); return; }
    if (uploading) { toast('Another upload is still running — wait for it to finish.', false, true); return; }
    uploading = true;
    try {
      progress(`Uploading outlet report ${file.name}…`);
      const r = await uploadFile('reference', file, (p) => progress(p < 1 ? `Uploading outlet report ${file.name} — ${Math.round(p * 100)}%` : `Reading outlet report ${file.name} on the server…`));
      applyReference(await fetchReference());
      if (state.data) { state.data.rows = P.finalize(state.data.rows); render(); }
      trends.cache.clear(); trends.result = null;
      if (state.view === 'trends') loadTrends(true);
      const summary = (r.months || []).map((m) => `${P.monthLabel(m.month)} ${M.fmt.int(m.outlets)} outlets / ${M.fmt.int(m.crates)} crates`).join(', ');
      toast(`Outlet report saved for burn: ${summary}. Saved for everyone and for the emails.`);
    } catch (e) {
      console.error(e);
      toast(`Could not save that outlet report: ${e.message || e}. Nothing was changed.`, true);
    } finally { uploading = false; }
  }



  // ---------- views (left rail) ----------
  function showView(name) {
    state.view = name;
    $('viewBoard').hidden = name !== 'board';
    $('viewTrends').hidden = name !== 'trends';
    $('viewPjp').hidden = name !== 'pjp';
    $('viewSettings').hidden = name !== 'settings';
    document.querySelectorAll('.rail-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.view === name));
    if (name === 'settings' && !isAdmin()) { showView('board'); return; }
    if (name === 'settings') { history.replaceState(null, '', '#settings'); loadSettings(); }
    else if (name === 'trends') { history.replaceState(null, '', '#trends'); loadTrends(false); }
    else if (name === 'pjp') { history.replaceState(null, '', '#pjp'); pjpLoadMonth(false); }
    else { history.replaceState(null, '', location.pathname + location.search); if (state.data) render(); }
    window.scrollTo({ top: 0 });
  }

  // ---------- trends: this week vs last week, same weekday, last 14 days ----------
  // History comes from tva_history() as positional arrays in this column order.
  const HIST_COLS = ['date', 'state', 'franchise', 'employee', 'reportingTo', 'outlet', 'route', 'activity', 'orderTaken', 'beatPulse', 'visicooler', 'target', 'achieved', 'orderValue', 'invoiceValue', 'collection', 'durationMin', 'outletId', 'routeCode'];
  const trends = { available: [], availSet: new Set(), cache: new Map(), mode: 'day', pick: {}, state: 'all', loading: false, result: null };
  const DAY_MS = 86400000;
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dParse = (s) => { const m = String(s || '').match(/^(\d{2})-(\d{2})-(\d{4})$/); return m ? new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])) : null; };
  const dStr = (d) => `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
  const dAdd = (d, n) => new Date(d.getTime() + n * DAY_MS);
  const dNice = (d) => `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
  const dShort = (d) => `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
  const mondayOf = (d) => dAdd(d, -((d.getUTCDay() + 6) % 7));
  const dIso = (d) => d.toISOString().slice(0, 10);                       // for <input type=date>
  const dFromIso = (s) => { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null; };
  const daysBetween = (from, to) => { const out = []; for (let d = from; d.getTime() <= to.getTime(); d = dAdd(d, 1)) out.push(d); return out; };
  const monthStart = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const monthEnd = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  const mIso = (d) => dIso(d).slice(0, 7);
  const mFromIso = (s) => { const m = String(s || '').match(/^(\d{4})-(\d{2})$/); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, 1)) : null; };
  const MONL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  // The two sides of the comparison for the current mode: {from, to, label, short}, earlier first.
  function resolveSides() {
    const pk = trends.pick, mode = trends.mode;
    let A, B;
    if (mode === 'day') { A = { from: pk.dayA, to: pk.dayA }; B = { from: pk.dayB, to: pk.dayB }; }
    else if (mode === 'week') { const ma = mondayOf(pk.weekA), mb = mondayOf(pk.weekB); A = { from: ma, to: dAdd(ma, 6) }; B = { from: mb, to: dAdd(mb, 6) }; }
    else if (mode === 'month') { A = { from: monthStart(pk.monthA), to: monthEnd(pk.monthA) }; B = { from: monthStart(pk.monthB), to: monthEnd(pk.monthB) }; }
    else { A = { from: pk.cAFrom, to: pk.cATo }; B = { from: pk.cBFrom, to: pk.cBTo }; }
    [A, B].forEach((x) => { if (x.from.getTime() > x.to.getTime()) { const t = x.from; x.from = x.to; x.to = t; } });
    const sides = A.from.getTime() <= B.from.getTime() ? [A, B] : [B, A];
    sides.forEach((x) => {
      if (mode === 'day') { x.label = dNice(x.from); x.short = dShort(x.from); }
      else if (mode === 'week') { x.label = `Week ${dShort(x.from)} – ${dShort(x.to)}`; x.short = `Wk ${x.from.getUTCDate()} ${MON[x.from.getUTCMonth()]}`; }
      else if (mode === 'month') { x.label = `${MONL[x.from.getUTCMonth()]} ${x.from.getUTCFullYear()}`; x.short = MON[x.from.getUTCMonth()]; }
      else { x.label = dStr(x.from) === dStr(x.to) ? dNice(x.from) : `${dNice(x.from)} – ${dNice(x.to)}`; x.short = dStr(x.from) === dStr(x.to) ? dShort(x.from) : `${dShort(x.from)}–${dShort(x.to)}`; }
    });
    return { earlier: sides[0], later: sides[1] };
  }

  // The comparison is worked out on the server (it holds every day), so only the totals travel — never the raw rows.
  let trendsToken = 0;
  async function loadTrends(force) {
    const token = ++trendsToken; // the newest request wins; older answers are dropped
    $('trendMeta').textContent = 'Loading…';
    try {
      if (force) { trends.cache.clear(); trends.available = []; }
      if (!trends.available.length) {
        const avail = (await api('dates')) || [];
        if (token !== trendsToken) return;
        trends.available = avail.filter((a) => dParse(a.date)).sort((a, b) => P.dateKey(a.date) - P.dateKey(b.date));
        trends.availSet = new Set(trends.available.map((a) => a.date));
      }
      if (!trends.available.length) { renderTrendsEmpty('No uploads yet — upload a Target vs Achieved file on the Board first.'); return; }
      const latest = dParse(trends.available[trends.available.length - 1].date), earliest = dParse(trends.available[0].date);
      // sensible defaults: latest day vs a week earlier, latest week vs the week before, latest month vs the month before
      const pk = trends.pick;
      if (!pk.dayA) { pk.dayA = dAdd(latest, -7); pk.dayB = latest; }
      if (!pk.weekA) { pk.weekA = dAdd(mondayOf(latest), -7); pk.weekB = latest; }
      if (!pk.monthA) { pk.monthA = new Date(Date.UTC(latest.getUTCFullYear(), latest.getUTCMonth() - 1, 1)); pk.monthB = monthStart(latest); }
      if (!pk.cAFrom) { pk.cAFrom = dAdd(mondayOf(latest), -7); pk.cATo = dAdd(latest, -7); pk.cBFrom = mondayOf(latest); pk.cBTo = latest; }
      $('tdA').value = dIso(pk.dayA); $('tdB').value = dIso(pk.dayB);
      $('twA').value = dIso(pk.weekA); $('twB').value = dIso(pk.weekB);
      $('tmA').value = mIso(pk.monthA); $('tmB').value = mIso(pk.monthB);
      $('tcAFrom').value = dIso(pk.cAFrom); $('tcATo').value = dIso(pk.cATo); $('tcBFrom').value = dIso(pk.cBFrom); $('tcBTo').value = dIso(pk.cBTo);
      document.querySelectorAll('#trendModes .chip').forEach((b) => b.classList.toggle('is-active', b.dataset.mode === trends.mode));
      document.querySelectorAll('.trend-controls .period').forEach((el) => { el.hidden = el.dataset.for !== trends.mode; });
      const n = trends.available.length;
      $('trendAvail').textContent = n <= 14 ? `Days with data: ${trends.available.map((a) => dNice(dParse(a.date))).join(', ')}.`
        : `${n} days with data, from ${dNice(earliest)} ${earliest.getUTCFullYear()} to ${dNice(latest)} ${latest.getUTCFullYear()}.`;
      const { earlier, later } = resolveSides();
      const side = (x) => ({ from: dStr(x.from), to: dStr(x.to) });
      const key = [dStr(earlier.from), dStr(earlier.to), dStr(later.from), dStr(later.to), trends.state].join('|');
      let res = trends.cache.get(key);
      if (!res) {
        res = await api('trends', { method: 'POST', body: { earlier: side(earlier), later: side(later), state: trends.state } });
        if (token !== trendsToken) return;
        trends.cache.set(key, res);
      }
      if (trends.state !== 'all' && !res.states.includes(trends.state)) { trends.state = 'all'; loadTrends(false); return; } // that state has no rows in this range
      trends.result = hydrateTrends(res, earlier, later);
      renderTrends();
    } catch (e) {
      if (token !== trendsToken) return;
      console.error(e);
      renderTrendsEmpty('Could not load the history: ' + (e.message || e));
    }
  }
  // The server sends dates as dd-mm-yyyy text; the page works with Date objects and adds the labels.
  function hydrateTrends(res, E, L) {
    const D = (list) => (list || []).map(dParse);
    const cmp = Object.assign({}, res.cmp, { E, L, daysE: D(res.cmp.daysE), daysL: D(res.cmp.daysL), dropped: D(res.cmp.dropped) });
    const days = res.days.map((x) => {
      const d = dParse(x.date), a = x.agg;
      const inE = d.getTime() >= E.from.getTime() && d.getTime() <= E.to.getTime(), inL = d.getTime() >= L.from.getTime() && d.getTime() <= L.to.getTime();
      return { date: x.date, label: dShort(d), title: dNice(d) + (inL ? ' · ' + L.short : inE ? ' · ' + E.short : ''), hasData: !!a, agg: a,
        burn: a ? a.burn : 0, recovered: a ? a.recovered : 0, coverage: a ? a.coverage : 0, visited: a ? a.visited : 0, outlets: a ? a.outlets : 0, missedBuying: a ? a.missedBuying : 0, achieved: a ? a.achieved : 0 };
    });
    return { cmp, days, byState: res.byState, byEmp: res.byEmp, states: res.states };
  }

  // Metrics shown in the comparison tables. lower = true means a drop is good (burn, missed outlets).
  const CMP_METRICS = [
    { key: 'burn', label: 'Burn — buying outlets not visited', val: (a) => a.burn, fmt: (a) => M.fmt.inr(a.burn), sub: (a) => `${M.fmt.int(a.missedBuying)} outlets · ${M.fmt.num(a.burnCrates)} crates`, kind: 'money', lower: true },
    { key: 'recovered', label: 'Recovered — invoiced through visits', val: (a) => a.recovered, fmt: (a) => M.fmt.inr(a.recovered), kind: 'money' },
    { key: 'coverage', label: 'Outlets visited', val: (a) => a.coverage, fmt: (a) => `${M.fmt.int(a.visited)} / ${M.fmt.int(a.outlets)} <small>${M.fmt.pct(a.coverage)}</small>`, kind: 'pct' },
    { key: 'buying', label: 'Buying outlets visited', val: (a) => a.buying.total ? a.buying.visited / a.buying.total : 0, fmt: (a) => a.buying.total ? `${M.fmt.int(a.buying.visited)} / ${M.fmt.int(a.buying.total)} <small>${M.fmt.pct(a.buying.visited / a.buying.total)}</small>` : '—', kind: 'pct' },
    { key: 'visi', label: 'Visicooler outlets visited', val: (a) => a.visi.total ? a.visi.visited / a.visi.total : 0, fmt: (a) => a.visi.total ? `${M.fmt.int(a.visi.visited)} / ${M.fmt.int(a.visi.total)} <small>${M.fmt.pct(a.visi.visited / a.visi.total)}</small>` : '—', kind: 'pct' },
    { key: 'converted', label: 'Non-productive converted', val: (a) => a.converted, fmt: (a) => M.fmt.int(a.converted), kind: 'count' },
    { key: 'achieved', label: 'Crates sold', val: (a) => a.achieved, fmt: (a) => `${M.fmt.num(a.achieved)} <small>of ${M.fmt.num(a.target)}</small>`, kind: 'count' },
    { key: 'orderValue', label: 'Sales order value', val: (a) => a.orderValue, fmt: (a) => M.fmt.inr(a.orderValue), kind: 'money' },
    { key: 'collection', label: 'Cash collection', val: (a) => a.collection, fmt: (a) => M.fmt.inr(a.collection), kind: 'money' },
  ];
  // Change from the earlier side to the later side: arrow = direction of the number, colour = better/worse.
  function deltaHtml(m, laterAgg, earlierAgg) {
    if (!laterAgg || !earlierAgg) return '<span class="delta is-flat">—</span>';
    const a = m.val(laterAgg), b = m.val(earlierAgg), diff = a - b;
    if (Math.abs(diff) < 1e-9) return '<span class="delta is-flat">no change</span>';
    const better = m.lower ? diff < 0 : diff > 0;
    const arrow = diff > 0 ? '▲' : '▼', sign = diff > 0 ? '+' : '−';
    let txt;
    if (m.kind === 'pct') txt = `${arrow} ${(Math.abs(diff) * 100).toFixed(1)} pts`;
    else if (m.kind === 'money') txt = `${arrow} ${M.fmt.inr(Math.abs(diff))}` + (b ? `<small>${sign}${Math.round(Math.abs(diff) / b * 100)}%</small>` : '');
    else txt = `${arrow} ${M.fmt.num(Math.abs(diff))}` + (b ? `<small>${sign}${Math.round(Math.abs(diff) / b * 100)}%</small>` : '');
    return `<span class="delta ${better ? 'is-good' : 'is-bad'}" title="${better ? 'Better' : 'Worse'} than before">${txt}</span>`;
  }
  function cmpTable(el, E, L, aggE, aggL) {
    let html = `<thead><tr><th>Measure</th><th class="num">${E}</th><th class="num later">${L}</th><th class="num">Change</th></tr></thead><tbody>`;
    CMP_METRICS.forEach((m) => {
      const cell = (a) => a ? m.fmt(a) + (m.sub ? `<small class="card-sub" style="display:block">${m.sub(a)}</small>` : '') : '<span class="delta is-flat">no data</span>';
      html += `<tr><td>${m.label}</td><td class="num">${cell(aggE)}</td><td class="num later">${cell(aggL)}</td><td class="num">${deltaHtml(m, aggL, aggE)}</td></tr>`;
    });
    el.innerHTML = html + '</tbody>';
  }
  function groupCmpTable(el, list, nameHead, E, L) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const cols = CMP_METRICS.filter((m) => ['burn', 'recovered', 'coverage', 'buying', 'achieved', 'collection'].includes(m.key));
    let html = `<thead><tr><th>${nameHead}</th>` + cols.map((m) => `<th class="num grp">${m.label.split(' — ')[0]} · ${E}</th><th class="num later">${L}</th><th class="num">change</th>`).join('') + '</tr></thead><tbody>';
    if (!list.length) html += `<tr><td class="empty" colspan="${1 + cols.length * 3}">No data on either side yet.</td></tr>`;
    list.forEach((g) => {
      html += `<tr><td>${esc(g.label)}${g.sub ? `<small>${esc(g.sub)}</small>` : ''}</td>` + cols.map((m) =>
        `<td class="num grp">${g.aggE ? m.fmt(g.aggE) : '—'}</td><td class="num later">${g.aggL ? m.fmt(g.aggL) : '—'}</td><td class="num">${deltaHtml(m, g.aggL, g.aggE)}</td>`).join('') + '</tr>';
    });
    el.innerHTML = html + '</tbody>';
  }
  function renderTrendsEmpty(msg) {
    $('trendMeta').textContent = msg;
    $('trendKpis').innerHTML = '';
    ['trendCmpTable', 'trendStateTable', 'trendEmpTable'].forEach((id) => { $(id).innerHTML = `<tbody><tr><td class="empty">${msg}</td></tr></tbody>`; });
    C.renderTrend([]);
  }
  function renderTrends() {
    const R = trends.result;
    if (!R) return;
    const stSel = $('trendState');
    const cur = trends.state;
    stSel.innerHTML = '<option value="all">All states</option>' + R.states.map((s) => `<option value="${s}">${s}</option>`).join('');
    stSel.value = R.states.includes(cur) ? cur : 'all';


    const C_ = R.cmp, E = C_.E, L = C_.L;
    const nDays = (list) => `${list.length} day${list.length === 1 ? '' : 's'}`;
    const daysTxt = (list) => list.map((d) => WD[d.getUTCDay()] + ' ' + d.getUTCDate()).join(', ');
    const single = trends.mode === 'day';
    $('trendMeta').textContent = `${E.label} → ${L.label}` + (trends.state === 'all' ? '' : ` · ${trends.state}`) +
      (single ? '' : ` · ${nDays(C_.daysE)} vs ${nDays(C_.daysL)} with data`) + (C_.aligned && !single ? ' · same weekdays compared' : '');
    const notes = [];
    if (C_.aligned && C_.dropped.length) notes.push(`${daysTxt(C_.dropped)} left out — no matching day on the other side.`);
    if (C_.noMatch) notes.push('No weekday has data on both sides, so there is nothing to compare yet.');
    if (!C_.aligned && C_.daysE.length !== C_.daysL.length && C_.daysE.length && C_.daysL.length) notes.push(`The two sides have a different number of days with data (${C_.daysE.length} vs ${C_.daysL.length}), so totals are not like for like.`);
    if (!C_.daysE.length) notes.push(`No data for ${E.label}.`);
    if (!C_.daysL.length) notes.push(`No data for ${L.label}.`);
    $('trendNote').textContent = notes.join(' ');
    $('trendNote').hidden = !notes.length;

    // Tiles: the later side, with the change from the earlier side
    const tiles = CMP_METRICS.filter((m) => ['burn', 'recovered', 'coverage', 'buying', 'achieved', 'collection', 'converted'].includes(m.key));
    $('trendKpis').innerHTML = tiles.map((m) => {
      const v = C_.aggL ? m.fmt(C_.aggL) : '—';
      return `<div class="kpi ${m.kind === 'money' ? 'kpi-rupee' : ''}"><div class="kpi-label">${m.label.split(' — ')[0]} · ${L.short}</div><div class="kpi-value">${v}</div><div class="kpi-sub">${C_.aggL && C_.aggE ? `vs ${E.short} ` + deltaHtml(m, C_.aggL, C_.aggE) : C_.aggL ? `no data for ${E.short}` : `no data for ${L.short}`}</div></div>`;
    }).join('');

    $('trendCmpTitle').textContent = `${E.label}  →  ${L.label}`;
    $('trendCmpSub').textContent = single ? 'Change = how much each number moved from the first day to the second.'
      : C_.aligned && C_.daysL.length ? `Totals of ${daysTxt(C_.daysE)} vs ${daysTxt(C_.daysL)}. Change = how much each number moved from the earlier side to the later one.`
      : `Totals of all days with data on each side (${nDays(C_.daysE)} vs ${nDays(C_.daysL)}). Change = how much each number moved from the earlier side to the later one.`;
    cmpTable($('trendCmpTable'), E.label + (single ? '' : ` (${nDays(C_.daysE)})`), L.label + (single ? '' : ` (${nDays(C_.daysL)})`), C_.aggE, C_.aggL);

    $('trendChartTitle').textContent = `Day by day — ${dShort(dParse(R.days[0].date))} to ${dShort(dParse(R.days[R.days.length - 1].date))}`;
    $('trendBurnDef').textContent = `${burnDefinition(C_.aggL || C_.aggE)} · Recovered = sales invoiced through visits · line = outlet coverage`;
    C.renderTrend(R.days);

    $('trendStateSub').textContent = `${E.label} → ${L.label}`;
    groupCmpTable($('trendStateTable'), R.byState, 'State', E.short, L.short);
    $('trendEmpSub').textContent = `${E.label} → ${L.label}` + (R.byEmp.length ? ` · ${R.byEmp.length} employees` : '');
    groupCmpTable($('trendEmpTable'), R.byEmp, 'Employee', E.short, L.short);
  }
  function exportTrends() {
    const R = trends.result;
    if (!R || typeof XLSX === 'undefined') { toast('Nothing to export yet.', true); return; }
    const strip = (h) => String(h).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
    const C_ = R.cmp, E = C_.E, L = C_.L;
    const cmpAoa = [['Measure', E.label, L.label, 'Change'], ...CMP_METRICS.map((m) => [m.label, C_.aggE ? strip(m.fmt(C_.aggE)) : 'no data', C_.aggL ? strip(m.fmt(C_.aggL)) : 'no data', strip(deltaHtml(m, C_.aggL, C_.aggE))])];
    const cols = CMP_METRICS.filter((m) => ['burn', 'recovered', 'coverage', 'buying', 'achieved', 'collection', 'converted'].includes(m.key));
    const grpAoa = (list, head) => [[head, 'Detail', ...cols.flatMap((m) => [`${m.label} · ${E.short}`, `${m.label} · ${L.short}`, 'Change'])],
      ...list.map((g) => [g.label, g.sub || '', ...cols.flatMap((m) => [g.aggE ? strip(m.fmt(g.aggE)) : '', g.aggL ? strip(m.fmt(g.aggL)) : '', strip(deltaHtml(m, g.aggL, g.aggE))])])];
    const daily = [['Date', 'Outlets', 'Visited', 'Coverage %', 'Buying visited', 'Buying total', 'Missed buying', 'Burn ₹', 'Recovered ₹', 'Converted', 'Crates sold', 'Target', 'Order value', 'Collection'],
      ...R.days.filter((d) => d.hasData).map((d) => { const a = d.agg; return [d.date, a.outlets, a.visited, Math.round(a.coverage * 1000) / 10, a.buying.visited, a.buying.total, a.missedBuying, Math.round(a.burn), Math.round(a.recovered), a.converted, Math.round(a.achieved * 100) / 100, Math.round(a.target * 100) / 100, a.orderValue, a.collection]; })];
    const wb = XLSX.utils.book_new();
    const add = (name, aoa) => { const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = aoa[0].map((_, i) => ({ wch: Math.min(40, Math.max(10, ...aoa.map((r) => String(r[i] == null ? '' : r[i]).length + 2))) })); XLSX.utils.book_append_sheet(wb, ws, name); };
    add('Comparison', cmpAoa);
    add('By state', grpAoa(R.byState, 'State'));
    add('By employee', grpAoa(R.byEmp, 'Employee'));
    add('Daily', daily);
    const name = `Trends ${E.short} vs ${L.short}${trends.state === 'all' ? '' : ' - ' + trends.state}.xlsx`.replace(/[–—]/g, '-').replace(/[\/:*?"<>|]/g, '-');
    XLSX.writeFile(wb, name);
    toast(`Exported ${name}`);
  }
  function readPicks() {
    const pk = trends.pick, d = (id) => dFromIso($(id).value), m = (id) => mFromIso($(id).value);
    const vals = trends.mode === 'day' ? [d('tdA'), d('tdB')] : trends.mode === 'week' ? [d('twA'), d('twB')] : trends.mode === 'month' ? [m('tmA'), m('tmB')] : [d('tcAFrom'), d('tcATo'), d('tcBFrom'), d('tcBTo')];
    if (vals.some((v) => !v)) return false;
    if (trends.mode === 'day') { pk.dayA = vals[0]; pk.dayB = vals[1]; }
    else if (trends.mode === 'week') { pk.weekA = vals[0]; pk.weekB = vals[1]; }
    else if (trends.mode === 'month') { pk.monthA = vals[0]; pk.monthB = vals[1]; }
    else { pk.cAFrom = vals[0]; pk.cATo = vals[1]; pk.cBFrom = vals[2]; pk.cBTo = vals[3]; }
    return true;
  }
  function bindTrends() {
    $('trendModes').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (!b) return; trends.mode = b.dataset.mode; loadTrends(false); });
    ['tdA', 'tdB', 'twA', 'twB', 'tmA', 'tmB', 'tcAFrom', 'tcATo', 'tcBFrom', 'tcBTo'].forEach((id) => $(id).addEventListener('change', () => { if (readPicks()) loadTrends(false); }));
    $('trendState').addEventListener('change', (e) => { trends.state = e.target.value; loadTrends(false); });
    $('trendRefresh').addEventListener('click', () => loadTrends(true));
    $('trendExport').addEventListener('click', exportTrends);
  }

  // ---------- settings: mail automation ----------
  const mail = { schedules: [], timer: null, pendingDelete: null };
  const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
  const fmtTime = (t) => { // "10:00:00" -> "10:00 AM"
    const m = String(t || '').match(/^(\d{1,2}):(\d{2})/); if (!m) return t || '';
    const h = Number(m[1]); return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const ago = (iso) => {
    const ms = Date.now() - new Date(iso).getTime(); if (isNaN(ms)) return '';
    const min = Math.round(ms / 60000);
    return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 1440 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} d ago`;
  };
  const parseRecipients = (text) => [...new Set(String(text || '').split(/[\n,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];

  async function loadSettings() {
    clearTimeout(mail.timer);
    await Promise.all([loadSenderStatus(), loadSchedules(), loadBoardUrl()]);
    if (state.view === 'settings') mail.timer = setTimeout(loadSettings, 60000); // keep the status fresh while the page is open
  }
  async function loadSenderStatus() {
    try {
      const s = await api('mail/status');
      $('senderState').innerHTML = s.configured ? '<span class="tag tag-good">Ready</span>' : '<span class="tag tag-warn">Not set up</span>';
      $('senderDetail').textContent = s.configured
        ? `Sends from ${s.account} · a schedule goes out at its time while the board is open somewhere, otherwise with the once-a-day check (around 9 pm)` + (s.lastError ? ` · last problem: ${s.lastError}` : '')
        : 'Email sending is not set up on the server yet — follow the steps below.';
      $('senderQuota').textContent = M.fmt.int(s.sentToday || 0);
      $('senderSteps').hidden = !!s.configured;
      const u = s.latestUpload;
      $('uploadState').textContent = u ? (u.file_name || 'Upload') : 'No file uploaded yet';
      $('uploadDetail').textContent = u ? `Uploaded ${M.fmt.date(u.uploaded_at)} · has rows for ${(u.dates || []).join(', ') || 'no dates'}` : 'Reports can only be sent once a file has been uploaded on the board.';
    } catch (e) {
      console.error(e);
      $('senderState').innerHTML = '<span class="tag tag-bad">Unavailable</span>';
      $('senderDetail').textContent = 'Could not reach the server: ' + (e.message || e);
    }
  }
  async function loadSchedules() {
    try {
      mail.schedules = await api('mail/schedules') || [];
      renderSchedules();
    } catch (e) {
      console.error(e);
      $('schedMeta').textContent = 'Could not load schedules: ' + (e.message || e);
    }
  }
  async function loadBoardUrl() {
    try {
      const row = await api('settings/board_url');
      if (document.activeElement !== $('boardUrl')) $('boardUrl').value = row && row.value ? row.value : '';
    } catch (e) { /* shown by loadSenderStatus */ }
  }
  function statusTagFor(s) {
    if (s.send_now) return '<span class="tag tag-info">Sending within 5 min</span>';
    if (!s.active) return '<span class="tag tag-warn">Paused — press Resume to run daily</span>';
    if (!s.recipients || !s.recipients.length) return '<span class="tag tag-warn">No recipients</span>';
    return '<span class="tag tag-good">Active</span>';
  }
  function lastTagFor(s) {
    if (!s.last_status) return '<span class="tag tag-muted">Never sent</span>';
    const st = String(s.last_status);
    const cls = /^sent/i.test(st) ? 'tag-good' : /^(error|failed)/i.test(st) ? 'tag-bad' : 'tag-warn';
    return `<span class="tag ${cls}">${st.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</span>`;
  }
  function renderSchedules() {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const list = mail.schedules;
    const active = list.filter((s) => s.active && s.recipients && s.recipients.length).length;
    $('schedMeta').textContent = list.length ? `${list.length} schedule${list.length === 1 ? '' : 's'} · ${active} active` : 'No schedules yet.';
    let html = '<thead><tr><th>Name</th><th>Send at (IST)</th><th>Report for</th><th>Recipients</th><th>Status</th><th>Last sent</th><th>Actions</th></tr></thead><tbody>';
    if (!list.length) html += '<tr><td class="empty" colspan="7">No schedules yet. Add one to start sending reports.</td></tr>';
    list.forEach((s) => {
      const recips = (s.recipients || []).length ? `<div class="recips">${s.recipients.map((r) => `<span class="tag">${esc(r)}</span>`).join('')}</div>` : '<span class="card-sub">— add recipients —</span>';
      const del = mail.pendingDelete === s.id ? `<button class="btn btn-sm" style="border-color:var(--bad);color:var(--bad)" data-act="confirmDelete" data-id="${s.id}" type="button">Confirm delete</button>` : `<button class="btn btn-ghost btn-sm" data-act="delete" data-id="${s.id}" type="button">Delete</button>`;
      html += `<tr data-id="${s.id}">
        <td class="name">${esc(s.name || '(unnamed)')}</td>
        <td>${esc(fmtTime(s.send_time))}</td>
        <td>${s.report_day === 'previous' ? 'Previous day' : 'Today'}</td>
        <td>${recips}</td>
        <td>${statusTagFor(s)}</td>
        <td>${lastTagFor(s)}${s.last_sent_at ? `<small>${esc(M.fmt.date(s.last_sent_at))} · ${esc(ago(s.last_sent_at))}</small>` : ''}</td>
        <td><div class="actions">
          <button class="btn btn-ghost btn-sm" data-act="sendNow" data-id="${s.id}" type="button" ${s.send_now ? 'disabled' : ''}>Send now</button>
          <button class="btn btn-ghost btn-sm" data-act="toggle" data-id="${s.id}" type="button">${s.active ? 'Pause' : 'Resume'}</button>
          <button class="btn btn-ghost btn-sm" data-act="edit" data-id="${s.id}" type="button">Edit</button>
          ${del}
        </div></td>
      </tr>`;
    });
    $('schedTable').innerHTML = html + '</tbody>';
  }
  function openScheduleForm(s) {
    $('sfId').value = s ? s.id : '';
    $('schedFormTitle').textContent = s ? `Edit "${s.name || 'schedule'}"` : 'New schedule';
    $('sfName').value = s ? s.name : '';
    $('sfTime').value = s ? String(s.send_time).slice(0, 5) : '10:00';
    $('sfDay').value = s ? s.report_day : 'today';
    $('sfActive').value = s ? String(!!s.active) : 'true';
    $('sfRecipients').value = s ? (s.recipients || []).join('\n') : '';
    $('sfError').textContent = '';
    $('schedFormCard').hidden = false;
    $('schedFormCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('sfName').focus();
  }
  async function saveScheduleForm(e) {
    e.preventDefault();
    const id = $('sfId').value;
    const recipients = parseRecipients($('sfRecipients').value);
    const bad = recipients.filter((r) => !EMAIL_RE.test(r));
    const name = $('sfName').value.trim(), time = $('sfTime').value;
    if (!name) { $('sfError').textContent = 'Give the schedule a name.'; return; }
    if (!/^\d{2}:\d{2}/.test(time)) { $('sfError').textContent = 'Pick a send time.'; return; }
    if (bad.length) { $('sfError').textContent = 'Check these addresses: ' + bad.join(', '); return; }
    const body = { name, send_time: time, report_day: $('sfDay').value, recipients, active: $('sfActive').value === 'true' };
    $('sfSave').disabled = true;
    try {
      if (id) await api(`mail/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body });
      else await api('mail/schedules', { method: 'POST', body });
      $('schedFormCard').hidden = true;
      toast(id ? 'Schedule updated.' : `Schedule added — ${fmtTime(time)} IST, ${recipients.length} recipient${recipients.length === 1 ? '' : 's'}.`);
      await loadSchedules();
    } catch (err) {
      console.error(err);
      $('sfError').textContent = 'Could not save: ' + (err.message || err);
    } finally { $('sfSave').disabled = false; }
  }
  async function scheduleAction(act, id) {
    const s = mail.schedules.find((x) => String(x.id) === String(id));
    if (!s) return;
    try {
      if (act === 'edit') { openScheduleForm(s); return; }
      if (act === 'delete') { mail.pendingDelete = s.id; renderSchedules(); setTimeout(() => { if (mail.pendingDelete === s.id) { mail.pendingDelete = null; renderSchedules(); } }, 5000); return; }
      if (act === 'confirmDelete') { mail.pendingDelete = null; await api(`mail/schedules/${s.id}`, { method: 'DELETE' }); toast(`Deleted "${s.name}".`); }
      if (act === 'toggle') { await api(`mail/schedules/${s.id}`, { method: 'PATCH', body: { active: !s.active } }); toast(s.active ? `Paused "${s.name}".` : `Resumed "${s.name}".`); }
      if (act === 'sendNow') {
        if (!s.recipients || !s.recipients.length) { toast('Add at least one recipient first.', true); return; }
        progress(`Sending "${s.name}"…`);
        const done = await api(`mail/schedules/${s.id}`, { method: 'PATCH', body: { send_now: true } });
        const result = (done && done.last_status) || 'Not sent';
        if (!/^sent/i.test(result)) toast(`"${s.name}": ${result}`, true);
        else if (!s.active) toast(`"${s.name}": ${result}. But this schedule is PAUSED: it will not run daily at ${fmtTime(s.send_time)} until you press Resume.`, false, true);
        else toast(`"${s.name}": ${result}.`);
      }
      await loadSchedules();
    } catch (err) {
      console.error(err);
      toast('That did not work: ' + (err.message || err), true);
    }
  }
  async function saveBoardUrl() {
    const value = $('boardUrl').value.trim();
    if (value && !/^https?:\/\/\S+$/i.test(value)) { toast('The link should start with http:// or https://', true); return; }
    try {
      await api('settings/board_url', { method: 'PUT', body: { value } });
      toast(value ? 'Board link saved — it will be added to every report email.' : 'Board link cleared.');
    } catch (err) { console.error(err); toast('Could not save the link: ' + (err.message || err), true); }
  }
  // ---- Access & passwords (admin) ----
  let removeArmed = { user: '', at: 0 };
  async function loadAccess() {
    const t = $('accessTable');
    t.innerHTML = '<tbody><tr><td class="empty">Loading…</td></tr></tbody>';
    try {
      const rows = await api('users');
      if (!rows) { t.innerHTML = '<tbody><tr><td class="empty">Only the admin can see this.</td></tr></tbody>'; return; }
      const esc = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const people = rows.filter((r) => r.username !== 'sender');
      t.innerHTML = '<thead><tr><th>Login</th><th>Role</th><th>Last sign-in</th><th class="num">Signed-in devices</th><th>Password changed</th><th></th></tr></thead><tbody>' +
        people.map((r) => {
          const me = r.username === auth.username;
          const roleCell = me ? `<span class="tag ${r.role === 'admin' ? 'tag-accent' : 'tag-muted'}">${r.role === 'admin' ? 'Admin' : 'Viewer'}</span>`
            : `<select class="role-select" data-user="${esc(r.username)}" aria-label="Role of ${esc(r.username)}"><option value="viewer"${r.role === 'viewer' ? ' selected' : ''}>Viewer — see only</option><option value="admin"${r.role === 'admin' ? ' selected' : ''}>Admin — everything</option></select>`;
          return `<tr><td class="name">${esc(r.username)}${me ? ' <span class="tag tag-accent">you</span>' : ''}</td><td>${roleCell}</td><td>${r.last_seen ? esc(M.fmt.date(r.last_seen)) : '<span class="muted">never</span>'}</td><td class="num">${r.sessions}</td><td>${esc(M.fmt.date(r.updated_at))}</td>` +
            `<td class="actions">${me ? '' : `<button class="btn btn-ghost btn-sm" type="button" data-remove="${esc(r.username)}">Remove</button>`}</td></tr>`;
        }).join('') + '</tbody>';
      const sel = $('passUser'), cur = sel.value;
      sel.innerHTML = people.map((r) => `<option value="${esc(r.username)}">${esc(r.username)}${r.username === auth.username ? ' (you)' : ''}</option>`).join('');
      if (people.some((r) => r.username === cur)) sel.value = cur;
    } catch (e) { t.innerHTML = `<tbody><tr><td class="empty">${String(e.message || e).replace(/[&<>]/g, '')}</td></tr></tbody>`; }
  }
  async function addUser(e) {
    e.preventDefault();
    const u = $('userName').value.trim(), role = $('userRole').value, a = $('userPass').value, b = $('userPass2').value;
    if (a !== b) { toast('The two passwords do not match.', true); return; }
    try {
      const r = await api('users', { method: 'POST', body: { username: u, role, password: a } });
      if (!r || !r.ok) { toast((r && r.error) || 'Could not add the login.', true); return; }
      $('userName').value = ''; $('userPass').value = ''; $('userPass2').value = '';
      toast(`Login "${r.username}" added as ${r.role}.`);
      loadAccess();
    } catch (err) { toast('Could not add the login: ' + (err.message || err), true); }
  }
  async function removeUser(user, btn) {
    if (removeArmed.user !== user || Date.now() - removeArmed.at > 4000) {
      removeArmed = { user, at: Date.now() }; btn.textContent = 'Press again to remove'; btn.classList.add('is-danger');
      setTimeout(() => { if (btn.isConnected) { btn.textContent = 'Remove'; btn.classList.remove('is-danger'); } }, 4000);
      return;
    }
    removeArmed = { user: '', at: 0 };
    try {
      const r = await api(`users/${encodeURIComponent(user)}`, { method: 'DELETE' });
      if (!r || !r.ok) { toast((r && r.error) || 'Could not remove the login.', true); return; }
      toast(`Login "${user}" removed and signed out everywhere.`);
      loadAccess();
    } catch (err) { toast('Could not remove the login: ' + (err.message || err), true); }
  }
  async function setUserRole(user, role, sel) {
    try {
      const r = await api(`users/${encodeURIComponent(user)}/role`, { method: 'PUT', body: { role } });
      if (!r || !r.ok) { toast((r && r.error) || 'Could not change the role.', true); loadAccess(); return; }
      toast(`"${user}" is now ${role === 'admin' ? 'an admin' : 'a viewer'}.`);
    } catch (err) { toast('Could not change the role: ' + (err.message || err), true); loadAccess(); }
  }
  async function changePassword(e) {
    e.preventDefault();
    const user = $('passUser').value, a = $('passNew').value, b = $('passAgain').value;
    if (a.length < 6) { toast('Use at least 6 characters.', true); return; }
    if (a !== b) { toast('The two passwords do not match.', true); return; }
    try {
      const r = await api(`users/${encodeURIComponent(user)}/password`, { method: 'PUT', body: { password: a } });
      if (!r || !r.ok) { toast((r && r.error) || 'Could not change the password.', true); return; }
      $('passNew').value = ''; $('passAgain').value = '';
      toast(`Password for "${user}" changed. ${user === auth.username ? 'Your other devices are signed out.' : 'Everyone using that login is signed out.'}`);
      loadAccess();
    } catch (err) { toast('Could not change the password: ' + (err.message || err), true); }
  }
  function showSettingsSection(name) {
    document.querySelectorAll('.settings-nav button').forEach((b) => b.classList.toggle('is-active', b.dataset.section === name));
    $('settingsMail').hidden = name !== 'mail';
    $('settingsAccess').hidden = name !== 'access';
    if (name === 'access') loadAccess();
  }
  function bindSettings() {
    document.querySelectorAll('.rail-btn').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
    document.querySelectorAll('.settings-nav button').forEach((b) => b.addEventListener('click', () => showSettingsSection(b.dataset.section)));
    $('accessRefresh').addEventListener('click', loadAccess);
    $('passForm').addEventListener('submit', changePassword);
    $('userForm').addEventListener('submit', addUser);
    $('accessTable').addEventListener('click', (e) => { const b = e.target.closest('button[data-remove]'); if (b) removeUser(b.dataset.remove, b); });
    $('accessTable').addEventListener('change', (e) => { const s = e.target.closest('select.role-select'); if (s) setUserRole(s.dataset.user, s.value, s); });
    $('loginForm').addEventListener('submit', submitLogin);
    $('authBtn').addEventListener('click', signOut);
    $('mailRefresh').addEventListener('click', () => { loadSettings(); toast('Refreshed.'); });
    $('schedAdd').addEventListener('click', () => openScheduleForm(null));
    $('schedForm').addEventListener('submit', saveScheduleForm);
    $('sfCancel').addEventListener('click', () => { $('schedFormCard').hidden = true; });
    $('schedTable').addEventListener('click', (e) => { const b = e.target.closest('button[data-act]'); if (b) scheduleAction(b.dataset.act, b.dataset.id); });
    $('boardUrlSave').addEventListener('click', saveBoardUrl);
    window.addEventListener('hashchange', () => showView(location.hash === '#settings' ? 'settings' : location.hash === '#trends' ? 'trends' : location.hash === '#pjp' ? 'pjp' : 'board'));
  }

  // ---------- PJP: monthly route plan per employee ----------
  // One plan per employee per month, saved in tva_pjp for everyone. Buying / non-buying / visicooler counts per route
  // come from the daily report already on the board (outlets assigned to the employee on that route, latest status).
  const PJP = { table: 'tva_pjp', routesTable: 'tva_pjp_routes', saveDelay: 900 };
  const PJP_OFF = [
    { key: 'WEEK OFF', re: /^(week(ly)?\s*-?\s*off|w\s*\/?\s*o|wo|off|rest|rest\s*day)$/i },
    { key: 'LEAVE', re: /^(leave|on\s*leave|cl|sl|pl|el|casual\s*leave|sick\s*leave)$/i },
    { key: 'HOLIDAY', re: /^(holiday|public\s*holiday|festival|festival\s*holiday|national\s*holiday)$/i },
    { key: 'MEETING / TRAINING', re: /^(meeting|training|office|office\s*work|review|meeting\s*\/\s*training|training\s*\/\s*meeting)$/i },
  ];
  const PJP_NOISE = new Set(['ROUTE', 'ROUTES', 'RT', 'NO', 'NUMBER', 'SALE', 'SALES', 'THE', 'AND', 'TO', 'OF', 'AREA', 'BEAT']);
  const pjp = {
    month: '', employee: '', states: new Set(), roles: new Set(), day: '', plans: new Map(), plansByMonth: new Map(), routeMap: new Map(), routeMapLoaded: false,
    routesCache: new Map(), routesCacheFor: null,
    entries: new Map(), fileName: '', loadedMonth: '', loading: false, dirty: false, saveTimer: null, saveState: '', clearArmed: 0,
  };
  const pjpNorm = (s) => String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  const pjpTokens = (s) => pjpNorm(s).split(' ').filter((t) => t && !PJP_NOISE.has(t));
  const pjpCodeKey = (s) => pjpNorm(s).replace(/\s+/g, '_');
  function pjpOffKind(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    const hit = PJP_OFF.find((o) => o.re.test(t));
    return hit ? hit.key : null;
  }
  const pjpMonthLabel = (m) => { const p = String(m).split('-'); return p.length === 2 ? `${MON[+p[1] - 1]} ${p[0]}` : m; };
  const pjpMonthLong = (m) => { const p = String(m).split('-'); return p.length === 2 ? new Date(Date.UTC(+p[0], +p[1] - 1, 1)).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : m; };
  function pjpMonthDays(month) {
    const p = String(month).split('-'); if (p.length !== 2) return [];
    const y = +p[0], m = +p[1], n = new Date(Date.UTC(y, m, 0)).getUTCDate(), out = [];
    for (let d = 1; d <= n; d++) { const dt = new Date(Date.UTC(y, m - 1, d)); out.push({ date: `${String(d).padStart(2, '0')}-${String(m).padStart(2, '0')}-${y}`, day: WDL[dt.getUTCDay()], dow: dt.getUTCDay(), n: d }); }
    return out;
  }
  const pjpToday = () => { const d = new Date(); return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`; };
  const pjpThisMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const pjpSplitPeople = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  const pjpRoleRank = (role) => ({ BDE: 0, BDM: 1, SH: 2 }[role] !== undefined ? { BDE: 0, BDM: 1, SH: 2 }[role] : 3);
  const pjpRoleName = (role) => ({ BDE: 'BDE', BDM: 'BDM', SH: 'State head', LTE: 'LTE', NSM: 'NSM' }[role] || role || 'Other');

  // The PJP reads its people, routes and outlet counts from the roster: every route over the recent weeks of daily
  // reports (not just the one day on the board), each as it was in the newest report it appears in.
  const pjpRows = () => (state.roster && state.roster.length ? state.roster : (state.data ? state.data.rows : []));
  let rosterPromise = null;
  // Loads the roster once; resolves to true when it was (re)loaded by this call.
  function ensureRoster(force) {
    if (state.roster && !force) return Promise.resolve(false);
    if (!rosterPromise) {
      rosterPromise = api('roster')
        .then((r) => { state.roster = P.finalize(toObjects(r.cols, r.rows)); return true; })
        .finally(() => { rosterPromise = null; });
    }
    return rosterPromise;
  }
  // Everyone who appears in the daily report (joint visits are split into the individual people).
  function pjpEmployees() {
    const map = new Map();
    const rows = pjpRows();
    rows.forEach((r) => pjpSplitPeople(r.employee).forEach((code) => {
      if (!map.has(code)) { const who = P.prettyName(code); map.set(code, { code, display: who.display, role: who.roles[0] || 'Other', area: who.area, states: new Set(), managers: new Set(), managerVotes: new Map(), outlets: 0 }); }
      const e = map.get(code);
      if (r.state) e.states.add(r.state);
      if (r.managerDisplay) e.managerVotes.set(r.managerDisplay, (e.managerVotes.get(r.managerDisplay) || 0) + 1);
    }));
    map.forEach((e) => { const top = [...e.managerVotes.entries()].sort((a, b) => b[1] - a[1])[0]; if (top) e.managers.add(top[0]); }); // the usual manager, not every joint-visit combination
    pjp.plans.forEach((row, code) => { if (!map.has(code)) { const who = P.prettyName(code); map.set(code, { code, display: who.display, role: who.roles[0] || 'Other', area: who.area, states: new Set(), managers: new Set(), outlets: 0, missing: true }); } });
    const list = [...map.values()];
    list.sort((a, b) => (a.missing ? 1 : 0) - (b.missing ? 1 : 0) || pjpRoleRank(a.role) - pjpRoleRank(b.role) || a.display.localeCompare(b.display));
    return list;
  }
  // Routes of one employee from the daily report: outlets de-duplicated (latest status), counted per route.
  function pjpRoutesFor(code) {
    const src = pjpRows(); if (pjp.routesCacheFor !== src) { pjp.routesCache = new Map(); pjp.routesCacheFor = src; }
    if (pjp.routesCache.has(code)) return pjp.routesCache.get(code);
    const list = pjpRoutesForUncached(code);
    pjp.routesCache.set(code, list);
    return list;
  }
  function pjpRoutesForUncached(code) {
    // Each route counts only the outlets of the newest day this person was reported on it — the same numbers the
    // board shows for that day. Outlets from an older report of the route are not added on top.
    const mine = pjpRows().filter((r) => pjpSplitPeople(r.employee).includes(code));
    const newest = new Map();
    mine.forEach((r) => { const k = P.dateKey(r.date); if (k > (newest.get(r.route) || 0)) newest.set(r.route, k); });
    const latest = new Map();
    mine.forEach((r) => {
      if (P.dateKey(r.date) !== newest.get(r.route)) return;
      latest.set(`${r.route}|${r.outletId || `${String(r.outlet).toLowerCase()}|${r.routeCode}`}`, r);
    });
    const routes = new Map();
    latest.forEach((r) => {
      const name = r.route || '(no route)';
      if (!routes.has(name)) routes.set(name, { name, code: r.routeCode || '', total: 0, buying: 0, nonBuying: 0, visi: 0, state: r.state });
      const x = routes.get(name);
      x.total++; if (r.buying === 'Buying') x.buying++; else x.nonBuying++; if (r.isVisicooler) x.visi++;
    });
    const list = [...routes.values()].sort((a, b) => a.name.localeCompare(b.name));
    list.forEach((x, i) => { x.hue = (i * 47 + 160) % 360; });
    return list;
  }
  // Match a PJP route name (as typed/imported) to one of the employee's routes: remembered → exact → by words and number.
  function pjpMatchRoute(text, routes, remembered) {
    const key = pjpNorm(text);
    if (!key || !routes.length) return null;
    const rem = remembered && remembered.get(key);
    if (rem && routes.some((r) => r.name === rem)) return { route: rem, how: 'remembered' };
    const exact = routes.find((r) => pjpNorm(r.name) === key || (r.code && pjpNorm(r.code) === key));
    if (exact) return { route: exact.name, how: 'exact' };
    const toks = pjpTokens(text);
    const words = toks.filter((t) => !/^\d+$/.test(t)), nums = toks.filter((t) => /^\d+$/.test(t)).map(Number);
    if (!words.length && !nums.length) return null;
    const scored = routes.map((r) => {
      const rt = pjpTokens(`${r.name} ${r.code}`);
      const rwords = rt.filter((t) => !/^\d+$/.test(t)), rnums = rt.filter((t) => /^\d+$/.test(t)).map(Number);
      let score = 0, hits = 0;
      words.forEach((w) => {
        if (rwords.includes(w)) { score += 2; hits++; }
        else if (w.length >= 4 && rwords.some((x) => x.length >= 4 && (x.includes(w) || w.includes(x)))) { score += 1; hits++; }
      });
      if (nums.length && rnums.length) score += nums.some((n) => rnums.includes(n)) ? 1.5 : -1.5;
      else if (nums.length && !rnums.length && !words.length) score = 0;
      const possible = words.length * 2 + (nums.length ? 1.5 : 0);
      return { route: r.name, score, norm: possible ? score / possible : 0, coverage: rwords.length ? hits / rwords.length : 0 };
    }).filter((s) => s.score >= 2 && s.norm >= 0.5).sort((a, b) => b.score - a.score || b.coverage - a.coverage);
    if (!scored.length) return null;
    if (scored.length > 1 && scored[0].score === scored[1].score && scored[0].coverage === scored[1].coverage) return null; // ambiguous — let the user pick
    return { route: scored[0].route, how: 'auto' };
  }
  // Resolve an entry against the current routes (remembered and automatic matches are re-checked every time).
  function pjpResolve(entry, routes, code) {
    const e = Object.assign({}, entry);
    if (e.kind === 'off') { e.match = null; return e; }
    const remembered = pjp.routeMap.get(code);
    if (e.match && routes.some((r) => r.name === e.match)) return e;
    const m = pjpMatchRoute(e.route, routes, remembered);
    e.match = m ? m.route : null; e.how = m ? m.how : null;
    return e;
  }

  // All saved plans of one month (employee → row), fetched once and kept.
  async function pjpPlansFor(month, force) {
    if (!force && pjp.plansByMonth.has(month)) return pjp.plansByMonth.get(month);
    const rows = await api(`pjp?month=${encodeURIComponent(month)}`);
    const map = new Map((rows || []).map((r) => [r.employee, r]));
    pjp.plansByMonth.set(month, map);
    return map;
  }
  function pjpRememberPlan(row) { // keep the per-month cache in step after a save or import
    const map = pjp.plansByMonth.get(row.month);
    if (map) map.set(row.employee, row);
    if (row.month === pjp.loadedMonth) pjp.plans.set(row.employee, row);
  }
  async function pjpLoadMonth(force) {
    if (!pjp.month) return;
    let freshRoster = false;
    try { freshRoster = await ensureRoster(false); } catch (e) { console.error(e); toast('Could not load the routes from the daily reports: ' + (e.message || e), true); }
    if (!force && !freshRoster && pjp.loadedMonth === pjp.month) { pjpSelectEmployee(pjp.employee); return; }
    pjp.loading = true; pjpRender();
    try {
      pjp.plans = await pjpPlansFor(pjp.month, force);
      if (!pjp.routeMapLoaded) {
        const maps = await api('pjp/routes');
        pjp.routeMap = new Map();
        (maps || []).forEach((m) => { if (!pjp.routeMap.has(m.employee)) pjp.routeMap.set(m.employee, new Map()); pjp.routeMap.get(m.employee).set(m.pjp_route, m.route); });
        pjp.routeMapLoaded = true;
      }
      pjp.loadedMonth = pjp.month;
    } catch (e) {
      console.error(e); toast('Could not load the PJP from the server: ' + (e.message || e), true);
    }
    pjp.loading = false;
    pjpFillStates();
    pjpFillEmployees();
    pjpSelectEmployee(pjp.employee);
  }
  // A dropdown with checkboxes (several can be ticked). Nothing ticked = everything.
  function multiSelect(root, opts) {
    const btn = root.querySelector('.msel-btn'), pop = root.querySelector('.msel-pop'), list = root.querySelector('.msel-list'), label = root.querySelector('.msel-label');
    let options = [], selected = new Set();
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const paint = () => {
      const names = options.filter((o) => selected.has(o.value)).map((o) => o.label);
      label.textContent = !names.length ? opts.allLabel : names.length <= 2 ? names.join(', ') : `${names.length} ${opts.noun}`;
      root.classList.toggle('is-set', names.length > 0);
      list.querySelectorAll('input').forEach((i) => { i.checked = selected.has(i.value); });
    };
    const open = (yes) => { pop.hidden = !yes; btn.setAttribute('aria-expanded', yes ? 'true' : 'false'); };
    btn.addEventListener('click', () => open(pop.hidden));
    document.addEventListener('click', (e) => { if (!root.contains(e.target)) open(false); });
    root.addEventListener('keydown', (e) => { if (e.key === 'Escape') { open(false); btn.focus(); } });
    pop.addEventListener('click', (e) => {
      const act = e.target.closest('button[data-act]');
      if (!act) return;
      selected = act.dataset.act === 'all' ? new Set(options.map((o) => o.value)) : new Set();
      paint(); opts.onChange(new Set(selected));
    });
    list.addEventListener('change', (e) => {
      const i = e.target; if (!(i instanceof HTMLInputElement)) return;
      if (i.checked) selected.add(i.value); else selected.delete(i.value);
      paint(); opts.onChange(new Set(selected));
    });
    return {
      setOptions(next) { // [{ value, label, hint }]
        options = next;
        selected = new Set([...selected].filter((v) => options.some((o) => o.value === v)));
        list.innerHTML = options.map((o) => `<label><input type="checkbox" value="${esc(o.value)}"> ${esc(o.label)}${o.hint ? `<small>${esc(o.hint)}</small>` : ''}</label>`).join('') || '<label class="muted">Nothing to choose yet</label>';
        paint();
        return new Set(selected);
      },
      get() { return new Set(selected); },
      set(vals) { selected = new Set([...vals].filter((v) => options.some((o) => o.value === v))); paint(); },
    };
  }
  let pjpStateSel = null, pjpRoleSel = null;
  function pjpFillStates() {
    const all = pjpEmployees().filter((e) => !e.missing);
    const states = [...new Set(all.flatMap((e) => [...e.states]))].sort();
    const roles = [...new Set(all.map((e) => e.role))].sort((a, b) => pjpRoleRank(a) - pjpRoleRank(b) || a.localeCompare(b));
    const count = (fn) => all.filter(fn).length;
    pjp.states = pjpStateSel.setOptions(states.map((st) => ({ value: st, label: st, hint: `${count((e) => e.states.has(st))}` })));
    pjp.roles = pjpRoleSel.setOptions(roles.map((r) => ({ value: r, label: pjpRoleName(r), hint: `${count((e) => e.role === r)}` })));
  }
  const pjpInState = (e) => (!pjp.states.size || [...e.states].some((st) => pjp.states.has(st))) && (!pjp.roles.size || pjp.roles.has(e.role));
  const pjpFilterLabel = () => [pjp.states.size ? [...pjp.states].join(', ') : '', pjp.roles.size ? [...pjp.roles].map(pjpRoleName).join(', ') : ''].filter(Boolean).join(' · ');
  function pjpFillEmployees() {
    const sel = $('pjpEmployee'), list = pjpEmployees().filter(pjpInState), groups = new Map();
    list.forEach((e) => { const g = e.missing ? 'Not in the current report' : pjpRoleName(e.role); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(e); });
    sel.innerHTML = '';
    if (!list.length) { sel.innerHTML = `<option value="">${pjpRows().length ? 'Nobody matches the state / designation filter' : 'No employees yet — upload a daily report'}</option>`; pjp.employee = ''; return; }
    groups.forEach((items, g) => {
      const og = document.createElement('optgroup'); og.label = g;
      items.forEach((e) => { const o = document.createElement('option'); o.value = e.code; o.textContent = `${e.display}${pjp.plans.has(e.code) ? ' ✓' : ''}`; og.appendChild(o); });
      sel.appendChild(og);
    });
    if (!list.some((e) => e.code === pjp.employee)) {
      const pref = state.filters && state.filters.employee ? pjpSplitPeople(state.filters.employee)[0] : '';
      pjp.employee = list.some((e) => e.code === pref) ? pref : list[0].code;
    }
    sel.value = pjp.employee;
  }
  function pjpSelectEmployee(code) {
    pjp.employee = code || pjp.employee;
    const saved = pjp.plans.get(pjp.employee);
    const routes = pjpRoutesFor(pjp.employee);
    pjp.entries = new Map();
    pjp.fileName = saved ? saved.file_name || '' : '';
    let changed = false;
    ((saved && saved.entries) || []).forEach((e) => { if (e && e.date) { const r = pjpResolve(e, routes, pjp.employee); if ((r.match || null) !== (e.match || null)) changed = true; pjp.entries.set(e.date, r); } });
    pjp.dirty = false; pjp.saveState = saved && saved.updated_at ? `Saved ${M.fmt.date(saved.updated_at)}` : '';
    pjpRender();
    if (changed && routes.length && isAdmin()) pjpMarkDirty(); // a route name matched now that the report knows it — keep the saved copy in step
  }

  // ---- rendering ----
  function pjpRender() {
    const code = pjp.employee, who = code ? P.prettyName(code) : null, routes = code ? pjpRoutesFor(code) : [];
    const days = pjpMonthDays(pjp.month), today = pjpToday();
    const info = pjpEmployees().find((e) => e.code === code);
    const byName = new Map(routes.map((r) => [r.name, r]));
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const title = who ? `${who.display} — ${pjpMonthLong(pjp.month)}` : 'Route plan';
    $('pjpTitle').textContent = title;
    const subBits = [];
    if (info) { if (info.area) subBits.push(info.area); if (info.states.size) subBits.push([...info.states].join(', ')); if (info.managers.size) subBits.push('reports to ' + [...info.managers].join(', ')); }
    subBits.push(`${routes.length} route${routes.length === 1 ? '' : 's'} · ${routes.reduce((a, r) => a + r.total, 0)} outlets in the daily report`);
    if (pjp.fileName) subBits.push(`imported from ${pjp.fileName}`);
    $('pjpSub').textContent = pjp.loading ? 'Loading the saved plan…' : subBits.join(' · ');
    $('pjpMeta').textContent = pjpRows().length ? 'Each route is counted from the latest daily report it appears in (last 45 days) — the same numbers as the board for that day.' : 'Upload a daily report first — the counts come from it.';
    pjpRenderSaveState();

    // totals
    const tot = { planned: 0, off: 0, blank: 0, unmatched: 0, visits: 0, buying: 0, nonBuying: 0, visi: 0, routes: new Map() };
    days.forEach((d) => {
      const e = pjp.entries.get(d.date);
      if (!e) { tot.blank++; return; }
      if (e.kind === 'off') { tot.off++; return; }
      tot.planned++;
      const r = e.match ? byName.get(e.match) : null;
      if (!r) { tot.unmatched++; return; }
      tot.visits += r.total; tot.buying += r.buying; tot.nonBuying += r.nonBuying; tot.visi += r.visi;
      tot.routes.set(r.name, (tot.routes.get(r.name) || 0) + 1);
    });
    const never = routes.filter((r) => !tot.routes.has(r.name));
    const kpi = (label, value, sub, cls) => `<div class="kpi ${cls || ''}"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div><div class="kpi-sub">${sub}</div></div>`;
    $('pjpKpis').innerHTML =
      kpi('Days planned', `${tot.planned}<small>of ${days.length}</small>`, `${tot.off} off · ${tot.blank} not planned yet`) +
      kpi('Routes in the plan', `${tot.routes.size}<small>of ${routes.length}</small>`, tot.unmatched ? `<span class="is-warn">${tot.unmatched} day${tot.unmatched === 1 ? '' : 's'} with a route name to match</span>` : (never.length ? `${never.length} route${never.length === 1 ? '' : 's'} never planned` : 'every route is covered'), tot.unmatched ? 'kpi-warn' : '') +
      kpi('Outlet visits planned', M.fmt.int(tot.visits), `buying ${M.fmt.int(tot.buying)} · non-buying ${M.fmt.int(tot.nonBuying)} · visicooler ${M.fmt.int(tot.visi)}`) +
      kpi('Buying outlets covered', routes.length ? M.fmt.int(routes.filter((r) => tot.routes.has(r.name)).reduce((a, r) => a + r.buying, 0)) + `<small>of ${M.fmt.int(routes.reduce((a, r) => a + r.buying, 0))}</small>` : '—', never.length ? `not planned: ${esc(never.slice(0, 3).map((r) => r.name).join(', '))}${never.length > 3 ? ` +${never.length - 3}` : ''}` : 'all buying outlets have a planned visit', never.length ? 'kpi-warn' : 'kpi-good');

    // the plan table
    const opts = (e) => {
      let h = '<option value="">— not planned —</option><optgroup label="Off">' + PJP_OFF.map((o) => `<option value="off:${esc(o.key)}"${e && e.kind === 'off' && e.route === o.key ? ' selected' : ''}>${esc(o.key)}</option>`).join('') + '</optgroup>';
      if (e && e.kind === 'off' && !PJP_OFF.some((o) => o.key === e.route)) h += `<optgroup label="Off"><option value="off:${esc(e.route)}" selected>${esc(e.route)}</option></optgroup>`;
      h += '<optgroup label="Routes (daily report)">' + routes.map((r) => `<option value="route:${esc(r.name)}"${e && e.kind !== 'off' && e.match === r.name ? ' selected' : ''}>${esc(r.name)} · ${r.total} outlets</option>`).join('') + '</optgroup>';
      if (e && e.kind !== 'off' && !e.match) h += `<optgroup label="Imported — pick the matching route above"><option value="keep" selected>${esc(e.route)} (not matched)</option></optgroup>`;
      return h;
    };
    const num = (v, cls) => `<td class="num">${v === null ? '<span class="muted">—</span>' : `<span class="pill ${cls}">${M.fmt.int(v)}</span>`}</td>`;
    let html = '<thead><tr><th>Date</th><th>Day</th><th>Route name with no</th><th class="num">Buying</th><th class="num">Non-buying</th><th class="num">Visicooler</th><th class="num">Total outlets</th></tr></thead><tbody>';
    days.forEach((d) => {
      const e = pjp.entries.get(d.date), r = e && e.kind !== 'off' && e.match ? byName.get(e.match) : null;
      const cls = [d.dow === 0 ? 'is-sun' : '', d.date === today ? 'is-today' : '', e ? (e.kind === 'off' ? 'is-off' : (!e.match ? 'is-unmatched' : '')) : 'is-blank'].filter(Boolean).join(' ');
      const style = r ? ` style="--rc: hsl(${r.hue} 55% 48%)"` : '';
      const note = e && e.kind !== 'off' && e.match && pjpNorm(e.route) !== pjpNorm(e.match) ? `<small class="pjp-note">in the file: ${esc(e.route)}</small>` : '';
      const routeCell = isAdmin() ? `<select class="pjp-route" data-date="${d.date}" aria-label="Route for ${d.date}"${style}>${opts(e)}</select>${note}`
        : !e ? '<span class="muted">—</span>'
        : e.kind === 'off' ? `<span class="tag tag-accent2">${esc(e.route)}</span>`
        : `<span class="pjp-chip"${style}>${esc(e.route)}</span>${e.match && pjpNorm(e.route) !== pjpNorm(e.match) ? `<small class="pjp-note">${esc(e.match)}</small>` : ''}`;
      html += `<tr class="${cls}" data-date="${d.date}"><td class="pjp-date"><b>${d.date.slice(0, 2)}</b><small>${d.date.slice(3)}</small></td><td class="pjp-day">${d.day}</td>` +
        `<td class="route">${routeCell}</td>` +
        (r ? num(r.buying, 'is-good') + num(r.nonBuying, 'is-muted') + num(r.visi, 'is-info') + num(r.total, 'is-total')
          : e && e.kind !== 'off' ? `<td class="num" colspan="4"><span class="tag tag-warn">${isAdmin() ? 'Not in the report — choose the route from the list' : 'Route not matched to the report'}</span></td>`
          : '<td class="num muted" colspan="4">—</td>') + '</tr>';
    });
    html += `</tbody><tfoot><tr><td colspan="3">${tot.planned} route day${tot.planned === 1 ? '' : 's'} · ${tot.off} off · ${tot.blank} not planned</td>${num(tot.buying, 'is-good')}${num(tot.nonBuying, 'is-muted')}${num(tot.visi, 'is-info')}${num(tot.visits, 'is-total')}</tr></tfoot>`;
    $('pjpTable').innerHTML = html;

    // routes of the employee
    let rt = '<thead><tr><th>Route</th><th>Code</th><th class="num">Buying</th><th class="num">Non-buying</th><th class="num">Visicooler</th><th class="num">Total</th><th class="num">Planned this month</th></tr></thead><tbody>';
    routes.slice().sort((a, b) => (tot.routes.get(b.name) || 0) - (tot.routes.get(a.name) || 0) || a.name.localeCompare(b.name)).forEach((r) => {
      const n = tot.routes.get(r.name) || 0;
      rt += `<tr${n ? '' : ' class="is-never"'}><td class="name"><span class="dot" style="background: hsl(${r.hue} 55% 48%)"></span>${esc(r.name)}</td><td class="muted">${esc(r.code || '—')}</td>${num(r.buying, 'is-good')}${num(r.nonBuying, 'is-muted')}${num(r.visi, 'is-info')}${num(r.total, 'is-total')}<td class="num">${n ? `<b>${n}×</b>` : '<span class="tag tag-warn">never</span>'}</td></tr>`;
    });
    if (!routes.length) rt += `<tr><td class="empty" colspan="7">${pjpRows().length ? 'This employee has no outlets in the recent daily reports.' : 'Upload a daily report to see routes and outlet counts.'}</td></tr>`;
    $('pjpRoutesTable').innerHTML = rt + '</tbody>';
    $('pjpRoutesSub').textContent = routes.length ? `${routes.length} routes from the daily report · how many times each is planned in ${pjpMonthLabel(pjp.month)}` : '';
    $('pjpExport').disabled = !code;
    pjpRenderDay();
  }

  // ---- beat of the day: every employee of a state and the beat planned for one date ----
  const pjpDayIso = (d) => `${d.slice(6)}-${d.slice(3, 5)}-${d.slice(0, 2)}`;
  const pjpDayFromIso = (iso) => { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
  const pjpDayShift = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`; };
  let pjpDayToken = 0;
  async function pjpRenderDay() {
    const date = pjp.day || pjpToday(), month = `${date.slice(6)}-${date.slice(3, 5)}`, token = ++pjpDayToken;
    const d = dParse(date), nice = d ? `${WDL[d.getUTCDay()]}, ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}` : date;
    $('pjpDayTitle').textContent = `Beat of the day — ${nice}${pjpFilterLabel() ? ` · ${pjpFilterLabel()}` : ''}`;
    document.querySelectorAll('#pjpDayChips .chip').forEach((c) => c.classList.toggle('is-active', pjpDayShift(+c.dataset.day) === date));
    if ($('pjpDayDate').value !== pjpDayIso(date)) $('pjpDayDate').value = pjpDayIso(date);
    let plans;
    try { plans = await pjpPlansFor(month, false); }
    catch (e) { console.error(e); $('pjpDaySub').textContent = 'Could not load the plans for ' + pjpMonthLabel(month) + '.'; return; }
    if (token !== pjpDayToken) return; // a newer render is on its way
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const emps = pjpEmployees().filter((e) => !e.missing && pjpInState(e));
    const tot = { onBeat: 0, off: 0, blank: 0, noPlan: 0, buying: 0, nonBuying: 0, visi: 0, total: 0 };
    const items = [];
    const rowsHtml = emps.map((e) => {
      const plan = plans.get(e.code), entry = plan ? (plan.entries || []).find((x) => x && x.date === date) : null;
      const routes = pjpRoutesFor(e.code), byName = new Map(routes.map((r) => [r.name, r]));
      let cls = '', beat = '', r = null, status = '';
      if (!plan) { cls = 'is-noplan'; status = `No plan for ${pjpMonthLabel(month)}`; beat = `<span class="tag tag-muted">${esc(status)}</span>`; tot.noPlan++; }
      else if (!entry) { cls = 'is-blank'; status = 'Not planned'; beat = '<span class="tag tag-muted">Not planned</span>'; tot.blank++; }
      else if (entry.kind === 'off') { cls = 'is-off'; status = entry.route; beat = `<span class="tag tag-accent2">${esc(entry.route)}</span>`; tot.off++; }
      else {
        const res = pjpResolve(entry, routes, e.code); r = res.match ? byName.get(res.match) : null; tot.onBeat++;
        status = entry.route;
        beat = r ? `<span class="swatch" style="background: hsl(${r.hue} 55% 48%)"></span>${esc(entry.route)}${pjpNorm(entry.route) !== pjpNorm(r.name) ? `<small>${esc(r.name)}</small>` : ''}`
          : `${esc(entry.route)}<small class="is-warn">route not matched to the report</small>`;
        if (!r) cls = 'is-unmatched';
        else { tot.buying += r.buying; tot.nonBuying += r.nonBuying; tot.visi += r.visi; tot.total += r.total; }
      }
      items.push({ e, entry, r, status, onBeat: !!(entry && entry.kind !== 'off') });
      const num = (v, c) => `<td class="num">${v === null ? '<span class="muted">—</span>' : `<span class="pill ${c}">${M.fmt.int(v)}</span>`}</td>`;
      return `<tr class="is-clickable ${cls}" data-code="${esc(e.code)}"><td class="name">${esc(e.display)}<small>${esc([e.area, [...e.managers].join(', ') ? 'reports to ' + [...e.managers].join(', ') : ''].filter(Boolean).join(' · '))}</small></td>` +
        `<td>${esc(pjpRoleName(e.role))}</td><td>${esc([...e.states].join(', '))}</td><td class="beat">${beat}</td>` +
        (r ? num(r.buying, 'is-good') + num(r.nonBuying, 'is-muted') + num(r.visi, 'is-info') + num(r.total, 'is-total') : '<td class="num muted" colspan="4">—</td>') + '</tr>';
    });
    pjp.dayView = { date, nice, month, items, tot, filter: pjpFilterLabel() };
    $('pjpDayExport').disabled = !items.length;
    let html = '<thead><tr><th>Employee</th><th>Role</th><th>State</th><th>Beat planned</th><th class="num">Buying</th><th class="num">Non-buying</th><th class="num">Visicooler</th><th class="num">Total outlets</th></tr></thead><tbody>';
    html += rowsHtml.length ? rowsHtml.join('') : `<tr><td class="empty" colspan="8">${pjpRows().length ? 'No employees in this state.' : 'Upload a daily report to see the employees.'}</td></tr>`;
    html += `</tbody><tfoot><tr><td colspan="4">${emps.length} employee${emps.length === 1 ? '' : 's'} · ${tot.onBeat} on a beat · ${tot.off} off · ${tot.blank + tot.noPlan} not planned</td><td class="num"><span class="pill is-good">${M.fmt.int(tot.buying)}</span></td><td class="num"><span class="pill is-muted">${M.fmt.int(tot.nonBuying)}</span></td><td class="num"><span class="pill is-info">${M.fmt.int(tot.visi)}</span></td><td class="num"><span class="pill is-total">${M.fmt.int(tot.total)}</span></td></tr></tfoot>`;
    $('pjpDayTable').innerHTML = html;
    $('pjpDaySub').textContent = `${emps.length} employee${emps.length === 1 ? '' : 's'}${pjpFilterLabel() ? ' (' + pjpFilterLabel() + ')' : ''} · ${tot.onBeat} on a beat · ${tot.off} off · ${tot.blank} not planned · ${tot.noPlan} with no plan for ${pjpMonthLabel(month)} · ${M.fmt.int(tot.total)} outlets to cover`;
  }
  // Beat of the day → Excel, exactly as filtered on the page.
  function pjpExportDay() {
    const v = pjp.dayView;
    if (!v || !v.items.length) { toast('Nothing to export for this day.', false, true); return; }
    const aoa = [[`Beat of the day — ${v.nice}${v.filter ? ' — ' + v.filter : ''}`], [],
      ['Employee', 'Designation', 'Area', 'Reports to', 'State', 'Beat planned', 'Route in daily report', 'Buying outlets', 'Non-buying outlets', 'Visicooler outlets', 'Total outlets']];
    v.items.forEach(({ e, entry, r, status, onBeat }) => {
      aoa.push([e.display, pjpRoleName(e.role), e.area || '', [...e.managers].join(', '), [...e.states].join(', '), status,
        r ? r.name : (onBeat ? 'not matched' : ''), r ? r.buying : '', r ? r.nonBuying : '', r ? r.visi : '', r ? r.total : '']);
    });
    aoa.push([`${v.items.length} employees · ${v.tot.onBeat} on a beat · ${v.tot.off} off · ${v.tot.blank + v.tot.noPlan} not planned`, '', '', '', '', '', 'TOTAL', v.tot.buying, v.tot.nonBuying, v.tot.visi, v.tot.total]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 10 } }];
    ws['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 14 }, { wch: 26 }, { wch: 22 }, { wch: 28 }, { wch: 40 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 10 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Beat of the day');
    XLSX.writeFile(wb, `Beat of the day - ${v.date}${v.filter ? ' - ' + v.filter.replace(/[\\/:*?"<>|·]/g, '').replace(/\s+/g, ' ').trim() : ''}.xlsx`);
  }
  function pjpSetDay(date) {
    if (!date) return;
    pjp.day = date;
    pjpRenderDay();
  }
  async function pjpOpenEmployee(code) {
    if (!code) return;
    await pjpSave();
    const month = `${pjp.day.slice(6)}-${pjp.day.slice(3, 5)}`;
    pjp.employee = code;
    if (month !== pjp.month) { pjp.month = month; $('pjpMonth').value = month; }
    if (!pjpEmployees().filter(pjpInState).some((e) => e.code === code)) { pjp.states = new Set(); pjp.roles = new Set(); pjpStateSel.set([]); pjpRoleSel.set([]); pjpFillEmployees(); }
    $('pjpEmployee').value = code;
    await pjpLoadMonth(false);
    $('pjpTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function pjpRenderSaveState() {
    const el = $('pjpSaveState');
    el.textContent = pjp.saveState; el.classList.toggle('is-bad', /^Could not/.test(pjp.saveState)); el.classList.toggle('is-saving', /^Saving/.test(pjp.saveState));
  }

  // ---- editing ----
  function pjpOnRouteChange(date, value) {
    const routes = pjpRoutesFor(pjp.employee), cur = pjp.entries.get(date);
    if (value === 'keep') return;
    if (!value) pjp.entries.delete(date);
    else if (value.startsWith('off:')) pjp.entries.set(date, { date, route: value.slice(4), match: null, kind: 'off' });
    else {
      const name = value.slice(6);
      if (cur && cur.kind !== 'off' && !cur.match && cur.route && pjpNorm(cur.route) !== pjpNorm(name)) {
        // an imported name is being matched by hand: keep the name, remember the match, apply it to the other days with the same name
        const key = pjpNorm(cur.route);
        pjp.entries.forEach((e, d) => { if (e.kind !== 'off' && !e.match && pjpNorm(e.route) === key) pjp.entries.set(d, Object.assign({}, e, { match: name, how: 'manual' })); });
        pjpRemember(pjp.employee, key, name);
      } else pjp.entries.set(date, { date, route: name, match: name, kind: 'route', how: 'manual' });
    }
    pjpMarkDirty(); pjpRender();
  }
  async function pjpRemember(code, key, route) {
    if (!pjp.routeMap.has(code)) pjp.routeMap.set(code, new Map());
    pjp.routeMap.get(code).set(key, route);
    try { await api('pjp/routes', { method: 'PUT', body: { employee: code, pjp_route: key, route } }); }
    catch (e) { console.error('Could not remember the route match:', e); }
  }
  function pjpMarkDirty() {
    pjp.dirty = true; pjp.saveState = 'Saving…'; pjpRenderSaveState();
    clearTimeout(pjp.saveTimer); pjp.saveTimer = setTimeout(pjpSave, PJP.saveDelay);
  }
  function pjpEntriesArray() {
    return [...pjp.entries.values()].filter((e) => e && e.date).sort((a, b) => P.dateKey(a.date) - P.dateKey(b.date))
      .map((e) => ({ date: e.date, route: e.route, match: e.kind === 'off' ? null : e.match || null, kind: e.kind === 'off' ? 'off' : 'route', how: e.how || null }));
  }
  async function pjpSave() {
    clearTimeout(pjp.saveTimer);
    if (!pjp.dirty || !pjp.employee || !pjp.month) return;
    const code = pjp.employee, month = pjp.month, body = { employee: code, month, entries: pjpEntriesArray(), file_name: pjp.fileName || null };
    pjp.dirty = false;
    try {
      const rows = [await api('pjp', { method: 'PUT', keepalive: true, body })];
      const row = rows && rows[0] ? rows[0] : Object.assign({ updated_at: new Date().toISOString() }, body);
      pjpRememberPlan(row);
      if (!pjp.dirty) { pjp.saveState = `Saved ${M.fmt.date(row.updated_at || new Date().toISOString())}`; pjpRenderSaveState(); }
      const opt = [...$('pjpEmployee').options].find((o) => o.value === code);
      if (opt && !/ ✓$/.test(opt.textContent)) opt.textContent += ' ✓';
    } catch (e) {
      console.error(e); pjp.dirty = true; pjp.saveState = 'Could not save — ' + (e.message || e); pjpRenderSaveState();
      toast('Could not save the PJP: ' + (e.message || e), true);
    }
  }
  function pjpRepeatWeek() {
    const days = pjpMonthDays(pjp.month);
    const first = days.slice(0, 7).map((d) => pjp.entries.get(d.date)).filter(Boolean);
    if (!first.length) { toast('Fill in the first 7 days first — their pattern is copied to the rest of the month.', false, true); return; }
    const byDow = new Map(); days.slice(0, 7).forEach((d) => { const e = pjp.entries.get(d.date); if (e) byDow.set(d.dow, e); });
    let n = 0;
    days.slice(7).forEach((d) => { const e = byDow.get(d.dow); if (e) { pjp.entries.set(d.date, Object.assign({}, e, { date: d.date })); n++; } });
    pjpMarkDirty(); pjpRender();
    toast(`First week's pattern copied to ${n} more day${n === 1 ? '' : 's'}.`);
  }
  function pjpClear() {
    const b = $('pjpClear');
    if (Date.now() - pjp.clearArmed > 4000) { pjp.clearArmed = Date.now(); b.textContent = 'Press again to clear'; b.classList.add('is-danger'); setTimeout(() => { b.textContent = 'Clear month'; b.classList.remove('is-danger'); }, 4000); return; }
    pjp.clearArmed = 0; b.textContent = 'Clear month'; b.classList.remove('is-danger');
    pjp.entries = new Map(); pjp.fileName = ''; pjpMarkDirty(); pjpRender();
    toast(`${pjpMonthLabel(pjp.month)} cleared for ${P.prettyName(pjp.employee).display}.`);
  }

  // ---- import / export ----
  // Reads every DATE / DAY / ROUTE block in the workbook (one per sheet, or several per sheet). The name above a block
  // picks the employee; a block without a recognisable name goes to the employee selected on the page.
  function pjpParseWorkbook(wb) {
    const blocks = [];
    const isDate = (v) => /^date/i.test(pjpNorm(v).toLowerCase()) || /^date$/i.test(String(v || '').trim());
    wb.SheetNames.forEach((sheet) => {
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sheet], { header: 1, raw: true, defval: null });
      for (let i = 0; i < aoa.length; i++) {
        const row = aoa[i] || [];
        for (let c = 0; c < row.length; c++) {
          if (!isDate(row[c])) continue;
          // DAY and ROUTE must be in the next few columns of the same row
          let dayCol = -1, routeCol = -1;
          for (let k = c + 1; k <= c + 4 && k < row.length; k++) { const t = pjpNorm(row[k]); if (dayCol < 0 && /^DAY/.test(t)) dayCol = k; else if (routeCol < 0 && /ROUTE|BEAT|AREA|PLAN|MARKET/.test(t)) routeCol = k; }
          if (routeCol < 0 && dayCol >= 0) routeCol = dayCol + 1; // three plain columns
          if (routeCol < 0) continue;
          // the title: nearest non-empty cell above the header in the same columns
          let title = '';
          for (let up = i - 1; up >= Math.max(0, i - 4) && !title; up--) { const r2 = aoa[up] || []; for (let k = c; k <= routeCol; k++) { if (r2[k] !== null && r2[k] !== undefined && String(r2[k]).trim()) { title = String(r2[k]).trim(); break; } } }
          const rows = [];
          for (let j = i + 1; j < aoa.length; j++) {
            const r2 = aoa[j] || [];
            const date = P.toDateStr(r2[c]);
            if (!/^\d{2}-\d{2}-\d{4}$/.test(date)) { if (rows.length) break; else continue; }
            rows.push({ date, day: dayCol >= 0 ? String(r2[dayCol] || '').trim() : '', route: String(r2[routeCol] == null ? '' : r2[routeCol]).trim() });
          }
          if (rows.length) blocks.push({ sheet, title, rows });
          c = routeCol; // continue scanning the same row for another block to the right
        }
      }
    });
    return blocks;
  }
  function pjpFindEmployee(title, list) {
    const key = pjpCodeKey(title);
    if (!key) return null;
    const exact = list.find((e) => pjpCodeKey(e.code) === key || pjpCodeKey(e.display) === key);
    if (exact) return exact;
    const toks = new Set(pjpNorm(title).split(' ').filter(Boolean));
    const cands = list.filter((e) => { const ct = new Set(pjpNorm(e.code).split(' ')); return [...toks].every((t) => ct.has(t)); });
    if (cands.length === 1) return cands[0];
    if (cands.length > 1) { const tight = cands.filter((e) => pjpNorm(e.code).split(' ').length === toks.size); return tight.length === 1 ? tight[0] : null; }
    const byName = list.filter((e) => { const nameToks = new Set(pjpNorm(e.display.replace(/\(.*?\)/g, '')).split(' ').filter(Boolean)); return [...nameToks].length && [...nameToks].every((t) => toks.has(t)); });
    return byName.length === 1 ? byName[0] : null;
  }
  async function pjpImport(file) {
    if (!file) return;
    if (!isAdmin()) { toast('Only the admin login can import a PJP.', false, true); return; }
    if (typeof XLSX === 'undefined') { toast('The Excel reader did not load. Check your connection and reload the page.', true); return; }
    try { await ensureRoster(false); } catch (e) { console.error(e); }
    if (!pjpRows().length) { toast('Upload a daily report first — the PJP route names are matched against it.', false, true); return; }
    toast(`Reading ${file.name}…`);
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false }); // serial dates → exact day, no time-zone shift
      const blocks = pjpParseWorkbook(wb);
      if (!blocks.length) throw new Error('No DATE / DAY / ROUTE NAME columns were found in the file.');
      const list = pjpEmployees();
      const results = [], unknown = [];
      let firstKey = null;
      for (const b of blocks) {
        let emp = pjpFindEmployee(b.title, list);
        if (!emp && blocks.length === 1 && pjp.employee) emp = list.find((e) => e.code === pjp.employee) || { code: pjp.employee, display: P.prettyName(pjp.employee).display };
        if (!emp) { unknown.push(b.title || `${b.sheet} (no name above the table)`); continue; }
        // the month with most dated rows in the block
        const months = new Map(); b.rows.forEach((r) => { const m = `${r.date.slice(6)}-${r.date.slice(3, 5)}`; months.set(m, (months.get(m) || 0) + 1); });
        const month = [...months.entries()].sort((x, y) => y[1] - x[1])[0][0];
        const routes = pjpRoutesFor(emp.code), remembered = pjp.routeMap.get(emp.code);
        const entries = [];
        let unmatched = 0, offs = 0;
        b.rows.filter((r) => r.date.endsWith(`-${month.slice(5)}-${month.slice(0, 4)}`)).forEach((r) => {
          if (!r.route) return;
          const off = pjpOffKind(r.route);
          if (off) { offs++; entries.push({ date: r.date, route: off, match: null, kind: 'off' }); return; }
          const m = pjpMatchRoute(r.route, routes, remembered);
          if (!m) unmatched++;
          entries.push({ date: r.date, route: r.route, match: m ? m.route : null, kind: 'route', how: m ? m.how : null });
        });
        // save straight away (one row per employee + month)
        const body = { employee: emp.code, month, entries: entries.sort((x, y) => P.dateKey(x.date) - P.dateKey(y.date)), file_name: file.name };
        const rows = [await api('pjp', { method: 'PUT', body })];
        const row = rows && rows[0] ? rows[0] : Object.assign({ updated_at: new Date().toISOString() }, body);
        pjpRememberPlan(row);
        if (!firstKey) firstKey = { code: emp.code, month };
        results.push(`${emp.display} ${pjpMonthLabel(month)}: ${entries.length - offs} route days, ${offs} off${unmatched ? `, ${unmatched} route name${unmatched === 1 ? '' : 's'} to match` : ''}`);
      }
      if (firstKey) {
        pjp.employee = firstKey.code;
        if (firstKey.month !== pjp.month) { pjp.month = firstKey.month; $('pjpMonth').value = pjp.month; pjp.loadedMonth = ''; }
        await pjpLoadMonth(true);
      }
      const msg = (results.length ? `Imported ${results.join(' · ')}.` : '') + (unknown.length ? ` Not imported (name not found in the report): ${unknown.join(', ')}.` : '');
      toast(msg || 'Nothing was imported.', !results.length, results.length && unknown.length);
    } catch (e) {
      console.error(e); toast('Could not import that file: ' + (e.message || e), true);
    }
  }
  function pjpExport() {
    if (!pjp.employee) return;
    const who = P.prettyName(pjp.employee), routes = pjpRoutesFor(pjp.employee), byName = new Map(routes.map((r) => [r.name, r]));
    const aoa = [[pjp.employee], ['DATE', 'DAY', 'ROUTE NAME WITH NO', 'BUYING OUTLETS', 'NON-BUYING OUTLETS', 'VISICOOLER OUTLETS', 'TOTAL OUTLETS', 'ROUTE IN DAILY REPORT']];
    const tot = [0, 0, 0, 0];
    pjpMonthDays(pjp.month).forEach((d) => {
      const e = pjp.entries.get(d.date), r = e && e.kind !== 'off' && e.match ? byName.get(e.match) : null;
      if (r) { tot[0] += r.buying; tot[1] += r.nonBuying; tot[2] += r.visi; tot[3] += r.total; }
      aoa.push([d.date, d.day.toUpperCase(), e ? e.route : '', r ? r.buying : '', r ? r.nonBuying : '', r ? r.visi : '', r ? r.total : '', r ? r.name : (e && e.kind !== 'off' ? 'not matched' : '')]);
    });
    aoa.push(['TOTAL', '', '', tot[0], tot[1], tot[2], tot[3], '']);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 7 } }];
    ws['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 34 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 40 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'PJP');
    XLSX.writeFile(wb, `PJP - ${who.display.replace(/[\\/:*?"<>|]/g, '')} - ${pjpMonthLabel(pjp.month)}.xlsx`);
  }

  function bindPjp() {
    pjp.month = pjpThisMonth();
    pjp.day = pjpToday();
    $('pjpMonth').value = pjp.month;
    $('pjpDayDate').value = pjpDayIso(pjp.day);
    const onFilter = async () => { await pjpSave(); pjpFillEmployees(); pjpSelectEmployee(pjp.employee); };
    pjpStateSel = multiSelect($('pjpStateSel'), { allLabel: 'All states', noun: 'states', onChange: (v) => { pjp.states = v; onFilter(); } });
    pjpRoleSel = multiSelect($('pjpRoleSel'), { allLabel: 'All designations', noun: 'designations', onChange: (v) => { pjp.roles = v; onFilter(); } });
    $('pjpDayChips').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (b) pjpSetDay(pjpDayShift(+b.dataset.day)); });
    $('pjpDayDate').addEventListener('change', (e) => pjpSetDay(pjpDayFromIso(e.target.value)));
    $('pjpDayTable').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-code]'); if (tr) pjpOpenEmployee(tr.dataset.code); });
    $('pjpDayExport').addEventListener('click', pjpExportDay);
    $('pjpMonth').addEventListener('change', async (e) => { if (!e.target.value) return; await pjpSave(); pjp.month = e.target.value; pjpLoadMonth(false); });
    $('pjpEmployee').addEventListener('change', async (e) => { await pjpSave(); pjpSelectEmployee(e.target.value); });
    $('pjpImportInput').addEventListener('change', (e) => { pjpImport(e.target.files[0]); e.target.value = ''; });
    $('pjpExport').addEventListener('click', pjpExport);
    $('pjpRepeatWeek').addEventListener('click', pjpRepeatWeek);
    $('pjpClear').addEventListener('click', pjpClear);
    $('pjpTable').addEventListener('change', (e) => { const s = e.target.closest('select.pjp-route'); if (s) pjpOnRouteChange(s.dataset.date, s.value); });
    window.addEventListener('beforeunload', () => { if (pjp.dirty) pjpSave(); });
  }

  // ---------- data ----------
  function setData(dataset, keepFilters) {
    state.data = { rows: P.finalize(dataset.rows), meta: dataset.meta || {} };
    if (!keepFilters) state.filters = { date: '', state: '', franchise: '', employee: '', manager: '', role: '' };
    else if (state.filters.role && !M.roleList(state.data.rows).includes(state.filters.role)) state.filters.role = '';
    state.outlet.limit = PAGE;
    renderDatasetLine();
    renderRoleChips();
    render();
  }

  function renderDatasetLine() {
    const { rows, meta } = state.data;
    const emp = new Set(rows.map((r) => r.employee)).size, states = new Set(rows.map((r) => r.state)).size;
    const parts = [meta.fileName || 'Report', state.boardDate, `${M.fmt.int(rows.length)} outlets`, `${emp} employees`, `${states} state${states === 1 ? '' : 's'}`];
    if (meta.uploadedAt) parts.push('uploaded ' + M.fmt.date(meta.uploadedAt));
    if (state.dates.length > 1) parts.push(`${M.fmt.int(state.dates.length)} days saved`);
    $('datasetLine').textContent = parts.join(' · ');
    const w = meta.warnings || [];
    $('warningsBtn').hidden = !w.length;
    $('warningsBtn').textContent = `${w.length} note${w.length === 1 ? '' : 's'}`;
    $('warningsBtn').onclick = () => openModal('Notes about this file', 'Things worth knowing about how the file was read.', w.map((x) => '• ' + x).join('\n'));
  }

  async function refreshDates() { state.dates = (await api('dates')) || []; }

  // Shows one day on the board. Days already seen in this session come from memory.
  let boardToken = 0;
  async function loadBoard(date, keepFilters) {
    const token = ++boardToken; // the newest pick wins
    let day = state.boardCache.get(date);
    try {
      if (!day) {
        $('datasetLine').textContent = `Loading ${date}…`;
        day = await api('board?date=' + encodeURIComponent(date));
        if (token !== boardToken) return;
        state.boardCache.set(date, day);
        if (state.boardCache.size > 12) state.boardCache.delete(state.boardCache.keys().next().value);
      }
      state.boardDate = date;
      setData({ rows: toObjects(day.cols, day.rows), meta: day.meta }, keepFilters);
    } catch (e) {
      if (token !== boardToken) return;
      console.error(e);
      toast(`Could not load ${date}: ${e.message || e}`, true);
      if (state.data) { renderDatasetLine(); renderFilters(); } else $('datasetLine').textContent = `Could not load ${date} — ${e.message || e}`;
    }
  }

  // The file goes to the server untouched; it is read there and saved in one step, so it is either fully saved or not at all.
  async function loadFile(file) {
    if (!file) return;
    if (!isAdmin()) { toast('Only the admin login can upload a report.', false, true); return; }
    if (uploading) { toast('Another upload is still running — wait for it to finish.', false, true); return; }
    uploading = true;
    try {
      progress(`Uploading ${file.name}…`);
      const r = await uploadFile('uploads', file, (p) => progress(p < 1 ? `Uploading ${file.name} — ${Math.round(p * 100)}%` : `Reading ${file.name} on the server…`));
      state.boardCache.clear(); state.roster = null;
      trends.cache.clear(); trends.available = []; trends.result = null;
      await refreshDates();
      await loadBoard(r.dates[0], false); // the newest day in the file
      if (state.view === 'trends') loadTrends(true);
      else if (state.view === 'pjp') pjpLoadMonth(false);
      const span = r.dates.length === 1 ? r.dates[0] : `${r.dates.length} days, ${r.dates[r.dates.length - 1]} to ${r.dates[0]}`;
      toast(`Saved ${M.fmt.int(r.rowCount)} outlets from ${file.name} (${span}) for everyone who opens this board.` + (r.replaced && r.replaced.length ? ` Replaced the earlier upload for ${r.replaced.length === 1 ? r.replaced[0] : r.replaced.length + ' of those days'}.` : ''));
    } catch (e) {
      console.error(e);
      toast(`Could not save ${file.name}: ${e.message || e}. Nothing was changed.`, true);
    } finally { uploading = false; }
  }

  async function boot() {
    if (typeof Chart === 'undefined' || typeof XLSX === 'undefined') toast('Chart or Excel library did not load. Reload the page.', true);
    // The list of saved days and the outlet report (burn basis) load together; the reference must be in place before rows are finalised.
    const [datesRes, refRes] = await Promise.allSettled([refreshDates(), fetchReference()]);
    if (refRes.status === 'fulfilled') applyReference(refRes.value);
    else { console.error('Outlet report unavailable:', refRes.reason); applyReference(null); }
    if (datesRes.status === 'rejected') {
      console.error(datesRes.reason);
      $('datasetLine').textContent = 'Could not load the board: ' + (datesRes.reason.message || datesRes.reason);
      return;
    }
    if (!state.dates.length) {
      state.data = null; state.boardDate = '';
      $('datasetLine').textContent = isAdmin() ? 'No data yet. Upload the Target vs Achieved Excel report to begin.' : 'No data yet — the admin has not uploaded a report.';
      render();
      return;
    }
    // Open on the report uploaded last (as the old board did), not simply the latest calendar day —
    // otherwise an upload for an earlier day seems to vanish on refresh. The list is newest day first, so ties keep the newest day.
    const last = state.dates.reduce((a, d) => (String(d.uploadedAt || '') > String(a.uploadedAt || '') ? d : a), state.dates[0]);
    await loadBoard(last.date, false);
  }

  // ---------- filters ----------
  function fillSelect(sel, values, current, allLabel, labelFn) {
    const opts = [`<option value="">${allLabel}</option>`].concat(values.map((v) => `<option value="${v.replace(/"/g, '&quot;')}">${labelFn ? labelFn(v) : v}</option>`));
    sel.innerHTML = opts.join('');
    sel.value = values.includes(current) ? current : '';
    return sel.value;
  }
  function renderFilters() {
    const rows = state.data ? state.data.rows : [];
    const f = state.filters;
    const byEmp = new Map(rows.map((r) => [r.employee, r])), byMgr = new Map(rows.map((r) => [r.manager, r]));
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const dsel = $('fDate'); // one day at a time: every saved day is listed, newest first
    dsel.innerHTML = state.dates.map((d) => { const dt = dParse(d.date); return `<option value="${d.date}">${d.date}${dt ? ' · ' + WD[dt.getUTCDay()] : ''}</option>`; }).join('') || '<option value="">No data yet</option>';
    dsel.value = state.boardDate;
    f.state = fillSelect($('fState'), M.options(rows, f, 'state'), f.state, 'All states');
    f.franchise = fillSelect($('fFranchise'), M.options(rows, f, 'franchise'), f.franchise, 'All franchises');
    f.employee = fillSelect($('fEmployee'), M.options(rows, f, 'employee'), f.employee, 'All employees', (v) => { const r = byEmp.get(v); return esc(r.displayName + (r.area ? ' · ' + r.area : '')); });
    f.manager = fillSelect($('fManager'), M.options(rows, f, 'manager'), f.manager, 'All managers', (v) => esc(byMgr.get(v).managerDisplay));
  }
  function renderRoleChips() {
    const roles = state.data ? M.roleList(state.data.rows) : [];
    $('roleChips').innerHTML = [''].concat(roles).map((r) => `<button type="button" class="chip ${state.filters.role === r ? 'is-active' : ''}" data-role="${r}">${r || 'All'}</button>`).join('');
  }

  // ---------- KPIs ----------
  function kpi(label, value, sub, opts) {
    opts = opts || {};
    const bar = opts.pct === undefined ? '' : `<div class="kpi-bar ${opts.pct >= 0.75 ? 'is-good' : opts.pct >= 0.4 ? 'is-warn' : 'is-bad'}"><i style="width:${Math.min(100, Math.round(opts.pct * 100))}%"></i></div>`;
    return `<div class="kpi ${opts.cls || ''}"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div><div class="kpi-sub">${sub || ''}</div>${bar}</div>`;
  }
  function renderKpis(agg) {
    const f = M.fmt;
    const onTarget = (agg.tags['Target Achieved'] || 0) + (agg.tags['Excess Achieved'] || 0);
    const tiles = [
      kpi('Outlets visited', `${f.int(agg.visited)}<small>/ ${f.int(agg.outlets)}</small>`, `${f.pct(agg.coverage)} coverage · ${f.int(agg.ordersReceived)} orders`, { pct: agg.coverage, cls: 'kpi-accent' }),
      kpi('Buying outlets visited', `${f.int(agg.buying.visited)}<small>/ ${f.int(agg.buying.total)}</small>`, 'Active, To be Dormant, Dormant, Dead', { pct: agg.buying.total ? agg.buying.visited / agg.buying.total : 0 }),
      kpi('Non-buying visited', `${f.int(agg.nonBuying.visited)}<small>/ ${f.int(agg.nonBuying.total)}</small>`, 'Non-Productive outlets' + (agg.unmapped.total ? ` · ${f.int(agg.unmapped.total)} unmapped` : ''), { pct: agg.nonBuying.total ? agg.nonBuying.visited / agg.nonBuying.total : 0 }),
      kpi('Visicooler visited', `${f.int(agg.visi.visited)}<small>/ ${f.int(agg.visi.total)}</small>`, `${f.int(agg.top.visited)} of ${f.int(agg.top.total)} top outlets visited`, { pct: agg.visi.total ? agg.visi.visited / agg.visi.total : 0 }),
      kpi('Target vs achieved', `${f.num(agg.achieved)}<small>/ ${f.num(agg.target)}</small>`, agg.achPct === null ? 'crates · no target in selection' : `crates · ${f.pct(agg.achPct, 1)} achieved · ${onTarget} outlet${onTarget === 1 ? '' : 's'} met target`, { pct: agg.achPct === null ? 0 : agg.achPct }),
      kpi('Sales order value', f.inr(agg.orderValue), `${f.int(agg.ordersReceived)} orders taken`, { cls: 'kpi-rupee' }),
      kpi('Sales invoice value', f.inr(agg.invoiceValue), agg.orderValue ? `${f.pct(agg.invoiceValue / agg.orderValue)} of order value` : '—', { cls: 'kpi-rupee' }),
      kpi('Cash collection', f.inr(agg.collection), agg.invoiceValue ? `${f.pct(agg.collection / agg.invoiceValue)} of invoiced` : '—', { cls: 'kpi-rupee' }),
    ];
    $('kpis').innerHTML = tiles.join('');
  }

  // ---------- outlet table filters ----------
  function outletRows(filtered) {
    const o = state.outlet, q = o.q.trim().toLowerCase();
    return filtered.filter((r) => {
      if (o.visit === 'visited' && !r.visited) return false;
      if (o.visit === 'not' && r.visited) return false;
      if (o.chips.has('buying') && r.buying !== 'Buying') return false;
      if (o.chips.has('nonbuying') && r.buying !== 'Non-Buying') return false;
      if (o.chips.has('visicooler') && !r.isVisicooler) return false;
      if (o.chips.has('order') && !r.orderReceived) return false;
      if (o.chips.has('top') && r.keyOutlet !== 'Top Outlet') return false;
      if (o.chips.has('notarget') && r.hasTarget) return false;
      if (q && !(r.outlet + ' ' + r.route + ' ' + r.routeCode + ' ' + r.displayName + ' ' + r.employee + ' ' + r.pulse + ' ' + r.franchise).toLowerCase().includes(q)) return false;
      return true;
    });
  }

  // ---------- main render ----------
  let currentGroups = [], currentOutletRows = [];
  function render() {
    const rows = state.data ? state.data.rows : [];
    renderFilters();
    const filtered = M.filterRows(rows, state.filters);
    const agg = M.aggregate(filtered);
    renderKpis(agg);
    const empGroups = M.groupRows(filtered, 'employee');
    C.render(filtered, empGroups);

    currentGroups = state.groupBy === 'employee' ? empGroups : M.groupRows(filtered, state.groupBy);
    T.renderSummary($('summaryTable'), currentGroups, state.groupBy, state.summarySort, state.filters.employee);
    $('summaryMeta').textContent = `${currentGroups.length} ${state.groupBy === 'employee' ? 'employees' : state.groupBy === 'manager' ? 'reporting lines' : state.groupBy + 's'} · ${M.fmt.int(filtered.length)} outlets in view`;
    $('summaryHint').hidden = state.groupBy !== 'employee';

    currentFiltered = filtered;
    renderOutletsOnly();
  }
  // Search, chips, sorting and "show more" only touch the outlet table — the charts and the summary stay as they are.
  let currentFiltered = [];
  function renderOutletsOnly() {
    currentOutletRows = outletRows(currentFiltered);
    const res = T.renderOutlets($('outletTable'), currentOutletRows, state.outlet.sort, state.outlet.limit);
    $('outletCount').textContent = res.total ? `Showing ${M.fmt.int(res.shown)} of ${M.fmt.int(res.total)} outlets` : '';
    $('showMore').hidden = res.shown >= res.total;
    $('outletMeta').textContent = `${M.fmt.int(res.total)} outlets · ${M.fmt.int(currentOutletRows.filter((r) => r.visited).length)} visited`;
  }

  // ---------- events ----------
  function bind() {
    $('fileInput').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
    $('refInput').addEventListener('change', (e) => { loadReferenceFile(e.target.files[0]); e.target.value = ''; });
    ['fDate', 'fState', 'fFranchise', 'fEmployee', 'fManager'].forEach((id) => {
      $(id).addEventListener('change', (e) => { if (id === 'fDate') { if (e.target.value) loadBoard(e.target.value, true); return; } state.filters[{ fDate: 'date', fState: 'state', fFranchise: 'franchise', fEmployee: 'employee', fManager: 'manager' }[id]] = e.target.value; state.outlet.limit = PAGE; render(); });
    });
    $('roleChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-role]'); if (!b) return;
      state.filters.role = b.dataset.role; state.outlet.limit = PAGE; renderRoleChips(); render();
    });
    $('resetFilters').addEventListener('click', () => {
      state.filters = { date: '', state: '', franchise: '', employee: '', manager: '', role: '' };
      state.outlet = Object.assign(state.outlet, { q: '', visit: 'all', chips: new Set(), limit: PAGE });
      $('outletSearch').value = '';
      document.querySelectorAll('#visitSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.value === 'all'));
      document.querySelectorAll('#outletChips .chip').forEach((b) => b.classList.remove('is-active'));
      renderRoleChips(); render();
    });
    $('groupBy').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn'); if (!b) return;
      state.groupBy = b.dataset.value;
      document.querySelectorAll('#groupBy .seg-btn').forEach((x) => x.classList.toggle('is-active', x === b));
      if (state.groupBy !== 'employee' && ['role', 'manager'].includes(state.summarySort.key)) state.summarySort = { key: 'visited', dir: 'desc' };
      render();
    });
    $('summaryTable').addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (th) { const k = th.dataset.sort; state.summarySort = { key: k, dir: state.summarySort.key === k && state.summarySort.dir === 'desc' ? 'asc' : 'desc' }; render(); return; }
      const tr = e.target.closest('tbody tr[data-key]');
      if (tr && state.groupBy === 'employee') {
        state.filters.employee = state.filters.employee === tr.dataset.key ? '' : tr.dataset.key;
        state.outlet.limit = PAGE; render();
        if (state.filters.employee) document.querySelector('[aria-label="Outlet detail"]').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
    $('outletTable').addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]'); if (!th) return;
      const k = th.dataset.sort; state.outlet.sort = { key: k, dir: state.outlet.sort.key === k && state.outlet.sort.dir === 'desc' ? 'asc' : 'desc' }; renderOutletsOnly();
    });
    let searchTimer;
    $('outletSearch').addEventListener('input', (e) => { state.outlet.q = e.target.value; state.outlet.limit = PAGE; clearTimeout(searchTimer); searchTimer = setTimeout(renderOutletsOnly, 120); });
    $('visitSeg').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn'); if (!b) return;
      state.outlet.visit = b.dataset.value; state.outlet.limit = PAGE;
      document.querySelectorAll('#visitSeg .seg-btn').forEach((x) => x.classList.toggle('is-active', x === b)); renderOutletsOnly();
    });
    $('outletChips').addEventListener('click', (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      const k = b.dataset.chip;
      if (state.outlet.chips.has(k)) state.outlet.chips.delete(k); else state.outlet.chips.add(k);
      if (k === 'buying' && state.outlet.chips.has(k)) state.outlet.chips.delete('nonbuying');
      if (k === 'nonbuying' && state.outlet.chips.has(k)) state.outlet.chips.delete('buying');
      document.querySelectorAll('#outletChips .chip').forEach((x) => x.classList.toggle('is-active', state.outlet.chips.has(x.dataset.chip)));
      state.outlet.limit = PAGE; renderOutletsOnly();
    });
    $('showMore').addEventListener('click', () => { state.outlet.limit += PAGE; renderOutletsOnly(); });
    $('copySummary').addEventListener('click', () => copyText(T.summaryCsv(currentGroups, state.groupBy), 'Summary table'));
    $('exportSummary').addEventListener('click', () => {
      if (typeof XLSX === 'undefined') { toast('The Excel library did not load. Check your connection and reload the page.', true); return; }
      if (!currentGroups.length) { toast('Nothing to export — no rows match the current filters.', true); return; }
      const aoa = T.summaryAoa(currentGroups, state.groupBy);
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = aoa[0].map((_, i) => ({ wch: Math.min(36, Math.max(9, ...aoa.map((r) => String(r[i] == null ? '' : r[i]).length + 2))) }));
      ws['!freeze'] = { xSplit: 1, ySplit: 1 };
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Who visited what');
      const by = { employee: 'employee', manager: 'reporting line', franchise: 'franchise', state: 'state' }[state.groupBy] || state.groupBy;
      const name = `Who visited what - ${state.boardDate || 'all dates'} - by ${by}.xlsx`;
      XLSX.writeFile(wb, name);
      toast(`Exported ${currentGroups.length} rows to ${name}`);
    });
    $('copyOutlets').addEventListener('click', () => copyText(T.outletsCsv(currentOutletRows), `${currentOutletRows.length} outlet rows`));
    $('modalClose').addEventListener('click', () => { $('modal').hidden = true; });
    $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) $('modal').hidden = true; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('modal').hidden = true; });

    // drag & drop anywhere on the page
    let dragDepth = 0;
    document.addEventListener('dragenter', (e) => { if (isAdmin() && e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { dragDepth++; $('dropzone').hidden = false; } });
    document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dropzone').hidden = true; });
    document.addEventListener('dragover', (e) => { e.preventDefault(); });
    document.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('dropzone').hidden = true; if (isAdmin()) loadFile(e.dataTransfer.files && e.dataTransfer.files[0]); });

    // re-draw charts when the theme changes
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const redraw = () => { if (state.data) render(); };
    if (mq.addEventListener) mq.addEventListener('change', redraw); else if (mq.addListener) mq.addListener(redraw);
    new MutationObserver(redraw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  bind();
  bindSettings();
  bindTrends();
  bindPjp();
  start(); // sign in (or confirm the remembered sign-in), then load the board
})();
