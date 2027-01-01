'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildEscalation } = require('../src/lib/escalation-record.js');
const { presenceCheck } = require('../src/lib/plan-presence.js');
const { decideRetry } = require('../src/lib/retry-decision.js');

test('rejects an empty evidence list', () => {
  assert.throws(
    () => buildEscalation({ decision: 'Pick option A', evidence: [] }),
    /evidence must be a non-empty array/
  );
});

test('rejects a missing decision', () => {
  assert.throws(
    () => buildEscalation({ evidence: ['task HUB0001'] }),
    /decision is required/
  );
});

test('rejects a multi-statement decision', () => {
  assert.throws(
    () => buildEscalation({ decision: 'Pick A. Then pick B.', evidence: ['task HUB0001'] }),
    /single statement/
  );
});

test('accepts a valid escalation', () => {
  const evidence = ['task HUB0001', 'src/lib/escalation-record.js'];
  const record = buildEscalation({ decision: 'Pick option A', evidence });
  assert.deepEqual(record, { decision: 'Pick option A', evidence: ['task HUB0001', 'src/lib/escalation-record.js'] });
  assert.notEqual(record.evidence, evidence);
});

// ---- presenceCheck cases ----

const MARKER = 'SECRET-PLAN-BODY-MARKER';
const FILES = {
  'src/a.js': 'function alpha() {}\n',
  'src/b.js': 'function beta() {}\nbeta();\n',
  'src/c.js': 'const gamma = 1;\n',
};

function fixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-fixture-'));
  for (const [rel, body] of Object.entries(FILES)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return root;
}

// Injected search over the fixture repo. Records every call it receives.
function fakeSearch(root, calls) {
  return (query) => {
    calls.push({ ...query });
    if (!query.symbol) {
      return fs.existsSync(path.join(root, query.path)) ? 1 : 0;
    }
    const files = query.path ? [query.path] : Object.keys(FILES);
    let n = 0;
    for (const rel of files) {
      const abs = path.join(root, rel);
      if (fs.existsSync(abs)) {
        n += fs.readFileSync(abs, 'utf8').split(query.symbol).length - 1;
      }
    }
    return n;
  };
}

// Presence checks are synchronous; HOME is pointed at a temp dir for isolation.
function isolated(fn) {
  const prev = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-home-'));
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
}

test('presenceCheck: already-present when every named target matches once', () => {
  isolated(() => {
    const root = fixtureRepo();
    const r = presenceCheck(
      { taskIds: ['HUB0001'], paths: ['src/a.js'], symbols: [{ name: 'alpha', path: 'src/a.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(r.status, 'already-present');
  });
});

test('presenceCheck: moved when a named symbol is only found elsewhere in the repo', () => {
  isolated(() => {
    const root = fixtureRepo();
    const r = presenceCheck(
      { paths: [], symbols: [{ name: 'gamma', path: 'src/a.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(r.status, 'moved');
  });
});

test('presenceCheck: partial when some named targets match and some do not', () => {
  isolated(() => {
    const root = fixtureRepo();
    const r = presenceCheck(
      { paths: ['src/a.js', 'src/none.js'], symbols: [] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(r.status, 'partial');
  });
});

test('presenceCheck: multi when a named symbol matches more than once', () => {
  isolated(() => {
    const root = fixtureRepo();
    const r = presenceCheck(
      { paths: [], symbols: [{ name: 'beta', path: 'src/b.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(r.status, 'multi');
  });
});

test('presenceCheck: absent when nothing matches anywhere', () => {
  isolated(() => {
    const root = fixtureRepo();
    const r = presenceCheck(
      { paths: [], symbols: [{ name: 'delta', path: 'src/a.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(r.status, 'absent');
  });
});

test('presenceCheck: unknown and no throw when a read fails', () => {
  isolated(() => {
    const search = (query) => {
      if (query.path === 'src/a.js') throw new Error('EACCES');
      return 0;
    };
    let r;
    assert.doesNotThrow(() => {
      r = presenceCheck({ paths: ['src/a.js'], symbols: [] }, { search });
    });
    assert.equal(r.status, 'unknown');
    assert.ok(r.evidence.length > 0);
    assert.ok(r.evidence.includes('read failed: src/a.js'));
  });
});

test('presenceCheck: search is called only with named paths and symbols', () => {
  isolated(() => {
    const root = fixtureRepo();
    const calls = [];
    presenceCheck(
      { paths: ['src/a.js'], symbols: [{ name: 'alpha', path: 'src/a.js' }] },
      { search: fakeSearch(root, calls) }
    );
    assert.deepEqual(calls, [
      { path: 'src/a.js' },
      { symbol: 'alpha', path: 'src/a.js' },
    ]);
  });
});

test('presenceCheck: evidence never carries plan body text', () => {
  isolated(() => {
    const root = fixtureRepo();
    const r = presenceCheck(
      {
        taskIds: ['HUB0001'],
        paths: ['src/a.js'],
        symbols: [{ name: 'alpha', path: 'src/a.js' }],
        planBody: `Rewrite alpha. ${MARKER}`,
      },
      { search: fakeSearch(root, []) }
    );
    assert.ok(r.evidence.length > 0);
    assert.equal(JSON.stringify(r).includes(MARKER), false);
    const allowed = /^(task HUB\d{4}|[\w./-]+(#symbol)?( repo-wide)?: \d+ matches|read failed: [\w./-]+(#symbol)?)$/;
    for (const line of r.evidence) {
      assert.match(line, allowed);
    }
  });
});

test('presenceCheck: throws TypeError for a non-function search or empty targets', () => {
  assert.throws(
    () => presenceCheck({ paths: ['src/a.js'], symbols: [] }, { search: 'nope' }),
    TypeError
  );
  assert.throws(
    () => presenceCheck({ paths: [], symbols: [] }, { search: () => 0 }),
    TypeError
  );
});

test('presenceCheck: rejects non-array symbols when paths is an array', () => {
  assert.throws(
    () => presenceCheck({ paths: ['src/a.js'], symbols: 'alpha' }, { search: () => 0 }),
    /targets\.paths and targets\.symbols must be arrays/
  );
});

test('presenceCheck: rejects non-array paths when symbols is an array', () => {
  assert.throws(
    () => presenceCheck({ paths: 'src/a.js', symbols: [] }, { search: () => 0 }),
    /targets\.paths and targets\.symbols must be arrays/
  );
});

// ---- decideRetry cases ----

test('decideRetry: already-present ends with Outcome already-present and no needs-clarification state', () => {
  isolated(() => {
    const root = fixtureRepo();
    const presence = presenceCheck(
      { paths: ['src/a.js'], symbols: [{ name: 'alpha', path: 'src/a.js' }] },
      { search: fakeSearch(root, []) }
    );
    const r = decideRetry({ presence, goalPatterns: [], planDirectory: undefined, editCount: 0, blockers: [] });
    assert.equal(r.outcome, 'already-present');
    assert.equal(JSON.stringify(r).includes('needs-clarification'), false);
  });
});

test('decideRetry: edit-free, blocker-free pass ends with Outcome no-change', () => {
  isolated(() => {
    const root = fixtureRepo();
    const presence = presenceCheck(
      { paths: [], symbols: [{ name: 'delta', path: 'src/a.js' }] },
      { search: fakeSearch(root, []) }
    );
    const r = decideRetry({ presence, goalPatterns: [], editCount: 0, blockers: [] });
    assert.equal(r.outcome, 'no-change');
  });
});

test('decideRetry: moved target records a resolution with non-empty evidence', () => {
  isolated(() => {
    const root = fixtureRepo();
    const presence = presenceCheck(
      { paths: [], symbols: [{ name: 'gamma', path: 'src/a.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(presence.status, 'moved');
    const r = decideRetry({ presence, goalPatterns: [], editCount: 0, blockers: [] });
    assert.equal(r.outcome, 'resolved');
    assert.ok(r.resolution.evidence.length > 0);
  });
});

test('decideRetry: multi with a goal-pattern hit records a resolution with non-empty evidence', () => {
  isolated(() => {
    const root = fixtureRepo();
    const presence = presenceCheck(
      { paths: [], symbols: [{ name: 'beta', path: 'src/b.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(presence.status, 'multi');
    const r = decideRetry({ presence, goalPatterns: ['beta'], editCount: 1, blockers: [] });
    assert.equal(r.outcome, 'resolved');
    assert.ok(r.resolution.evidence.length > 0);
  });
});

test('decideRetry: multi with a plan-directory default records a resolution with non-empty evidence', () => {
  isolated(() => {
    const root = fixtureRepo();
    const presence = presenceCheck(
      { paths: [], symbols: [{ name: 'beta', path: 'src/b.js' }] },
      { search: fakeSearch(root, []) }
    );
    assert.equal(presence.status, 'multi');
    const r = decideRetry({ presence, goalPatterns: [], planDirectory: 'src', editCount: 1, blockers: [] });
    assert.equal(r.outcome, 'resolved');
    assert.ok(r.resolution.evidence.length > 0);
  });
});

test('decideRetry: multi with no default escalates with exactly one decision', () => {
  isolated(() => {
    const root = fixtureRepo();
    const presence = presenceCheck(
      { paths: [], symbols: [{ name: 'beta', path: 'src/b.js' }] },
      { search: fakeSearch(root, []) }
    );
    const r = decideRetry({ presence, goalPatterns: [], editCount: 1, blockers: [] });
    assert.equal(r.outcome, 'needs-human-decision');
    assert.equal(typeof r.escalation.decision, 'string');
    assert.ok(r.escalation.evidence.length > 0);
  });
});

test('decideRetry: throws TypeError for an unknown presence status', () => {
  assert.throws(
    () => decideRetry({ presence: { status: 'bogus', evidence: [] }, goalPatterns: [], editCount: 0, blockers: [] }),
    TypeError
  );
});

test('decideRetry: rejects a defined non-array goalPatterns', () => {
  const presence = { status: 'absent', evidence: [] };
  assert.throws(
    () => decideRetry({ presence, goalPatterns: 'src/a.js', editCount: 0, blockers: [] }),
    /goalPatterns must be an array/
  );
});

test('decideRetry: accepts an omitted goalPatterns and ends with Outcome no-change', () => {
  const presence = { status: 'absent', evidence: [] };
  const r = decideRetry({ presence, editCount: 0 });
  assert.equal(r.outcome, 'no-change');
});

test('decideRetry: rejects a non-integer or negative editCount', () => {
  const presence = { status: 'absent', evidence: [] };
  for (const editCount of [1.5, -1]) {
    assert.throws(
      () => decideRetry({ presence, goalPatterns: [], editCount, blockers: [] }),
      /editCount must be a non-negative integer/
    );
  }
});
