'use strict';

// read-use-adapt-rows.js: parses the prior-art.md file written by writePriorArt
// and returns an array of row objects. Each row has: name, url, label, license,
// stars, lastCommit, reason.
//
// The file format (from formatRow in prior-art-writer.js):
//   - ${name} ${url} | label: ${label} | license: ${license} | stars: ${stars} | last commit: ${lastCommit} | reason: ${reason}

const fs = require('fs');
const path = require('path');

function parseRow(line) {
  // Match: - ${name} ${url} | label: ${label} | license: ${license} | stars: ${stars} | last commit: ${lastCommit} | reason: ${reason}
  const match = line.match(/^-\s+(.+?)\s+(https?:\/\/\S+)\s+\|\s+label:\s*(.+?)\s*\|\s+license:\s*(.+?)\s*\|\s+stars:\s*(.+?)\s*\|\s+last commit:\s*(.+?)\s*\|\s+reason:\s*(.+?)$/);
  if (!match) return null;
  return {
    name: match[1].trim(),
    url: match[2].trim(),
    label: match[3].trim(),
    license: match[4].trim(),
    stars: match[5].trim(),
    lastCommit: match[6].trim(),
    reason: match[7].trim(),
  };
}

function readUseAdaptRows(filePath) {
  if (!filePath) return [];
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const lines = content.split('\n');
  const rows = [];
  for (const line of lines) {
    if (line.startsWith('- ')) {
      const row = parseRow(line);
      if (row) rows.push(row);
    }
  }
  return rows;
}

module.exports = { readUseAdaptRows, parseRow };
