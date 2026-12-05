'use strict';

// prior-art-writer.js: writes a prior-art.md summary file from search results.
//
// Composes a markdown file with a header line (date + overall status), a queries
// block listing every source searched, and a rows block with one bullet per result
// row. The overall status is 'failed' if any source failed, 'nothing-found' if every
// source is done but produced zero rows, and 'done' otherwise.
//
// The file is written atomically to <featuresRoot>/<slug>/prior-art.md under a
// freshly-created directory tree. No adopt-pending file or directory is ever
// referenced by this module.

const fs = require('fs');
const path = require('path');
const { writeAtomicSync } = require('../atomic-write.js');

const DEFAULT_LABEL = 'learn';
const DEFAULT_REASON = 'unreviewed';

function computeStatus(results) {
  const sources = Object.keys(results);
  if (sources.length === 0) return 'nothing-found';
  let hasFailure = false;
  let totalRows = 0;
  for (const src of sources) {
    const r = results[src];
    if (r.status === 'failed') hasFailure = true;
    if (r.rows && r.rows.length) totalRows += r.rows.length;
  }
  if (hasFailure) return 'failed';
  if (totalRows === 0) return 'nothing-found';
  return 'done';
}

function formatRow(row) {
  const name = row.name || '';
  const url = row.url || '';
  const label = row.label !== undefined ? row.label : DEFAULT_LABEL;
  const license = row.license !== undefined ? row.license : '';
  const stars = row.stars !== undefined ? row.stars : '';
  const lastCommit = row.lastCommit !== undefined ? row.lastCommit : '';
  const reason = row.reason !== undefined ? row.reason : DEFAULT_REASON;
  return `- ${name} ${url} | label: ${label} | license: ${license} | stars: ${stars} | last commit: ${lastCommit} | reason: ${reason}`;
}

function buildContent(isoDate, status, queries, results) {
  const lines = [];
  lines.push(`searched: ${isoDate} status: ${status}`);
  lines.push('');
  lines.push('queries:');
  for (const q of queries) {
    lines.push(`- ${q.source}`);
  }
  lines.push('');
  lines.push('rows:');
  const sources = Object.keys(results);
  for (const src of sources) {
    const r = results[src];
    if (!r.rows) continue;
    for (const row of r.rows) {
      lines.push(formatRow(row));
    }
  }
  return lines.join('\n') + '\n';
}

function writePriorArt({ featuresRoot, slug, isoDate, queries, results }) {
  const dir = path.join(featuresRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  const status = computeStatus(results);
  const content = buildContent(isoDate, status, queries, results);
  const file = path.join(dir, 'prior-art.md');
  writeAtomicSync(file, content);
  return { file, status };
}

module.exports = { writePriorArt };
