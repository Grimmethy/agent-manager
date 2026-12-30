// A task whose text carries the finished change (a ```diff fence with a `diff --git` header) is applied, not planned: it is never cut,
// and no acceptance line is written from the model's plan for it. Why: 2026-12-30, finished patches came back cut in two steps (an hour
// each), and one was refused by both reviews on acceptance lines the planner had made up.

// -> { line, files } for the first diff fence that holds a `diff --git` header, else null. files: the paths of every such header.
function findExactPatch(text) {
  if (typeof text !== 'string') return null;
  const files = [];
  let line = null;
  let inDiff = false;
  text.split('\n').forEach((l, i) => {
    if (!inDiff) { inDiff = /^```diff\s*$/.test(l); return; }
    if (/^```\s*$/.test(l)) { inDiff = false; return; }
    const header = /^diff --git a\/\S+ b\/(\S+)/.exec(l);
    if (!header) return;
    if (line === null) line = i + 1;
    if (!files.includes(header[1])) files.push(header[1]);
  });
  return line === null ? null : { line, files };
}

// The acceptance lines of an exact-patch task that names none of its own: the patch and the tests it touches, nothing else.
function exactPatchCriteria(patch) {
  const lines = ['The change matches the exact patch in the request, plus only what the request itself asks for beyond the patch.'];
  const js = patch.files.filter((f) => /\.test\.[cm]?js$/.test(f));
  const py = patch.files.filter((f) => /(^|\/)test_[^/]*\.py$/.test(f));
  if (js.length) lines.push('`node --test ' + js.join(' ') + '` passes.');
  if (py.length) lines.push('The tests in ' + py.map((f) => '`' + f + '`').join(', ') + ' pass.');
  return lines;
}

module.exports = { findExactPatch, exactPatchCriteria };
