/* Vercel's way in: it looks for a file here that loads Express and hands back the app, and runs it as a function.
   The app itself is in server/app.js. To run the board on a computer use  npm start  (server/start.js). */
'use strict';

require('express');

module.exports = require('./server/app');
