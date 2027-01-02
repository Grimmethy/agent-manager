'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { runDecomposeStructureCheck, checkDecompositionCoverage, REQUIRED_PREFIX, HUB_PIECE_PREFIX } = require('./decompose-structure-check.js');

const LANG_PROFILE = { language: { extensions: ['js'], folders: ['src/'] } };
test('runLanguageCheck: a mid-sentence decompose quote does not beat a final anchored implemented verdict', () => {
  const text = 'I will avoid writing If RESOLUTION: decompose here.\nRESOLUTION: implemented';
  assert.equal(runDecomposeStructureCheck({}, text, { repoProfile: LANG_PROFILE }), null);
});
test('runLanguageCheck: a decompose pieces array after the verdict line is validated from the tail', () => {
  const text = 'RESOLUTION: decompose\n[{"title":"p1","rawText":"Files:\\n- src/a.py"}]';
  const v = runDecomposeStructureCheck({}, text, { repoProfile: LANG_PROFILE });
  assert.ok(v && v.verdict === 'blocked' && v.reason.includes('Extension ".py"'), JSON.stringify(v));
});

const KEY = 'AGENT_MANAGER_DECOMPOSE_STRUCTURE_CHECK';
const saved = process.env[KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

const VALID = 'RESOLUTION: decompose\n[{"title":"p1","rawText":"Files:\\n- src/a.js\\nfirst piece"},{"title":"p2","rawText":"Files:\\n- src/b.js\\nsecond piece"}]\nsplit because big';

test('a valid non-empty array of {title, rawText} passes (null)', () => {
  assert.equal(runDecomposeStructureCheck({}, VALID), null);
});

test('a valid array inside a fenced json block passes (null)', () => {
  const text = 'RESOLUTION: decompose\n```json\n[{"title":"p1","rawText":"Files:\\n- src/a.js\\nfirst"}]\n```';
  assert.equal(runDecomposeStructureCheck({}, text), null);
});

test('prose-only decompose draft blocks with the required reason', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n1. first thing\n2. second thing');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('Missing required sub-task JSON array'));
  assert.ok(v.reason.startsWith(REQUIRED_PREFIX));
});

test('malformed JSON blocks', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"a","rawText":"b"');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('Missing required sub-task JSON array'));
});

test('an element missing rawText blocks', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"a"}]');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('rawText'));
});

test('an element with a missing or blank-string title blocks, and the reason names title', () => {
  const missing = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"rawText":"first piece"}]');
  assert.equal(missing.verdict, 'blocked');
  assert.ok(missing.reason.includes('title'), missing.reason);
  const blank = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"   ","rawText":"first piece"}]');
  assert.equal(blank.verdict, 'blocked');
  assert.ok(blank.reason.includes('title'), blank.reason);
});

test('an element with an empty-string rawText (non-empty title) blocks, distinct from a missing rawText', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"a","rawText":""}]');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('rawText'), v.reason);
});

test('an empty array blocks', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[]');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('empty'));
});

test('a piece whose rawText names no code file yields the "no piece changes code" gap', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"p1","rawText":"first piece with no file"}]');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('no piece changes code'), v.reason);
});

test('a single piece that names a code file passes (control for the no-code gap)', () => {
  assert.equal(runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"p1","rawText":"Files:\\n- src/a.js\\nfirst piece"}]'), null);
});

test('a non-decompose resolution returns null even with a prose array', () => {
  const task = { adhocResolution: 'implemented' };
  assert.equal(runDecomposeStructureCheck(task, 'RESOLUTION: implemented\n1. did a thing'), null);
});

test('the kill switch set to false returns null', () => {
  process.env[KEY] = 'false';
  assert.equal(runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n1. prose only'), null);
});

// --- the hub piece rule (feature 'a-piece-whose-work-already-exists-...', FF-2) ---
const HUB_KEY = 'AGENT_MANAGER_HUB_PIECE_NO_SPLIT';
const hubSaved = process.env[HUB_KEY];
afterEach(() => { if (hubSaved === undefined) delete process.env[HUB_KEY]; else process.env[HUB_KEY] = hubSaved; });

test('a piece of a hub (parentHub or promptContext.decomposedFrom) that answers decompose is bounced with a plain reason, even with a valid array', () => {
  for (const task of [{ id: 'HUB0994-02-x', parentHub: 'adhoc-hub-1796000000009' }, { id: 'p', promptContext: { rawText: 'x', decomposedFrom: 'adhoc-hub-1796000000009' } }, { id: 'q', adhocResolution: 'decompose', parentHub: 'adhoc-hub-1796000000009' }]) {
    const r = runDecomposeStructureCheck(task, VALID);
    assert.equal(r.verdict, 'blocked', JSON.stringify(task));
    assert.ok(r.reason.startsWith(HUB_PIECE_PREFIX));
    assert.match(r.reason, /piece of hub adhoc-hub-1796000000009/);
    assert.match(r.reason, /Build it as ONE change/);
    assert.match(r.reason, /RESOLUTION: no-changes-needed/);
  }
});

test('a task that is not a hub piece is judged by the structure rule as before; a hub piece that does not answer decompose is untouched', () => {
  assert.equal(runDecomposeStructureCheck({ id: 'plain' }, VALID), null);
  assert.equal(runDecomposeStructureCheck({ id: 'plain', promptContext: { rawText: 'x' } }, VALID), null);
  assert.ok(runDecomposeStructureCheck({ id: 'plain' }, 'RESOLUTION: decompose\nno array').reason.startsWith(REQUIRED_PREFIX));
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: 'h1' }, 'RESOLUTION: implemented\ndid it'), null);
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: 'h1', adhocResolution: 'implemented' }, VALID), null, 'a task stamped with another resolution is not a decompose draft');
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: '  ' }, VALID), null, 'a blank hub id is not a hub');
});

test('the kill switches: the hub rule alone, and the whole structure check', () => {
  const piece = { id: 'p', parentHub: 'h1' };
  process.env[HUB_KEY] = 'false';
  assert.equal(runDecomposeStructureCheck(piece, VALID), null, 'with the hub rule off a valid array passes again');
  delete process.env[HUB_KEY];
  process.env[KEY] = 'false';
  assert.equal(runDecomposeStructureCheck(piece, VALID), null);
});

test('the hub kill switch AGENT_MANAGER_HUB_PIECE_NO_SPLIT=false lets a hub piece answering decompose with a valid array through (null)', () => {
  process.env[HUB_KEY] = 'false';
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: 'adhoc-hub-1796000000009' }, VALID), null);
});

// --- piece contract check wired in (HUB1091-03): report by default, refuse and off on request ---
const MODE_KEY = 'AGENT_MANAGER_PIECE_CONTRACT_CHECK';
const savedMode = process.env[MODE_KEY];
afterEach(() => { if (savedMode === undefined) delete process.env[MODE_KEY]; else process.env[MODE_KEY] = savedMode; });

const BAD_RAW = 'SHARED CONTRACT (use exactly these names):\nbuildIndex(entries) -> Map\n\nUse the timeoutMs option to bound the call.\nFiles:\n- src/index.js';
const GOOD_RAW = 'SHARED CONTRACT (use exactly these names):\nbuildIndex(entries) -> Map\n\nCall buildIndex once per run.\nFiles:\n- src/index.js';
const withPieces = (pieces) => `RESOLUTION: decompose\n${JSON.stringify(pieces)}\nsplit because big`;

test('piece contract check, default (report): a contradictory piece passes but returns an advisory with both quotes', () => {
  delete process.env[MODE_KEY];
  const r = runDecomposeStructureCheck({}, withPieces([{ title: 'ok', rawText: GOOD_RAW }, { title: 'bad', rawText: BAD_RAW }]));
  assert.equal(r.verdict, 'pass');
  assert.equal(r.advisories.length, 1);
  assert.match(r.advisories[0], /report mode, nothing refused/);
  assert.match(r.advisories[0], /piece 2 "bad"/);
  assert.match(r.advisories[0], /buildIndex\(entries\)/);
  assert.match(r.advisories[0], /timeoutMs option/);
});

test('piece contract check: consistent pieces still return null', () => {
  delete process.env[MODE_KEY];
  assert.equal(runDecomposeStructureCheck({}, withPieces([{ title: 'ok', rawText: GOOD_RAW }])), null);
});

test('piece contract check, refuse: the same draft is blocked with a plain reason and both quotes', () => {
  process.env[MODE_KEY] = 'refuse';
  const r = runDecomposeStructureCheck({}, withPieces([{ title: 'bad', rawText: BAD_RAW }]));
  assert.equal(r.verdict, 'blocked');
  assert.match(r.reason, /text contradicts its own contract/);
  assert.match(r.reason, /timeoutMs option/);
});

test('piece contract check, off (and any other value but refuse/off means report): off checks nothing', () => {
  process.env[MODE_KEY] = 'off';
  assert.equal(runDecomposeStructureCheck({}, withPieces([{ title: 'bad', rawText: BAD_RAW }])), null);
  process.env[MODE_KEY] = 'whatever';
  assert.equal(runDecomposeStructureCheck({}, withPieces([{ title: 'bad', rawText: BAD_RAW }])).verdict, 'pass');
});

test('piece contract check: a piece without rawText or a throwing check never blocks the draft', () => {
  delete process.env[MODE_KEY];
  assert.equal(runDecomposeStructureCheck({}, withPieces([{ title: 'x', rawText: 'plain text, no contract\nFiles:\n- src/x.js' }])), null);
});

// --- decomposition coverage (chain step 1): numbered items must be named by a piece's covers ---
test('coverage: a numbered item no piece covers is refused and named in the reason', () => {
  const taskText = '1. first want here\n2. second want here\n3. third want here';
  const pieces = [{ title: 'a', rawText: 'does one', covers: [1] }, { title: 'b', rawText: 'does two', covers: [2] }];
  const r = checkDecompositionCoverage(taskText, pieces);
  assert.equal(r.verdict, 'blocked');
  assert.match(r.reason, /numbered item 3/);
  assert.ok(r.reason.includes('third want here'));
});

test('coverage rule 3: a failure state named by no piece blocks, and the reason names it', () => {
  const taskText = 'Build it.\nFailure states:\n- disk full\n- network down';
  const r = checkDecompositionCoverage(taskText, [{ title: 'a', rawText: 'Handle disk full by stopping.' }]);
  assert.equal(r.verdict, 'blocked');
  assert.ok(r.reason.includes('"network down"'));
  assert.ok(!r.reason.includes('"disk full"'));
});

test('coverage rule 3: pieces that hold every failure state pass', () => {
  const taskText = 'Build it.\nFailure states:\n- disk full\n- network down';
  const pieces = [{ title: 'a', rawText: 'Handle disk full.' }, { title: 'b', rawText: 'Handle network down.' }];
  assert.equal(checkDecompositionCoverage(taskText, pieces), null);
});

test('coverage rule 3: "Failure states: none (pure function)" passes', () => {
  assert.equal(checkDecompositionCoverage('Build it.\nFailure states: none (pure function)', [{ title: 'a', rawText: 'Do it.' }]), null);
});

test('coverage rule 3: a live-check line no piece holds blocks and is named', () => {
  const r = checkDecompositionCoverage('Build it.\nLive check: run the importer against a sample feed', [{ title: 'a', rawText: 'Build the importer.' }]);
  assert.equal(r.verdict, 'blocked');
  assert.ok(r.reason.includes('"run the importer against a sample feed"'));
});

test('coverage rule 3: a live-check line a piece names passes (null)', () => {
  const taskText = 'Build it.\nLive check: run the importer against a sample feed';
  const pieces = [{ title: 'a', rawText: 'Build the importer and run the importer against a sample feed.' }];
  assert.equal(checkDecompositionCoverage(taskText, pieces), null);
});

test('coverage rule 3: runDecomposeStructureCheck blocks a decomposition that omits a named failure state', () => {
  const task = { id: 'x', rawText: 'Build it.\nFailure states:\n- disk full\n- network down' };
  const text = 'RESOLUTION: decompose\n```json\n[{"title":"a","rawText":"Handle disk full by stopping."}]\n```';
  const r = runDecomposeStructureCheck(task, text);
  assert.equal(r.verdict, 'blocked');
  assert.ok(r.reason.includes('"network down"'));
});

test('coverage rule 3: every failure state and the live check named by one piece passes (null)', () => {
  const taskText = 'Build it.\nFailure states:\n- disk full\n- network down\nLive check: run the importer against a sample feed';
  const pieces = [{ title: 'a', rawText: 'Handle disk full and network down, then run the importer against a sample feed.' }];
  assert.equal(checkDecompositionCoverage(taskText, pieces), null);
});

test('coverage rule 3: a request with neither line is unchanged', () => {
  assert.equal(checkDecompositionCoverage('Build it.', [{ title: 'a', rawText: 'Do it.' }]), null);
});

test('coverage: pieces that all say "do not edit any file" are refused', () => {
  const taskText = '1. first want\n2. second want';
  const pieces = [{ title: 'a', rawText: 'do not edit any file', covers: [1, 2] }, { title: 'b', rawText: 'do not edit any file', covers: [] }];
  const r = checkDecompositionCoverage(taskText, pieces);
  assert.equal(r.verdict, 'blocked');
  assert.match(r.reason, /do not edit/);
});

test('coverage: every numbered item covered and no "do not edit" passes (null)', () => {
  const taskText = '1. first want\n2) second want\nprose line is not an item';
  const pieces = [{ title: 'a', rawText: 'builds one', covers: [1] }, { title: 'b', rawText: 'builds two', covers: ['2'] }];
  assert.equal(checkDecompositionCoverage(taskText, pieces), null);
});

// --- language / cross-repo validation (HUB1174) ---

const PYTHON_REPO_PROFILE = {
  language: {
    extensions: ['py'],
    folders: ['tools/grillbot/', 'tests/'],
  },
  trackedPaths: ['tools/grillbot/answer.py', 'tests/test_answer.py'],
};

const PY_PIECE = (files) => ({
  title: 'Implement the Python pieces',
  rawText: `Build these files:\n- ${files.join('\n- ')}`,
});

test('language check: JS files proposed for Python repo are rejected', () => {
  const pieces = [PY_PIECE(['src/grill-bot/answer-validate.js', 'src/grill-bot/premise-check.js'])];
  const r = runDecomposeStructureCheck({}, withPieces(pieces), {
    repoProfile: PYTHON_REPO_PROFILE,
    targetRepoName: 'grillbot',
  });
  assert.equal(r.verdict, 'blocked');
  assert.ok(r.reason.includes('Piece proposes files in a language or folder the target repo does not use'));
  assert.ok(r.reason.includes('.js'));
});

test('language check: files in non-existent top folder are rejected', () => {
  const pieces = [PY_PIECE(['lib/grillbot/answer.py', 'lib/grillbot/process.py'])];
  const r = runDecomposeStructureCheck({}, withPieces(pieces), {
    repoProfile: PYTHON_REPO_PROFILE,
    targetRepoName: 'grillbot',
  });
  assert.equal(r.verdict, 'blocked');
  assert.ok(r.reason.includes('Piece proposes files in a language or folder the target repo does not use'));
  assert.ok(r.reason.includes('lib/'));
});

test('language check: files citing another repo are rejected', () => {
  const pieces = [PY_PIECE(['agent-manager/src/local-client.js'])];
  const r = runDecomposeStructureCheck({}, withPieces(pieces), {
    repoProfile: PYTHON_REPO_PROFILE,
    crossRepoNames: ['agent-manager'],
    targetRepoName: 'grillbot',
  });
  assert.equal(r.verdict, 'blocked');
  assert.ok(r.reason.includes('A piece may not cite files from another repo'));
  assert.ok(r.reason.includes('agent-manager'));
});

test('language check: valid Python decomposition passes', () => {
  const pieces = [PY_PIECE(['tools/grillbot/answer.py', 'tests/test_answer.py'])];
  const r = runDecomposeStructureCheck({}, withPieces(pieces), {
    repoProfile: PYTHON_REPO_PROFILE,
    targetRepoName: 'grillbot',
  });
  assert.equal(r, null, 'valid Python pieces should pass');
});

test('language check: piece with no Files: block is not flagged', () => {
  const pieces = [{ title: 'x', rawText: 'Just do the thing, no file list\nFiles:\n- tools/grillbot/x.py' }];
  const r = runDecomposeStructureCheck({}, withPieces(pieces), {
    repoProfile: PYTHON_REPO_PROFILE,
    targetRepoName: 'grillbot',
  });
  assert.equal(r, null, 'no Files: block means no language check');
});

test('language check: without repoProfile option, language check is skipped', () => {
  const pieces = [PY_PIECE(['src/grill-bot/answer-validate.js'])];
  const r = runDecomposeStructureCheck({}, withPieces(pieces));
  assert.equal(r, null, 'no repoProfile means no language validation');
});

test('coverage: a list that is not a set of sub-tasks is left alone', () => {
  const text = 'File this note.\n1. Acceptance criterion one was not run';
  assert.equal(checkDecompositionCoverage(text, ['ghost-debt', 'unclassified']), null);
  assert.equal(checkDecompositionCoverage(text, []), null);
  assert.equal(checkDecompositionCoverage(text, [{ title: 'a', rawText: 'x' }]).verdict, 'blocked');
});
