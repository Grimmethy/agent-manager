'use strict';

// urgent_review_elsewhere in scripts/review-runner.sh: between two items of the home list the reviewer looks for a critical or premium draft in another project.
// The function and the loop's own condition are lifted out of the script and run in a real bash with stub lookups, so this tests the shipped code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'review-runner.sh'), 'utf8');
const cut = (from, to) => { const a = SRC.indexOf(from); const b = SRC.indexOf(to, a); assert.ok(a > 0 && b > a, from); return SRC.slice(a, b + to.length); };
const FN = cut('urgent_review_elsewhere() {', '\n}\n');
const GUARD = cut("    urgent_scope=''", '\n    fi\n');

// critical: what critical-review-pick.js prints ('' = exit 1); premium: what --premium-projects prints. Returns the home items reviewed before the list was left.
function run({ critical = '', premium = '', reasons = {}, once = false, env = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urgent-elsewhere-'));
  try {
    fs.writeFileSync(path.join(dir, 'critical-review-pick.js'), `const o=${JSON.stringify(critical)}; if(!o) process.exit(1); process.stdout.write(o);`);
    fs.writeFileSync(path.join(dir, 'pool-projects.js'), `if (process.argv[2] === '--premium-projects' && process.argv[3] === 'reviewer') process.stdout.write(${JSON.stringify(premium)});`);
    const script = `set -u
PACKAGE_SRC_DIR='${dir}'; PIPELINE_DIR=/home-pipe; INSTANCES_DIR='${dir}'; LOG_FILE='${dir}/log'; INSTANCE_ID=t; ONCE=${once}; did_work=false
declare -A item_reason=(${Object.entries(reasons).map(([k, v]) => `[${k}]=${v}`).join(' ')})
${FN}
for name in a b c; do
${GUARD}
  echo "reviewed $name"; did_work=true
done`;
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_CRITICAL_REACH: 'true', AGENT_MANAGER_PREMIUM_REACH: 'true', ...env } });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter((l) => l.startsWith('reviewed ')).map((l) => l.slice(9)).join('');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('nothing urgent elsewhere, or only a critical draft at home: the whole home list is reviewed', () => {
  assert.strictEqual(run({}), 'abc');
  assert.strictEqual(run({ critical: '/home-pipe\tx.json\n' }), 'abc');
});

test('a critical or premium draft in another project: the list is left after one item, so home work still moves', () => {
  assert.strictEqual(run({ critical: '/other-pipe\tx.json\n' }), 'a');
  assert.strictEqual(run({ premium: '/other-pipe\n' }), 'a');
});

test('a premium home item waits for a critical draft elsewhere, never for a premium one; a critical home item waits for neither', () => {
  assert.strictEqual(run({ critical: '/other-pipe\tx.json\n', reasons: { a: 'premium', b: 'premium', c: 'premium' } }), 'a');
  assert.strictEqual(run({ critical: '/other-pipe\tx.json\n', reasons: { a: 'critical', b: 'critical', c: 'premium' } }), 'ab');
  assert.strictEqual(run({ premium: '/other-pipe\n', reasons: { a: 'premium', b: 'premium', c: 'rest' } }), 'ab');
  assert.strictEqual(run({ critical: '/home-pipe\tx.json\n', reasons: { a: 'premium', b: 'premium', c: 'premium' } }), 'abc');
});

test('a borrowed one-item tick never looks elsewhere, and each switch turns its own lookup off', () => {
  assert.strictEqual(run({ critical: '/other-pipe\tx.json\n', once: true }), 'abc');
  assert.strictEqual(run({ critical: '/other-pipe\tx.json\n', env: { AGENT_MANAGER_CRITICAL_REACH: 'false' } }), 'abc');
  assert.strictEqual(run({ premium: '/other-pipe\n', env: { AGENT_MANAGER_PREMIUM_REACH: 'false' } }), 'abc');
});

test('the reviewer asks before it claims the next item', () => {
  const loop = SRC.indexOf('for name in "${items[@]}"; do');
  assert.ok(SRC.indexOf('urgent_review_elsewhere "$urgent_scope"; then', loop) < SRC.indexOf('claim_review_item "$name"', loop));
});
