# Target vs Achieved Board

The board as a web app: the page, a small Node.js (Express) server for its requests, and a Supabase (Postgres)
database. It is built to run on **Vercel**: nothing is kept on the server's disk or in its memory, so the data
survives every restart and deploy.

## Where the data lives

Everything is in the Supabase project **tva_board**, in the schema `tva` (the old board's `public.tva_*` tables are
left alone). One row per day in `tva.days` holds that day's visits, compressed. Supabase keeps the backups.

## Putting it online (Vercel)

1. Import this repository at vercel.com/new (or run `npx vercel` here). No build settings are needed — Vercel finds
   the Express app in `index.js` and serves `public/` itself.
2. In **Project > Settings > Environment Variables** add `DATABASE_URL` and `CRON_SECRET` (see `.env.example`), and
   `GMAIL_USER` / `GMAIL_APP_PASSWORD` if email reports are wanted. Redeploy after changing them.
3. `vercel.json` pins the function to Mumbai (next to the database) and sets the once-a-day job.

Every push to `main` then deploys by itself.

## Run it on this computer

Needs Node.js 22 or newer and a `.env` file with `DATABASE_URL` (copy `.env.example`).

```
npm install
npm run setup-db     # once: makes the tables and the first admin login (prints its password)
npm start            # http://localhost:3000
```

`npm test` runs every feature end to end against a throw-away copy of the tables (schema `tva_test`).

## What is different from the version that ran on a server with a disk

| Before | Now |
|---|---|
| SQLite file and uploaded files in a `data` folder | Supabase Postgres; no files on the server |
| The whole Excel file sent in one request (up to 150 MB) | Sent in 3 MB pieces, read and saved when the last piece is in (up to 40 MB). Still all-or-nothing |
| A copy of the last 120 original files kept | Originals are not kept — only the rows read from them |
| Schedules checked every 30 seconds by an always-on server | Checked while someone has the board open, and once a day by Vercel (see below) |
| "Send now" queued for the next check | "Send now" sends straight away |

## Email reports (optional)

Set `GMAIL_USER` and `GMAIL_APP_PASSWORD` (or the `SMTP_*` settings). Schedules are managed in
**Settings > Mail automation**; times are Indian Standard Time.

Vercel has no always-running server, so a schedule goes out the first time one of these happens at or after its time:

- someone signed in is using the board (checked about once a minute), or
- the once-a-day job in `vercel.json` runs (`30 15 * * *` UTC = between 9 and 10 pm IST).

Each schedule is sent at most once a day. For exact times with nobody on the board, either move to Vercel Pro and
change the job's schedule to every few minutes (e.g. `*/5 * * * *`), or point any free scheduler at
`GET /api/cron/daily` with the header `Authorization: Bearer <CRON_SECRET>`.

## Bringing over the old board's history (optional, once)

```
$env:OLD_USER="admin"; $env:OLD_PASS="old board password"; npm run import-old
```

Copies every saved day, PJP plans, schedules (paused) and the outlet report from the old single-page board.
Logins are not copied. This script has not been run against the live old data yet — check the result.

## Layout

```
index.js  Vercel's entry (hands over server/app.js)        vercel.json  region, daily job, security headers
server/   app.js (routes)  start.js (local run)  db.js (database)  schema.js (tables)  auth.js (logins)
          ingest.js (uploads)  trends.js (trends, PJP roster)  mailer.js (email reports)  core.js (shared logic)
public/   index.html  css/app.css  js/parse.js  metrics.js  charts.js  table.js  app.js  vendor/ (xlsx, chart.js)
scripts/  setup-db.js  import-from-supabase.js  copy-vendor.js
test/     smoke.js  sample.json
```

`public/js/parse.js` and `metrics.js` are used by both the page and the server, so the numbers always agree.
