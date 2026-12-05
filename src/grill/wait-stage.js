'use strict';

// Grill stage 3 (FF-2): wait - no timer, stage ends, owner's answer is the event.
// The wait stage doesn't do anything itself; it just signals that the grill run is complete
// and waiting for the owner to provide answers. The caller (panel integration) should set up
// an event listener or callback for when answers arrive, then trigger the record stage.

const fs = require('node:fs');
const path = require('node:path');

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

// opts: { slug, featuresRoot, onAnswers(answers) -> Promise<void> }
// onAnswers is called when the owner provides answers. It should parse and pass to record stage.
// Returns a promise that resolves when the stage is complete (answers received).
async function runWaitStage(opts = {}) {
  const { slug, featuresRoot, onAnswers } = opts;
  if (typeof slug !== 'string' || !slug || path.basename(slug) !== slug) {
    throw new Error('grill wait: a plain feature slug is required');
  }
  if (!featuresRoot) throw new Error('grill wait: featuresRoot is required');
  if (typeof onAnswers !== 'function') {
    throw new Error('grill wait: an onAnswers callback is required (the event that starts record)');
  }

  // The wait stage itself does nothing but signal completion.
  // The caller is responsible for setting up the event listener.
  // This function returns immediately - the grill run is "waiting" for the owner.

  return { status: 'waiting', slug };
}

module.exports = { runWaitStage };
