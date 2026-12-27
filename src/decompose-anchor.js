'use strict';

// decompose-anchor.js -- pure anchor helpers for decompose citations.
// No file I/O, timers or model calls.

function extractAnchors(text) {
  if (typeof text !== 'string') throw new TypeError('extractAnchors: text must be a string');
  const found = [];
  const re = /`([^`\n]+)`|"([^"\n]+)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1] !== undefined ? m[1] : m[2];
    const value = raw.trim();
    if (value && !found.includes(value)) found.push(value);
  }
  return found;
}

function relocateTarget(fileText, anchors) {
  if (typeof fileText !== 'string') throw new TypeError('relocateTarget: fileText must be a string');
  if (!Array.isArray(anchors)) throw new TypeError('relocateTarget: anchors must be an array');
  const usable = anchors.filter((a) => typeof a === 'string' && a.length > 0);
  if (usable.length === 0) return null;
  const lines = fileText.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '');
    for (const anchor of usable) {
      if (line.includes(anchor)) return { line: i + 1, anchor };
    }
  }
  return null;
}

module.exports = { extractAnchors, relocateTarget };
