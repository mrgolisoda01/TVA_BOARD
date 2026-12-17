/* The board's own logic (Excel parsing, derived fields, aggregation, table columns) is the same code the page runs:
   the modules in public/js attach themselves to the global object, so the server and the browser can never disagree. */
'use strict';

const XLSX = require('xlsx');
globalThis.XLSX = XLSX;
require('../public/js/parse.js');
require('../public/js/metrics.js');
require('../public/js/table.js');

module.exports = { XLSX, P: globalThis.TVAParse, M: globalThis.TVAMetrics, T: globalThis.TVATable };
