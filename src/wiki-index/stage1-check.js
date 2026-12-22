'use strict';

// Stage 1 check, run by hand: this repo has every tracked file within three steps of the system index.
//
//   node src/wiki-index/stage1-check.js     writes the system index, counts, prints the islands; exit 0 only with 0 islands

const path = require('path');
const { writeSystemIndex } = require('./system.js');
const { measureReach } = require('./reach.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

// options: { env?, repoRoot?, repos? } -> { pass, lines }
function stage1Check(options = {}) {
  const env = options.env || process.env;
  const repoRoot = options.repoRoot || PACKAGE_ROOT;
  const system = writeSystemIndex(options.repos, { env });
  if (!system.ok) return { pass: false, lines: [`FAIL: ${system.reason}`] };
  const reach = measureReach(repoRoot, { env });
  if (reach.state !== 'checked') return { pass: false, lines: [`FAIL: not checked: ${reach.reason}`] };
  const pass = reach.islands === 0;
  const lines = [`${pass ? 'PASS' : 'FAIL'}: ${reach.files} files, ${reach.reachable} reachable, ${reach.islands} islands`,
    ...reach.islandPaths.map((p) => `island: ${p}`), ...reach.brokenLinks.map((slug) => `broken link: ${slug}`)];
  return { pass, lines };
}

module.exports = { stage1Check };

if (require.main === module) {
  const out = stage1Check();
  process.stdout.write(`${out.lines.join('\n')}\n`);
  process.exitCode = out.pass ? 0 : 1;
}
