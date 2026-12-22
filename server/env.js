/* Reads the local ".env" file once (on Vercel the settings come from the project's Environment Variables instead). */
'use strict';

const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', '.env');
try { if (fs.existsSync(file)) process.loadEnvFile(file); } catch (e) { console.error('Could not read .env:', e.message); }
