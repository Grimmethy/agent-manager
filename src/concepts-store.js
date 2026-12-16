'use strict';

// Where the concept registry is kept (AC-208, rebased 2026-12-10): reading and writing concepts.json, separate from the concept logic in concepts.js.
// createJsonStore(pipelineDir) -> { filePath, load(), save(data) }. concepts.js takes an optional store with the same two methods, so its logic can be
// run against another store (tests, or a future one) without touching the file system. Locking stays in concepts.js (withConceptsLock).

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');

function conceptsPath(pipelineDir) {
  return path.join(pipelineDir, 'concepts.json');
}

// Mirrors apply-group-a.js's loadBrainDump: never let a missing/corrupt file break a caller -- an empty registry is always a safe fallback.
function createJsonStore(pipelineDir) {
  const filePath = conceptsPath(pipelineDir);
  return {
    filePath,
    load() {
      try {
        return JSON.parse(fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '{"concepts":[]}');
      } catch (err) {
        console.error(`[loadConcepts] ${filePath}: ${err.message} -- returning empty store`);
        return { concepts: [] };
      }
    },
    save(data) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeJsonAtomicSync(filePath, data);
    },
  };
}

module.exports = { conceptsPath, createJsonStore };
