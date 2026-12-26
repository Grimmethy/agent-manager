'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Asserts that a confirmed debrief's NOW WHAT item is filed as an adhoc task under
// queue/adhoc/ (routeNowWhatItem), not into the brain-dump side-findings inbox.
//
// Run: node --test src/now-what-route.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { applyDebriefReport } = require('./apply-group-a.js');

const DEBRIEF_REPORT = [
  'WHAT',
  '15 observability_review tasks shipped this window, each a single-file catch-block verdict.',
  '',
  'SO WHAT',
  'Every accepted draft cited a real file:line from the harness scan.',
  '',
  'SURVIVORSHIP-BIAS CHECK',
  'The one still-stuck contrast task also had a real file:line cite.',
  '',
  'NOW WHAT',
  '1. Cap the enclosing-function window fed to the model. -- Files: src/maintenance/observability-review.js. Why: the stuck task\'s function was 4x longer than any window task\'s.',
].join('\n');

test('applyDebriefReport: confirmed NOW WHAT item lands in queue/adhoc/, not queue/side-findings-inbox/', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'now-what-route-test-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  const prev = process.env.AGENT_MANAGER_PIPELINE_DIR;
  const prevRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  delete require.cache[require.resolve('./config.js')];
  try {
    const task = { id: 't', title: 'Pipeline debrief: x', debriefReportConfirmedAt: 'now', promptContext: { taskIds: ['d1'] } };
    const r = applyDebriefReport({ implementResponse: DEBRIEF_REPORT, task });

    const adhocDir = path.join(dir, 'queue', 'adhoc');
    const adhocFiles = fs.existsSync(adhocDir)
      ? fs.readdirSync(adhocDir).filter((f) => /^adhoc-now-what-t-\d+\.json$/.test(f))
      : [];
    assert.equal(adhocFiles.length, 1, 'exactly one adhoc-now-what-*.json under queue/adhoc/');

    const inboxDir = path.join(dir, 'queue', 'side-findings-inbox');
    const inboxFiles = fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir) : [];
    assert.deepEqual(inboxFiles, [], 'no side-finding for this item');

    assert.match(r.reason, /routed 1 Now-What item\(s\) to queue\/adhoc\//);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR; else process.env.AGENT_MANAGER_PIPELINE_DIR = prev;
    if (prevRoot === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prevRoot;
    delete require.cache[require.resolve('./config.js')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
