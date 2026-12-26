'use strict';

// Friction reports: any role can report friction to the friction-handler. A report is filed, not answered: fileFriction returns where it
// went and gives the reporter nothing back. The routing comes from src/chain.json (via src/chain.js), so the table stays data.
// A report that names a role with no line in the table goes to the CEO (chain.noManager), and the store records that missing line when
// the next report arrives. The store is a local JSON file; report text never leaves this machine.

const fs = require('fs');
const path = require('path');
const { readChain, holderFor } = require('./chain.js');
const { defaultPipelineDir } = require('./question.js');

// The store sits in the queue/ folder of the pipeline dir. queue/ is git-ignored for every project; the checkout root is not.
function defaultStoreFile(env = process.env) {
  return path.join(defaultPipelineDir(env), 'queue', 'friction-reports', 'friction-reports.json');
}

const STORE_FILE = defaultStoreFile();

function readStore(file) {
  if (!fs.existsSync(file)) return { reports: [], missingLines: [] };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Write to a temp file, then rename, so a failed write never leaves a half-written store. Errors are thrown, not swallowed.
function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
}

function hasLine(chain, role) {
  return Object.prototype.hasOwnProperty.call(chain.managers, role) || role === chain.top;
}

function fileFriction({ role, entry, text } = {}, { storeFile = defaultStoreFile(), chainFile } = {}) {
  const id = typeof role === 'string' ? role.trim() : '';
  if (!id) throw new Error('friction: a role is required');
  const chain = readChain(chainFile);
  const store = readStore(storeFile);

  // Record missing lines seen in earlier reports (the next report is when the store notices them).
  for (const earlier of store.reports) {
    if (!hasLine(chain, earlier.role) && !store.missingLines.some((m) => m.role === earlier.role)) {
      store.missingLines.push({ role: earlier.role, noticedAt: new Date().toISOString() });
    }
  }

  const missingLine = !hasLine(chain, id);
  const slug = typeof entry === 'string' ? entry.trim() : '';
  const holder = missingLine ? chain.noManager : holderFor(id, slug, chain);
  store.reports.push({
    role: id,
    entry: slug || null,
    text: String(text == null ? '' : text),
    holder,
    missingLine,
    at: new Date().toISOString(),
  });
  writeStore(storeFile, store);
  return { filed: true, holder, missingLine };
}

module.exports = { STORE_FILE, defaultStoreFile, fileFriction, readStore };
