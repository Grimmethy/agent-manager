'use strict';

// Extract WANTED points and ACCEPTANCE lines from task text.
// Parses sections marked with WANTED: or ACCEPTANCE: headers,
// extracting numbered points (1., 2., etc.) and bullet variants (-, *, •).
//
// Returns: { wanted: [{index, text}], acceptance: [{text}] }

const BULLET_RE = /^\s*(?:[-*•]\s+|\d+[.)]\s+)/;
const SECTION_RE = /^\s*(WANTED|ACCEPTANCE)\s*:\s*$/i;

function extractSection(text, header) {
  const re = new RegExp(`^\\s*${header}\\s*:\\s*$`, 'im');
  const m = text.match(re);
  if (!m) return [];
  
  const rest = text.slice(m.index + m[0].length).split('\n');
  const out = [];
  let idx = 0;
  
  for (const line of rest) {
    if (!line.trim()) {
      if (out.length) break;
      else continue;
    }
    const b = line.match(BULLET_RE);
    if (!b) {
      if (out.length) break;
      else continue;
    }
    const content = line.replace(BULLET_RE, '').trim();
    if (!content) continue;
    
    if (header === 'WANTED') {
      idx++;
      out.push({ index: idx, text: content });
    } else {
      out.push({ text: content });
    }
  }
  
  return out;
}

function extractTaskPoints(taskText) {
  const text = String(taskText || '');
  return {
    wanted: extractSection(text, 'WANTED'),
    acceptance: extractSection(text, 'ACCEPTANCE')
  };
}

module.exports = { extractTaskPoints };
