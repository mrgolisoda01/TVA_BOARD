/* Copies the two browser libraries the page loads into public/vendor (kept in the repository so the host serves them
   like any other page file). Run after updating xlsx or chart.js:  npm run vendor */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILES = [['xlsx', 'dist', 'xlsx.full.min.js'], ['chart.js', 'dist', 'chart.umd.js']];

fs.mkdirSync(path.join(ROOT, 'public', 'vendor'), { recursive: true });
for (const parts of FILES) {
  const name = parts[parts.length - 1];
  fs.copyFileSync(path.join(ROOT, 'node_modules', ...parts), path.join(ROOT, 'public', 'vendor', name));
  console.log('copied', name);
}
