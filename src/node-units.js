'use strict';

// Renders the node systemd unit templates and reports how an installed copy differs.
// Uses only fs and path. Nothing here writes, connects anywhere, or runs a service command.

const fs = require('fs');
const path = require('path');

const PLACEHOLDER = /\{\{([A-Z0-9_]+)\}\}/g;
const ENVIRONMENT_PREFIX = 'Environment=';

// One { template, dest } pair per non-empty manifest line: "<template path> <destination>".
function parseManifest(manifestPath) {
  const text = fs.readFileSync(manifestPath, 'utf8');
  const pairs = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const parts = line.split(/\s+/);
    if (parts.length !== 2) {
      throw new Error(`${manifestPath}:${index + 1}: expected "<template> <destination>", got "${line}"`);
    }
    pairs.push({ template: parts[0], dest: parts[1] });
  });
  return pairs;
}

// Fills every {{NAME}} in each manifest template. Throws naming the placeholder and template when no value is given.
// Returns a Map of destination path to rendered text.
function renderUnits(templateDir, manifestPath, values) {
  const given = values || {};
  const out = new Map();
  for (const { template, dest } of parseManifest(manifestPath)) {
    const source = fs.readFileSync(path.join(templateDir, template), 'utf8');
    const text = source.replace(PLACEHOLDER, (whole, name) => {
      if (!Object.prototype.hasOwnProperty.call(given, name) || given[name] === undefined) {
        throw new Error(`template ${template} uses {{${name}}} but no value was given for ${name}`);
      }
      return String(given[name]);
    });
    out.set(dest, text);
  }
  return out;
}

// Key/value view of a unit file. A systemd Environment= line is keyed by the variable it sets.
// Other lines are keyed by their whole trimmed text with an empty value. Blank lines are skipped.
function keyedLines(text) {
  const map = new Map();
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line) continue;
    if (line.startsWith(ENVIRONMENT_PREFIX)) line = line.slice(ENVIRONMENT_PREFIX.length);
    const eq = line.indexOf('=');
    if (eq === -1) map.set(line, '');
    else map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return map;
}

// Every regular file under dir as a forward-slash path relative to base. A missing dir has no files.
function listFiles(dir, base = dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return files;
}

// Compares rendered files (a Map of file to text, or a plain object) with installedDir.
// Returns { entries, missing, extra }:
//   entries: { file, key, installed, rendered } for each key whose value differs (null when absent on that side)
//   missing: rendered files with no installed copy
//   extra:   installed files that are not rendered
function diffUnits(installedDir, rendered) {
  const pairs = rendered instanceof Map ? [...rendered] : Object.entries(rendered || {});
  const entries = [];
  const missing = [];
  const wanted = new Set();
  for (const [file, text] of pairs) {
    wanted.add(file);
    let installedText;
    try {
      installedText = fs.readFileSync(path.join(installedDir, file), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') {
        missing.push(file);
        continue;
      }
      throw e;
    }
    const have = keyedLines(installedText);
    const want = keyedLines(text);
    const keys = [...new Set([...have.keys(), ...want.keys()])].sort();
    for (const key of keys) {
      const installed = have.has(key) ? have.get(key) : null;
      const wantedValue = want.has(key) ? want.get(key) : null;
      if (installed !== wantedValue) entries.push({ file, key, installed, rendered: wantedValue });
    }
  }
  const extra = listFiles(installedDir).filter((file) => !wanted.has(file)).sort();
  return { entries, missing, extra };
}

module.exports = { renderUnits, diffUnits };
