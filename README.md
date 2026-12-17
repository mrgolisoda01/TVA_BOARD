# Target vs Achieved Board

The board as a full web app: a Node.js server with its own database, and the page split into proper files.

## Start it

Needs Node.js 22.13 or newer.

```
npm install
npm start
```

Open http://localhost:3000. The first start prints the admin username and password (also saved in
`data/FIRST-LOGIN.txt`). Sign in, change the password in **Settings > Logins & access**, delete that file.

`npm test` starts a throw-away copy of the server and checks every feature end to end.

## What changed from the single index.html

| Before | Now |
|---|---|
| Excel read inside the browser tab (page froze) | The file is sent as-is with a progress %, and read on the server in a background thread |
| Whole file saved as one huge JSON request; if it failed the data was only "on this device" | One row per outlet in a database, saved in a single all-or-nothing step. It is either saved for everyone or nothing changed |
| Board showed only the newest upload, so earlier days disappeared | Every day is kept. Pick any day in the Date filter; uploading a day again replaces just that day |
| Trends downloaded every raw row | Trends are totalled on the server; only the results travel |
| PJP routes came from the one file on screen | PJP uses the latest status of every outlet over the last 45 days |
| A new outlet report replaced the old one | Months are merged, so last month's burn basis stays |
| Emails needed a separate Google Apps Script | The server sends them itself (see below) |
| Sign-in token kept in the page | HttpOnly cookie, hashed passwords, 5 wrong tries pause a login for a minute |

## Where the data lives

Everything is in the `data` folder: `tva.db` (the database) and `files/` (the last 120 original uploads, as a
safety copy). **Back up this folder.** To move the board to another computer, copy the folder.

## Email reports (optional)

Copy `.env.example` to `.env`, set `GMAIL_USER` and `GMAIL_APP_PASSWORD` (or the `SMTP_*` lines), restart.
Schedules are managed in **Settings > Mail automation**; times are Indian Standard Time.
The server must be running at the send time (a schedule still goes out up to 30 minutes late).

## Bringing over the old board's history (optional, once)

```
$env:OLD_USER="admin"; $env:OLD_PASS="old board password"; npm run import-old
```

Copies every saved day, PJP plans, schedules (paused) and the outlet report from the old Supabase board.
Logins are not copied. This script has not been run against the live old database yet — check the result.

## Putting it online

Any host that runs Node and has a **persistent disk** works (a VPS, Render with a Disk, Railway with a Volume).
Set `DATA_DIR` to the disk's folder and `ADMIN_PASSWORD` for the first login. Without a persistent disk the
database is erased on every restart or deploy — a free Render web service has no disk, so do not use one for this.

## Layout

```
server/   index.js (routes)  db.js (database)  auth.js (logins)  ingest.js + parse-worker.js (uploads)
          trends.js (trends, PJP roster)  mailer.js (email reports)  core.js (loads the shared logic)
public/   index.html  css/app.css  js/parse.js  metrics.js  charts.js  table.js  app.js
scripts/  import-from-supabase.js
test/     smoke.js  sample.json
```

`public/js/parse.js` and `metrics.js` are used by both the page and the server, so the numbers always agree.
