'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Each script the watchdog runs through `node` leaves its duration behind (scripts/lib/sweep-durations.sh).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scripts = path.join(__dirname, '..', 'scripts');
const lib = path.join(scripts, 'lib', 'sweep-durations.sh');

function setup(sweepBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swd-'));
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'slow-sweep.js'), sweepBody);
  return { dir, src };
}
function run({ dir, src }, body) {
  const script = `export PACKAGE_SRC_DIR='${src}' HOME_LOGS='${dir}'; source '${lib}'; ${body}`;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 30000 });
}

test('a sweep keeps its output and exit status and leaves one duration line', () => {
  const w = setup(`setTimeout(() => { console.log('result ' + process.argv[2]); process.exit(3); }, 1200);`);
  const r = run(w, `out="$(node "$PACKAGE_SRC_DIR/slow-sweep.js" abc)"; rc=$?; echo "out=$out rc=$rc"`);
  assert.match(r.stdout, /out=result abc rc=3/);
  const file = fs.readFileSync(path.join(w.dir, 'sweep-duration', 'slow-sweep.txt'), 'utf8');
  const m = file.match(/^\d{4}-\d\d-\d\dT[\d:]+Z (\d+) exit=3\n$/);
  assert.ok(m, `one line in the shape time seconds exit: ${JSON.stringify(file)}`);
  assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 3, `about 1.2 s measured as whole seconds, got ${m[1]}`);
  assert.match(r.stderr, /\[watchdog\] sweep slow-sweep took \d+s \(exit 3\)/);
});

test('a second run replaces the line (the folder does not grow)', () => {
  const w = setup(`process.exit(0);`);
  run(w, `node "$PACKAGE_SRC_DIR/slow-sweep.js"; node "$PACKAGE_SRC_DIR/slow-sweep.js"`);
  assert.equal(fs.readdirSync(path.join(w.dir, 'sweep-duration')).length, 1);
  assert.equal(fs.readFileSync(path.join(w.dir, 'sweep-duration', 'slow-sweep.txt'), 'utf8').trim().split('\n').length, 1);
});

test('other node calls pass through untouched and leave no record', () => {
  const w = setup(`process.exit(0);`);
  const r = run(w, `echo '{"a":1}' | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).a)'; node -e 'process.exit(5)'; echo "rc=$?"`);
  assert.match(r.stdout, /^1\nrc=5\n$/);
  assert.equal(fs.existsSync(path.join(w.dir, 'sweep-duration')), false);
});

test('queue-watcher.sh sources the file before its main loop', () => {
  const text = fs.readFileSync(path.join(scripts, 'queue-watcher.sh'), 'utf8');
  const at = text.indexOf('source "${SCRIPT_DIR}/lib/sweep-durations.sh"');
  assert.ok(at > 0 && at < text.indexOf('\nwhile :; do\n'));
});
