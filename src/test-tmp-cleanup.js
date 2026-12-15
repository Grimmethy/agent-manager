'use strict';

// test-tmp-cleanup.js -- a test file that creates temp folders with fs.mkdtempSync / fs.promises.mkdtemp leaves them behind when it never removes them
// (2026-12-14: 20,000 in /tmp and 10,000 in the work tmp folder, each `node --test <file>` run adding more; systemd-tmpfiles sat in disk wait walking them).
// `require('./test-tmp-cleanup')` at the top of a test file records every folder that file's process makes with mkdtemp and removes them when the process
// ends (normal end, uncaught error, SIGINT/SIGTERM). `npm test` already runs under scripts/with-test-tmp.js (RAM tmp, removed as a whole); this covers the
// direct runs (`node --test src/foo.test.js`) that the lanes, the verifier and people use.
// It removes only what the process itself made: a folder is recorded at creation, never found by name afterwards.

const fs = require('node:fs');

const made = new Set();
let installed = false;

function removeAll(rm = fs.rmSync) {
  const failed = [];
  for (const dir of made) {
    try { rm(dir, { recursive: true, force: true }); made.delete(dir); } catch (e) { failed.push(`${dir}: ${e && e.message ? e.message : e}`); }
  }
  // A folder that could not be removed is told to stderr: silence would hide the leak this file exists to stop.
  if (failed.length) process.stderr.write(`test-tmp-cleanup: could not remove ${failed.length} folder(s):\n${failed.join('\n')}\n`);
  return failed;
}

function install() {
  if (installed) return;
  installed = true;
  const sync = fs.mkdtempSync;
  fs.mkdtempSync = function mkdtempSync(...args) { const d = sync.apply(this, args); made.add(d); return d; };
  const promised = fs.promises.mkdtemp;
  fs.promises.mkdtemp = async function mkdtemp(...args) { const d = await promised.apply(this, args); made.add(d); return d; };
  // An ES-module test file that imports { mkdtempSync } by name gets the bindings the builtin has when it links: bring them up to the patched functions.
  require('node:module').syncBuiltinESMExports();
  process.on('exit', () => { removeAll(); });
  // A signal ends the process without 'exit' unless a handler exits it: exit with the conventional code, which runs the 'exit' handler above.
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, () => { process.exit(code); });
  }
}

install();

module.exports = { removeAll, made, install };
