'use strict';

// Context provenance stamp failure (src/local-draft.js, runPlanPass): a throwing
// buildContextProvenance must not fail the draft, must leave task.contextProvenance unset,
// and must leave an 'advisory' history event so the operator can see it.

const test = require('node:test');
process.env.AGENT_MANAGER_PRINCIPLES = 'false'; // a principles skill installed on this machine must not gate the stub plans
const assert = require('node:assert/strict');
// config.js throws at load unless a repo root is set; point it at this checkout.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();
const { runPlanPass } = require('./local-draft.js');

// local-draft.js lazy-requires this module inside runPlanPass, so replacing its require.cache
// entry makes the stamp call throw without touching the module itself.
const stampPath = require.resolve('./lib/context-provenance.js');

const CHECKLIST = [
  'src/foo.js exports bar and `node -e "require(\'./src/foo.js\')"` exits 0',
  'src/foo.test.js contains a case for bar returning 42',
  'src/foo.js contains the string "bar"',
];

function makeTask() {
  return {
    id: 'test-provenance-failure',
    source: 'adhoc',
    title: 'test',
    promptContext: { rawText: 'In src/foo.js add bar. In src/foo.test.js add a test.' },
    history: [],
  };
}

test('context-provenance failure is recorded as an advisory history event and does not fail the draft', async () => {
  const realEntry = require.cache[stampPath];
  require.cache[stampPath] = {
    id: stampPath,
    filename: stampPath,
    loaded: true,
    exports: { buildContextProvenance() { throw new Error('boom'); } },
  };
  const realWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const task = makeTask();
    const result = await runPlanPass(task, {
      maybeLocked: (_l, fn) => fn(),
      resolvedCallIsLocal: false,
      resolvedLocalCall: async () => ({ response: '', text: '' }),
      profileSupportsThink: false,
      attempt: {},
      runOrientPassFn: async () => ({ skipped: true, turnsUsed: 0 }),
    });
    assert.equal(result.blocked, false);
    assert.equal(task.contextProvenance, undefined);
    const ev = task.history.find((e) => e.stage === 'advisory' && /context-provenance failed \(non-fatal\): boom/.test(JSON.stringify(e)));
    assert.ok(ev, 'expected an advisory history event for the context-provenance failure');
    assert.ok(warnings.some((w) => /context-provenance failed/.test(w)), 'expected the console.warn line');
  } finally {
    console.warn = realWarn;
    if (realEntry) require.cache[stampPath] = realEntry;
    else delete require.cache[stampPath];
  }
});
