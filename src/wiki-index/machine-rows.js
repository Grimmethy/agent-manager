'use strict';

// Rows for the system index, one per machine: a link to the machine page when the machine has pages, or "not indexed yet"
// with the date it last had pages. The last-pages map lives in machine-last-pages.json in the state folder, read and written
// through the JSON helpers in state.js. This module starts nothing by itself: callers run it when they render or record.

const fs = require('fs');
const path = require('path');
const { MACHINE_PAGE } = require('./machine-pages.js');
const { readJson, writeJson } = require('./state.js');

const FILE_NAME = 'machine-last-pages.json';

// A machine has pages when its entry is a non-empty list, or an object whose "pages" is a non-empty list.
function hasPages(entry) {
  if (Array.isArray(entry)) return entry.length > 0;
  return Boolean(entry && Array.isArray(entry.pages) && entry.pages.length > 0);
}

// machines: machine names, in the order the rows are wanted. pagesByMachine: { machine: pages }. lastPagesByMachine:
// { machine: ISO date }. now: the date used for a machine with no entry in lastPagesByMachine.
// -> one row per machine: { machine, kind: 'linked', href, text } or { machine, kind: 'not-indexed', text, since }.
function machineRows({ machines, pagesByMachine = {}, lastPagesByMachine = {}, now }) {
  return machines.map((machine) => {
    if (hasPages(pagesByMachine[machine])) {
      return { machine, kind: 'linked', href: MACHINE_PAGE, text: machine };
    }
    const since = lastPagesByMachine[machine] !== undefined ? lastPagesByMachine[machine] : now;
    return { machine, kind: 'not-indexed', text: 'not indexed yet', since };
  });
}

// -> { machine: ISO date } from stateDir, or {} when the file does not exist. A file that cannot be read or parsed throws,
// naming its path; it is never taken for empty.
function readLastPages(stateDir) {
  const file = path.join(stateDir, FILE_NAME);
  try {
    return readJson(file, {});
  } catch (e) {
    throw new Error(`${FILE_NAME} at ${file} cannot be read: ${e.message}`, { cause: e });
  }
}

// Writes the map to stateDir/machine-last-pages.json (through a temporary file, then a rename). On failure the temporary
// file is removed and the error is rethrown.
function writeLastPages(stateDir, map) {
  const file = path.join(stateDir, FILE_NAME);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeJson(file, map);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* no temporary file was left */ }
    throw e;
  }
}

module.exports = { machineRows, readLastPages, writeLastPages, FILE_NAME };
