/* Mail automation: schedules in Indian Standard Time.
   Each email carries the "Who visited what" table, the outlets each employee visited, and an Excel copy.
   There is no always-running server to watch the clock, so due schedules are sent when tick() is called: by the
   daily job (see vercel.json) and whenever someone is using the board. A schedule goes out once per day, the first
   time tick() runs at or after its time. "Send now" sends straight away.
   Sending needs a mail account: GMAIL_USER + GMAIL_APP_PASSWORD, or SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS. */
'use strict';

const nodemailer = require('nodemailer');
const store = require('./db');
const { S, json, now } = store;
const { XLSX, P, M, T } = require('./core');
const { HttpError } = require('./auth');
const { ensureReference } = require('./trends');

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function transportConfig() {
  const e = process.env;
  if (e.SMTP_TEST === 'json') return { account: 'test@example.com', options: { jsonTransport: true } };
  if (e.GMAIL_USER && e.GMAIL_APP_PASSWORD) return { account: e.GMAIL_USER, options: { service: 'gmail', auth: { user: e.GMAIL_USER, pass: e.GMAIL_APP_PASSWORD.replace(/\s+/g, '') } } };
  if (e.SMTP_HOST) {
    const port = Number(e.SMTP_PORT) || 587;
    return { account: e.MAIL_FROM || e.SMTP_USER || e.SMTP_HOST, options: { host: e.SMTP_HOST, port, secure: port === 465, auth: e.SMTP_USER ? { user: e.SMTP_USER, pass: e.SMTP_PASS || '' } : undefined } };
  }
  return null;
}

function istNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const prev = new Date(Date.UTC(+p.year, +p.month - 1, +p.day) - 86400000);
  const two = (n) => String(n).padStart(2, '0');
  return { date: `${p.day}-${p.month}-${p.year}`, previous: `${two(prev.getUTCDate())}-${two(prev.getUTCMonth() + 1)}-${prev.getUTCFullYear()}`, minutes: +p.hour * 60 + +p.minute };
}
const minutesOf = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };

// ---- schedules ----
const getOne = (id) => store.one(`SELECT * FROM ${S}.mail_schedules WHERE id = $1`, [Number(id) || 0]);
const shape = (s) => ({ id: s.id, name: s.name, send_time: s.send_time, report_day: s.report_day, recipients: json(s.recipients, []), active: !!s.active, send_now: false, last_status: s.last_status, last_sent_at: s.last_sent_at });
const listSchedules = async () => (await store.all(`SELECT * FROM ${S}.mail_schedules ORDER BY send_time, id`)).map(shape);

function clean(input, base) {
  const out = Object.assign({}, base);
  if (input.name !== undefined) out.name = String(input.name || '').trim().slice(0, 80);
  if (input.send_time !== undefined) out.send_time = String(input.send_time || '').slice(0, 5);
  if (input.report_day !== undefined) out.report_day = input.report_day === 'previous' ? 'previous' : 'today';
  if (input.recipients !== undefined) out.recipients = [...new Set((Array.isArray(input.recipients) ? input.recipients : []).map((r) => String(r).trim().toLowerCase()).filter(Boolean))];
  if (input.active !== undefined) out.active = !!input.active;
  if (!out.name) throw new HttpError(400, 'Give the schedule a name.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(out.send_time)) throw new HttpError(400, 'Pick a send time.');
  const bad = out.recipients.filter((r) => !EMAIL_RE.test(r));
  if (bad.length) throw new HttpError(400, 'Check these addresses: ' + bad.join(', '));
  if (out.recipients.length > 100) throw new HttpError(400, 'A schedule can have at most 100 recipients.');
  return out;
}
// A schedule whose time has already gone by today starts tomorrow, rather than firing the moment it is saved.
const startsTomorrow = (sendTime, t) => (t.minutes >= minutesOf(sendTime) ? t.date : null);

async function createSchedule(input) {
  const s = clean(input || {}, { name: '', send_time: '', report_day: 'today', recipients: [], active: true });
  const row = await store.one(`INSERT INTO ${S}.mail_schedules (name, send_time, report_day, recipients, active, last_run_date) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [s.name, s.send_time, s.report_day, JSON.stringify(s.recipients), s.active, startsTomorrow(s.send_time, istNow())]);
  return shape(row);
}
async function updateSchedule(id, input) {
  const cur = await getOne(id);
  if (!cur) throw new HttpError(404, 'That schedule no longer exists.');
  input = input || {};
  const s = clean(input, shape(cur));
  if (input.send_now && !s.recipients.length) throw new HttpError(400, 'Add at least one recipient first.');
  const t = istNow(), rescheduled = s.send_time !== cur.send_time || (s.active && !cur.active);
  const lastRun = rescheduled ? startsTomorrow(s.send_time, t) : cur.last_run_date; // a new, later time may still run today
  let row = await store.one(`UPDATE ${S}.mail_schedules SET name = $1, send_time = $2, report_day = $3, recipients = $4, active = $5, last_run_date = $6 WHERE id = $7 RETURNING *`,
    [s.name, s.send_time, s.report_day, JSON.stringify(s.recipients), s.active, lastRun, cur.id]);
  if (input.send_now) { // "Send now" goes out at once and does not use up the daily run
    const r = await send(row, t);
    row = await store.one(`UPDATE ${S}.mail_schedules SET last_status = $1, last_sent_at = COALESCE($2, last_sent_at) WHERE id = $3 RETURNING *`, [r.status, r.sentAt || null, cur.id]) || row;
  }
  return shape(row);
}
async function removeSchedule(id) { await store.run(`DELETE FROM ${S}.mail_schedules WHERE id = $1`, [Number(id) || 0]); return { ok: true }; }

// ---- the report ----
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function niceDate(date) {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(date);
  return m ? new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : date;
}

async function buildReport(date) {
  await ensureReference();
  const rows = P.finalize(await store.visitsFor(date));
  if (!rows.length) return null;
  const f = M.fmt, agg = M.aggregate(rows);
  const groups = M.groupRows(rows, 'employee').sort((a, b) => b.agg.visited - a.agg.visited || a.label.localeCompare(b.label));
  const boardUrl = await store.getSetting('board_url') || '';
  const td = 'padding:6px 9px;border-bottom:1px solid #e6e2d8;', num = td + 'text-align:right;white-space:nowrap;';
  const th = 'padding:7px 9px;text-align:left;background:#f3efe6;border-bottom:2px solid #d8d2c4;font-size:12px;';
  const ratio = (a, b) => (b ? `${f.int(a)} / ${f.int(b)} <span style="color:#777">(${f.pct(a / b)})</span>` : '—');
  const tile = (label, value) => `<td style="padding:10px 14px;border:1px solid #e6e2d8;background:#fbf9f4"><div style="font-size:11px;color:#777;text-transform:uppercase;letter-spacing:.04em">${label}</div><div style="font-size:17px;font-weight:700;margin-top:3px">${value}</div></td>`;
  const line = (g, bold) => `<tr${bold ? ' style="font-weight:700;background:#f8f5ee"' : ''}><td style="${td}">${esc(g.label)}${g.sub ? `<br><span style="color:#888;font-size:11px">${esc(g.sub)}</span>` : ''}</td><td style="${td}">${esc(g.roleLabel || '')}</td>` +
    `<td style="${num}">${ratio(g.agg.visited, g.agg.outlets)}</td><td style="${num}">${ratio(g.agg.buying.visited, g.agg.buying.total)}</td><td style="${num}">${ratio(g.agg.nonBuying.visited, g.agg.nonBuying.total)}</td>` +
    `<td style="${num}">${ratio(g.agg.visi.visited, g.agg.visi.total)}</td><td style="${num}">${f.int(g.agg.ordersReceived)}</td><td style="${num}">${f.num(g.agg.achieved)} / ${f.num(g.agg.target)}</td>` +
    `<td style="${num}">${f.inr(g.agg.orderValue)}</td><td style="${num}">${f.inr(g.agg.invoiceValue)}</td><td style="${num}">${f.inr(g.agg.collection)}</td></tr>`;
  const visitedBlocks = groups.filter((g) => g.agg.visited > 0).map((g) => {
    const seen = g.rows.filter((r) => r.visited), show = seen.slice(0, 40);
    return `<p style="margin:10px 0 2px"><b>${esc(g.label)}</b> <span style="color:#777">— ${seen.length} visited, ${g.agg.ordersReceived} order${g.agg.ordersReceived === 1 ? '' : 's'}</span></p>` +
      `<p style="margin:0;color:#444;line-height:1.5">${show.map((r) => esc(r.outlet) + (r.orderReceived ? ` <span style="color:#1d7a46">(order ${f.inr(r.orderValue)})</span>` : '')).join(' · ')}${seen.length > show.length ? ` · <i>+${seen.length - show.length} more in the Excel copy</i>` : ''}</p>`;
  }).join('');
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:13px;color:#222;max-width:1100px">
<h2 style="margin:0 0 4px">Target vs Achieved — ${esc(niceDate(date))}</h2>
<p style="margin:0 0 14px;color:#666">${f.int(agg.outlets)} outlets · ${groups.length} employees · ${new Set(rows.map((r) => r.state)).size} states</p>
<table style="border-collapse:collapse;margin-bottom:16px"><tr>${tile('Outlets visited', ratio(agg.visited, agg.outlets))}${tile('Buying visited', ratio(agg.buying.visited, agg.buying.total))}${tile('Orders', f.int(agg.ordersReceived))}${tile('Crates', `${f.num(agg.achieved)} / ${f.num(agg.target)}`)}</tr>
<tr>${tile('Order value', f.inr(agg.orderValue))}${tile('Invoice value', f.inr(agg.invoiceValue))}${tile('Collection', f.inr(agg.collection))}${tile('Burn (buying outlets missed)', `${f.inr(agg.burn)} <span style="font-size:12px;font-weight:400;color:#777">${f.int(agg.missedBuying)} outlets</span>`)}</tr></table>
<h3 style="margin:0 0 6px">Who visited what</h3>
<table style="border-collapse:collapse;width:100%;font-size:12.5px"><tr>${['Name', 'Role', 'Visited', 'Buying visited', 'Non-buying visited', 'Visicooler visited', 'Orders', 'Achieved / target', 'Order value', 'Invoice value', 'Collection'].map((h, i) => `<th style="${th}${i > 1 ? 'text-align:right;' : ''}">${h}</th>`).join('')}</tr>
${groups.map((g) => line(g, false)).join('\n')}
${line({ label: 'All rows', sub: `${groups.length} employees`, roleLabel: '', agg }, true)}</table>
<h3 style="margin:18px 0 2px">Outlets visited</h3>
${visitedBlocks || '<p style="color:#777">No outlet was visited.</p>'}
<p style="margin-top:18px;color:#777">The attached Excel file has the full table and every outlet.${boardUrl ? ` Open the live board: <a href="${esc(boardUrl)}">${esc(boardUrl)}</a>` : ''}</p>
</div>`;

  const wb = XLSX.utils.book_new();
  const add = (name, aoa) => { const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = aoa[0].map((_, i) => ({ wch: Math.min(40, Math.max(9, ...aoa.slice(0, 300).map((r) => String(r[i] == null ? '' : r[i]).length + 2))) })); XLSX.utils.book_append_sheet(wb, ws, name); };
  add('Who visited what', T.summaryAoa(groups, 'employee'));
  add('Outlets', [['Date', 'State', 'Franchise', 'Route', 'Route code', 'Outlet', 'Outlet ID', 'Employee', 'Reporting to', 'Beat Pulse', 'Type', 'Visicooler', 'Key outlet', 'Activity status', 'Visited', 'Order received', 'Duration (min)', 'Target (crates)', 'Achieved (crates)', 'Target tag', 'Sales order value', 'Sales invoice value', 'Cash collection']]
    .concat(rows.map((r) => [r.date, r.state, r.franchise, r.route, r.routeCode, r.outlet, r.outletId, r.employee, r.manager, r.pulse, r.buying, r.isVisicooler ? 'Yes' : 'No', r.keyOutlet, r.activity,
      r.visited ? 'Yes' : 'No', r.orderReceived ? 'Yes' : 'No', r.durationMin === null ? '' : Math.round(r.durationMin * 10) / 10, r.hasTarget ? r.target : '', r.achieved || 0, r.targetTag, r.orderValue, r.invoiceValue, r.collection])));
  return {
    subject: `Target vs Achieved — ${date} — ${f.int(agg.visited)}/${f.int(agg.outlets)} outlets visited (${f.pct(agg.coverage)})`,
    html,
    attachments: [{ filename: `Target vs Achieved ${date}.xlsx`, content: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) }],
  };
}

// ---- sending ----
async function countSent(n) {
  const today = istNow().date, c = json(await store.getSetting('mail_counter'), null) || {};
  const next = { date: today, count: (c.date === today ? c.count || 0 : 0) + n };
  if (n) await store.setSetting('mail_counter', JSON.stringify(next));
  return next.count;
}

async function send(schedule, t) {
  const cfg = transportConfig();
  if (!cfg) return { status: 'Error — email sending is not set up on the server' };
  const date = schedule.report_day === 'previous' ? t.previous : t.date;
  const recipients = json(schedule.recipients, []);
  if (!recipients.length) return { status: 'Skipped — no recipients' };
  try {
    const report = await buildReport(date);
    if (!report) return { status: `Skipped — no data for ${date}` };
    await nodemailer.createTransport(cfg.options).sendMail({ from: process.env.MAIL_FROM || cfg.account, to: recipients, subject: report.subject, html: report.html, attachments: report.attachments });
    await countSent(recipients.length);
    await store.setSetting('mail_last_error', '');
    return { status: `Sent — ${date} · ${recipients.length} recipient${recipients.length === 1 ? '' : 's'}`, sentAt: now() };
  } catch (e) {
    const message = String(e.message || e).slice(0, 200);
    console.error(`Mail "${schedule.name}" failed:`, message);
    await store.setSetting('mail_last_error', message).catch(() => {});
    return { status: 'Error — ' + message };
  }
}

// Sends every schedule that is due. Safe to call often and from several places at once: a schedule is claimed for
// the day in the database before it is sent, so it never goes out twice.
async function tick() {
  const t = istNow();
  let sent = 0;
  for (const s of await store.all(`SELECT * FROM ${S}.mail_schedules WHERE active AND last_run_date IS DISTINCT FROM $1 ORDER BY send_time, id`, [t.date])) {
    if (t.minutes < minutesOf(s.send_time) || !json(s.recipients, []).length) continue;
    const claimed = await store.one(`UPDATE ${S}.mail_schedules SET last_run_date = $1 WHERE id = $2 AND last_run_date IS DISTINCT FROM $1 RETURNING id`, [t.date, s.id]);
    if (!claimed) continue;
    const r = await send(s, t);
    await store.run(`UPDATE ${S}.mail_schedules SET last_status = $1, last_sent_at = COALESCE($2, last_sent_at) WHERE id = $3`, [r.status, r.sentAt || null, s.id]);
    sent += 1;
  }
  return sent;
}

async function status() {
  const cfg = transportConfig();
  return { configured: !!cfg, account: cfg ? cfg.account : '', sentToday: await countSent(0), lastError: await store.getSetting('mail_last_error') || '', latestUpload: await store.latestUpload() };
}

module.exports = { listSchedules, createSchedule, updateSchedule, removeSchedule, status, tick, buildReport };
