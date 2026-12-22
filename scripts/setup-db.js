/* One-time (safe to repeat): makes the board's tables in the database and, if there is no login yet, the first admin.
   Needs DATABASE_URL in .env.   Run:  npm run setup-db */
'use strict';

const store = require('../server/db');
const { ddl } = require('../server/schema');
const auth = require('../server/auth');

(async () => {
  await store.pool.query(ddl(store.S));
  console.log(`Tables are ready in schema "${store.S}".`);
  const first = await auth.ensureFirstAdmin();
  if (!first) console.log('A login already exists — none was added.');
  else if (first.password) console.log(`\nFirst sign-in (shown only this once):\n  Username: ${first.username}\n  Password: ${first.password}\nChange it in Settings > Logins & access.`);
  else console.log(`Admin login "${first.username}" created with the password from ADMIN_PASSWORD.`);
})().catch((e) => { console.error('Setup failed:', e.message); process.exitCode = 1; }).finally(() => store.close());
