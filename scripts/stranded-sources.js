'use strict';

// Prints the stranded task sources (src/stranded-sources.js) as a JSON array of rows, for GET /api/lanes/stranded-sources.
// Usage: node scripts/stranded-sources.js

const { readStrandedSources } = require('../src/stranded-sources.js');

console.log(JSON.stringify(readStrandedSources(), null, 2));
