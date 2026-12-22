/* Runs the board on this computer:  npm start  → http://localhost:3000
   (On Vercel this file is not used; index.js hands the app to Vercel instead.) */
'use strict';

const app = require('./app');
const store = require('./db');
const auth = require('./auth');
const mailer = require('./mailer');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || undefined; // unset: every address of this computer, IPv4 and IPv6 (so both localhost and 127.0.0.1 work)

async function main() {
  const first = await auth.ensureFirstAdmin();
  const server = app.listen(PORT, HOST, () => {
    console.log(`\nTarget vs Achieved Board is running:  http://localhost:${PORT}`);
    console.log(`Data is kept in the database, schema "${store.S}".`);
    if (first && first.password) {
      console.log('\n  First sign-in (shown only this once):');
      console.log(`    Username: ${first.username}\n    Password: ${first.password}`);
      console.log('  Change it in Settings > Logins & access.\n');
    } else if (first) console.log(`\n  Admin login "${first.username}" created with the password from ADMIN_PASSWORD.\n`);
  });
  server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use — set PORT to another number.` : e); process.exit(1); });

  const safely = (fn) => () => fn().catch((e) => console.error('Background check failed:', e.message));
  const timers = [setInterval(safely(mailer.tick), Number(process.env.MAIL_TICK_MS) || 60000), setInterval(safely(app.dailyJob), 6 * 3600000)];
  const stop = () => {
    timers.forEach(clearInterval);
    server.close(() => { store.close().catch(() => {}).then(() => process.exit(0)); });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
