'use strict';

// repo-examination-rows.js: reads the use/adapt GitHub rows from a prior-art.md body.
// Row format, as written by src/search/prior-art-writer.js formatRow:
//   - <name> <url> | label: <label> | license: <license> | stars: <n> | last commit: <date> | reason: <reason>
// Only the lines after the 'rows:' heading are considered.

const ROW_RE = /^- (.*?)\s*(\S+) \| label: (use|adapt|learn|ignore) \|/;
const GITHUB_URL_RE = /^https?:\/\/github\.com\/([^/\s]+)\/([^/?#\s]+?)(?:\.git)?\/?$/;

function readUseAdaptRows(priorArtText) {
  const lines = String(priorArtText || '').split('\n');
  const start = lines.findIndex((l) => l.trim() === 'rows:');
  if (start === -1) return [];
  const out = [];
  for (const line of lines.slice(start + 1)) {
    const m = ROW_RE.exec(line);
    if (!m) continue;
    const name = m[1];
    const url = m[2];
    const label = m[3];
    if (label !== 'use' && label !== 'adapt') continue;
    const g = GITHUB_URL_RE.exec(url);
    if (!g) continue;
    out.push({ owner: g[1], repo: g[2], name, url, label });
  }
  return out;
}

module.exports = { readUseAdaptRows };
