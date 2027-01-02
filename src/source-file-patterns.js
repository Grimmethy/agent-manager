'use strict';

// Single definition of the source-file extension set the review checks use: JavaScript
// (.js, .mjs, .cjs) and Python (.py). Edit it here only; review-inert.js and
// review-skip-paths.js both require it.

const SOURCE_RE = /\.(?:[cm]?js|py)$/;

function isSourceFile(file) { return SOURCE_RE.test(String(file || '')); }

module.exports = { SOURCE_RE, isSourceFile };
