'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The per-item claim in scripts/review-runner.sh (two review daemons share queue/review/). The functions are lifted out of the script between their
// markers and run in a real bash, so this tests the shipped code, not a copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'review-runner.sh'), 'utf8');
const START = SRC.indexOf('CLAIM_DIR=');
const END = SRC.indexOf('trap release_current_claim EXIT');
assert.ok(START > 0 && END > START, 'claim block markers found in review-runner.sh');
const BLOCK = SRC.slice(START, END);

function runBash(instancesDir, instanceId, body) {
  const script = `set -u\nINSTANCES_DIR=${JSON.stringify(instancesDir)}\nINSTANCE_ID=${JSON.stringify(instanceId)}\n${BLOCK}\n${body}`;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
}

test('a claimed item is refused to the other daemon while the owner is alive, and a released claim is gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-'));
  const holder = spawn('sleep', ['20']);
  try {
    fs.mkdirSync(path.join(dir, 'review-claims', 'task-1.json.d'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'review-claims', 'task-1.json.d', 'owner'), `${holder.pid} reviewer\n`);
    const b = runBash(dir, 'reviewer-p40', 'claim_review_item task-1.json; echo rc=$?');
    assert.match(b.stdout, /rc=1/, 'a live owner keeps the claim: ' + b.stdout + b.stderr);
    const c = runBash(dir, 'reviewer-p40', 'claim_review_item task-2.json; echo rc=$?; release_current_claim; test -d "$CLAIM_DIR/task-2.json.d" && echo still-there || echo released');
    assert.match(c.stdout, /rc=0/);
    assert.match(c.stdout, /released/);
  } finally {
    holder.kill();
  }
});

test('a claim whose owner is dead is taken over; the new owner is recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-stale-'));
  fs.mkdirSync(path.join(dir, 'review-claims', 'task-9.json.d'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'review-claims', 'task-9.json.d', 'owner'), '999999 reviewer\n');
  const r = runBash(dir, 'reviewer-p40', 'claim_review_item task-9.json; echo rc=$?; cat "$CLAIM_DIR/task-9.json.d/owner"');
  assert.match(r.stdout, /rc=0/);
  assert.match(r.stdout, /reviewer-p40/);
});

test('two daemons racing for the same item: exactly one wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-race-'));
  const script = `set -u\nINSTANCES_DIR=${JSON.stringify(dir)}\n${BLOCK}\nfor n in 1 2 3 4 5 6 7 8; do ( INSTANCE_ID=d$n; claim_review_item task-race.json && echo "win d$n"; sleep 2 ) & done; wait`;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal((r.stdout.match(/^win /gm) || []).length, 1, r.stdout + r.stderr);
});

// The commands a claim is made of are slowed down by a random moment, so the gaps between them are wide enough for the others to step in.
const SLOW = 'nap() { sleep "0.$(( RANDOM % 4 ))"; }\nprintf() { nap; builtin printf "$@"; }\nrm() { nap; command rm "$@"; }\nmkdir() { command mkdir "$@"; local rc=$?; nap; return $rc; }\n';
function race(dir) {
  const script = `set -u\nINSTANCES_DIR=${JSON.stringify(dir)}\n${BLOCK}\n${SLOW}for n in 1 2 3 4 5 6 7 8; do ( INSTANCE_ID=d$n; claim_review_item task-race.json && echo "win d$n"; sleep 4 ) & done; wait`;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  return { wins: (r.stdout.match(/^win d\d/gm) || []).map((w) => w.slice(4)), out: r.stdout + r.stderr, left: fs.readdirSync(path.join(dir, 'review-claims')) };
}

test('eight slow daemons on a free item: one wins, it is the recorded owner, and nothing is left beside the claim', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-slow-'));
  const { wins, out, left } = race(dir);
  assert.equal(wins.length, 1, out);
  assert.match(fs.readFileSync(path.join(dir, 'review-claims', 'task-race.json.d', 'owner'), 'utf8'), new RegExp(` ${wins[0]}\n$`));
  assert.deepEqual(left, ['task-race.json.d']);
});

test('eight slow daemons on a claim whose owner is dead: one takes it over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-slow-dead-'));
  fs.mkdirSync(path.join(dir, 'review-claims', 'task-race.json.d'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'review-claims', 'task-race.json.d', 'owner'), '999999 reviewer\n');
  const { wins, out, left } = race(dir);
  assert.equal(wins.length, 1, out);
  assert.match(fs.readFileSync(path.join(dir, 'review-claims', 'task-race.json.d', 'owner'), 'utf8'), new RegExp(` ${wins[0]}\n$`));
  assert.deepEqual(left, ['task-race.json.d']);
});

test('a claim older than three hours is taken over even when its owner still runs or a takeover was cut short', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-old-'));
  const d = path.join(dir, 'review-claims', 'task-7.json.d');
  fs.mkdirSync(path.join(d, '.takeover'), { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), `${process.pid} reviewer\n`);
  const old = new Date(Date.now() - 4 * 3600 * 1000); fs.utimesSync(d, old, old);
  const r = runBash(dir, 'reviewer-p40', 'claim_review_item task-7.json; echo rc=$?; cat "$CLAIM_DIR/task-7.json.d/owner"');
  assert.match(r.stdout, /rc=0/, r.stderr);
  assert.match(r.stdout, /reviewer-p40/);
});

test('review-runner.sh releases the claim at the top of each item, after the loop and on exit', () => {
  assert.match(SRC, /for name in "\$\{items\[@\]\}"; do\s*\n\s*release_current_claim/);
  assert.match(SRC, /\n  done\n  release_current_claim/);
  assert.match(SRC, /trap release_current_claim EXIT/);
  assert.match(SRC, /claim_review_item "\$name" \|\| continue/);
});

// The approval move names the folder it reviewed (from: 'review'), so a stale copy of the same id in pending/ is left where it is.
test('an approval moves the reviewed copy in review/ and leaves a stale copy in pending/', () => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'review-approve-'));
  const q = path.join(pipe, 'queue');
  for (const s of ['pending', 'review', 'approved']) fs.mkdirSync(path.join(q, s), { recursive: true });
  fs.writeFileSync(path.join(q, 'pending', 'X.json'), JSON.stringify({ id: 'X', marker: 'stale' }));
  fs.writeFileSync(path.join(q, 'review', 'X.json'), JSON.stringify({ id: 'X', marker: 'reviewed' }));
  const line = SRC.split('\n').find((l) => l.includes('move_out="$(node -e') && l.endsWith('"approved" "$QUEUE_DIR/..")"'));
  assert.ok(line, 'the approval move line is in review-runner.sh');
  const r = spawnSync('bash', ['-c', ['set -u', line, 'echo "$move_out"'].join('\n')], {
    encoding: 'utf8',
    env: { ...process.env, PACKAGE_SRC_DIR: path.join(__dirname, '..', 'src'), QUEUE_DIR: q, task_id: 'X' },
  });
  assert.equal(r.stdout.trim(), 'moved', r.stdout + r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(q, 'approved', 'X.json'), 'utf8')).marker, 'reviewed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(q, 'pending', 'X.json'), 'utf8')).marker, 'stale');
});

// Mutant checks: each runs the claim block (or a copy of it) and throws when the behaviour it names is wrong.
// The mutant cases below take one branch out of a copy of the block and assert that the matching check throws on that copy.
function blockWith(find, replace) {
  const parts = BLOCK.split(find);
  assert.equal(parts.length, 2, 'the branch text occurs exactly once in the claim block: ' + find);
  return parts.join(replace);
}
function runClaimBlock(block, dir, body) {
  const script = `set -u\nINSTANCES_DIR=${JSON.stringify(dir)}\nINSTANCE_ID=reviewer-p40\n${block}\n${body}`;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
}
function checkLiveOwnerRefused(block) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-mutant-live-'));
  fs.mkdirSync(path.join(dir, 'review-claims', 'task-m1.json.d'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'review-claims', 'task-m1.json.d', 'owner'), `${process.pid} reviewer\n`);
  const r = runClaimBlock(block, dir, 'claim_review_item task-m1.json; echo rc=$?');
  assert.match(r.stdout, /rc=1/, 'a live owner keeps the claim: ' + r.stdout + r.stderr);
}
function checkReleaseOnExit(block) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-mutant-release-'));
  const r = runClaimBlock(block, dir, 'claim_review_item task-m2.json; release_current_claim; test -d "$CLAIM_DIR/task-m2.json.d" && echo still-there || echo released');
  assert.match(r.stdout, /released/, 'a released claim is gone: ' + r.stdout + r.stderr);
}
function checkOneWinner(block) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-mutant-race-'));
  const script = `set -u\nINSTANCES_DIR=${JSON.stringify(dir)}\n${block}\nfor n in 1 2 3 4 5 6 7 8; do ( INSTANCE_ID=d$n; claim_review_item task-m3.json && echo "win d$n" ) & done; wait`;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal((r.stdout.match(/^win d\d/gm) || []).length, 1, r.stdout + r.stderr);
}

test('mutant: the live-owner refusal taken out of a copy of the claim block is caught by checkLiveOwnerRefused', () => {
  const mutant = blockWith('kill -0 "$owner_pid" 2>/dev/null && return 1', 'kill -0 "$owner_pid" 2>/dev/null && :');
  assert.throws(() => checkLiveOwnerRefused(mutant));
  checkLiveOwnerRefused(BLOCK);
});

test('mutant: the release on item end taken out of a copy of the claim block is caught by checkReleaseOnExit', () => {
  const mutant = blockWith('[[ -n "$CURRENT_CLAIM" ]] && rm -rf "${CLAIM_DIR}/${CURRENT_CLAIM}.d"', ':');
  assert.throws(() => checkReleaseOnExit(mutant));
  checkReleaseOnExit(BLOCK);
});

test('mutant: the win-only-on-rename check inverted in a copy of the claim block is caught by checkOneWinner', () => {
  const mutant = blockWith('mv -T "$stage" "$d" 2>/dev/null && return 0', 'mv -T "$stage" "$d" 2>/dev/null; return 0');
  assert.throws(() => checkOneWinner(mutant));
  checkOneWinner(BLOCK);
});

// Runs the real if/else around the move for one verdict and returns what the runner logs.
function runVerdictMove(verdict, records) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'review-refused-'));
  const q = path.join(pipe, 'queue');
  for (const [state, rec] of Object.entries(records)) {
    fs.mkdirSync(path.join(q, state), { recursive: true });
    fs.writeFileSync(path.join(q, state, 'X.json'), JSON.stringify(rec));
  }
  const lines = SRC.split('\n');
  const from = lines.findIndex((l) => l.includes('move_out="$(node -e') && l.endsWith(`"${verdict}" "$QUEUE_DIR/..")"`));
  const to = lines.findIndex((l, i) => i > from && l === '      fi');
  assert.ok(from > 0 && to > from, `the ${verdict} block is in review-runner.sh`);
  const r = spawnSync('bash', ['-c', ['set -u', ...lines.slice(from, to + 1)].join('\n')], {
    encoding: 'utf8',
    env: { ...process.env, PACKAGE_SRC_DIR: path.join(__dirname, '..', 'src'), QUEUE_DIR: q, INSTANCE_ID: 't', task_id: 'X', review_result: 'the reason' },
  });
  return { out: r.stdout, err: r.stderr, inReview: fs.existsSync(path.join(q, 'review', 'X.json')), q };
}

for (const verdict of ['approved', 'blocked']) {
  test(`${verdict}: a refused move is logged with what really happened to the copy in review/`, () => {
    const clash = runVerdictMove(verdict, { review: { id: 'X', taskId: 'X' }, [verdict]: { id: 'X', taskId: 'other' } });
    assert.equal(clash.out, '');
    assert.match(clash.err, /NOT moved to \w+\/: clash \(set aside at .*X\.clash\)/);
    assert.ok(fs.existsSync(path.join(clash.q, 'clash', 'X.clash')));
    const raced = runVerdictMove(verdict, { review: { id: 'X', taskId: 'X' }, [verdict]: { id: 'X', taskId: 'X' } });
    assert.match(raced.err, /NOT moved to \w+\/: raced \(the target folder already holds this id, so the copy in review\/ was removed\)/);
    assert.equal(raced.inReview, false);
    const gone = runVerdictMove(verdict, { done: { id: 'X' } });
    assert.match(gone.err, /NOT moved to \w+\/: not-in-from/);
    for (const r of [clash, raced, gone]) assert.doesNotMatch(r.out + r.err, /left where it was|queued for apply-task/);
  });
}

// The give-up path (reviewFailureCount at the limit): its move to blocked/ names the copy in review/ (from: 'review'), and success is logged only on moved.
function giveUpMoveLine() {
  const line = SRC.split('\n').find((l) => l.includes('move_out="$(node -e') && l.includes("'blocked', {pipelineDir: process.argv[3], from: 'review'}"));
  assert.ok(line, 'the give-up move line is in review-runner.sh');
  return line;
}

function runGiveUpMove(records) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'review-giveup-'));
  const q = path.join(pipe, 'queue');
  for (const [state, rec] of Object.entries(records)) {
    fs.mkdirSync(path.join(q, state), { recursive: true });
    fs.writeFileSync(path.join(q, state, 'X.json'), JSON.stringify(rec));
  }
  const r = spawnSync('bash', ['-c', ['set -u', giveUpMoveLine(), 'echo "$move_out"'].join('\n')], {
    encoding: 'utf8',
    env: { ...process.env, PACKAGE_SRC_DIR: path.join(__dirname, '..', 'src'), QUEUE_DIR: q, task_id: 'X' },
  });
  return { out: r.stdout.trim(), err: r.stderr, q };
}

test('give-up: the reviewed copy in review/ goes to blocked/ and the stale copy in pending/ stays put', () => {
  const r = runGiveUpMove({ pending: { id: 'X', marker: 'stale', reviewFailureCount: 4 }, review: { id: 'X', marker: 'reviewed', reviewFailureCount: 4 } });
  assert.equal(r.out, 'moved', r.out + r.err);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.q, 'blocked', 'X.json'), 'utf8')).marker, 'reviewed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.q, 'pending', 'X.json'), 'utf8')).marker, 'stale');
});

test('give-up: a refused move is not logged as moved to blocked/', () => {
  const r = runGiveUpMove({ review: { id: 'X', taskId: 'X' }, blocked: { id: 'X', taskId: 'other' } });
  assert.match(r.out, /^clash \(set aside at /, r.out + r.err);
  assert.notEqual(r.out, 'moved');
});

test('give-up: "moved to blocked/" is printed only inside the moved branch', () => {
  const lines = SRC.split('\n');
  const at = lines.findIndex((l) => l.includes('giving up on %s after %s failed review attempts -- moved to blocked/'));
  assert.ok(at > 0, 'the success line is in review-runner.sh');
  assert.match(lines[at - 1], /^\s*if \[\[ "\$move_out" == "moved" \]\]; then$/);
});
