'use strict';

// next-step-check.js -- a pure check run after a branch_merged event. For each open task that dependsOn the merged task, it reports:
//   - each Files path that is absent from the base branch and not marked (new),
//   - each earlier chain step (chainOrder) that is still open, i.e. not merged,
//   - each base test file that calls an exported function of a named source file but is not on the task's Files line.
// It returns plain finding strings. It has no clock, no timer, no model call. Its only I/O is the injected baseHas and readBaseFile.

// The Files line reader (same convention as extractDeclaredFiles in src/adhoc-diff-sanity.js, which is not exported).
const FILES_LINE_RE = /^Files:\s*(.+)$/im;
const NEW_MARK_RE = /\(new(?:\s+file)?\)/i;

// Returns [{ path, isNew }] for the Files line of a task text, or [] when there is none.
function parseFiles(text) {
  const m = FILES_LINE_RE.exec(String(text || ''));
  if (!m) return [];
  const raw = m[1].trim();
  if (!raw || /^none[.,:;]*$/i.test(raw)) return [];
  const out = [];
  for (const seg of raw.split(',')) {
    const isNew = NEW_MARK_RE.test(seg);
    const path = seg.replace(/\(.*?\)/g, '').replace(/`/g, '').replace(/[.,:;]+\s*$/, '').trim();
    if (path) out.push({ path, isNew });
  }
  return out;
}

// The exported function names of a source file's text (module.exports = { a, b }, module.exports.a =, exports.a =).
function exportedNames(sourceText) {
  const names = new Set();
  const text = String(sourceText || '');
  const block = /module\.exports\s*=\s*\{([^}]*)\}/g;
  let m;
  while ((m = block.exec(text))) {
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  const dotted = /(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((m = dotted.exec(text))) names.add(m[1]);
  return [...names];
}

// The base test file for a source file: src/x.js -> src/x.test.js.
function testPathFor(srcPath) {
  return srcPath.replace(/\.js$/, '.test.js');
}

function checkNextSteps({ mergedTask, openTasks, chainOrder, baseHas, readBaseFile }) {
  const findings = [];
  const open = Array.isArray(openTasks) ? openTasks : [];
  const order = Array.isArray(chainOrder) ? chainOrder : [];
  // A chain step counts as merged when it is no longer among the open tasks.
  const openIds = new Set(open.map((t) => t && t.id).filter(Boolean));
  const dependents = open.filter((t) => t && Array.isArray(t.dependsOn) && t.dependsOn.includes(mergedTask));

  for (const dep of dependents) {
    const files = parseFiles(dep.rawText || dep.description || '');
    const onFilesLine = new Set(files.map((f) => f.path));

    // File check: a declared path absent from base and not marked new.
    for (const f of files) {
      if (f.isNew) continue;
      if (!baseHas(f.path)) {
        findings.push(`${dep.id}: Files path ${f.path} is absent from the base branch and is not marked (new)`);
      }
    }

    // Chain check: each earlier step in chainOrder that is still open (not merged).
    const idx = order.indexOf(dep.id);
    if (idx > 0) {
      for (const step of order.slice(0, idx)) {
        if (openIds.has(step)) {
          findings.push(`${dep.id}: earlier chain step ${step} is not merged`);
        }
      }
    }

    // Test check: a base test file that calls an exported function of a named source file, not on the Files line.
    for (const f of files) {
      if (!f.path.endsWith('.js') || f.path.endsWith('.test.js')) continue;
      const srcText = readBaseFile(f.path);
      const names = exportedNames(srcText);
      if (!names.length) continue;
      const testPath = testPathFor(f.path);
      if (onFilesLine.has(testPath) || !baseHas(testPath)) continue;
      const testText = String(readBaseFile(testPath) || '');
      const callsOne = names.some((n) => new RegExp(`\\b${n.replace(/\$/g, '\\$')}\\s*\\(`).test(testText));
      if (callsOne) {
        findings.push(`${dep.id}: base test file ${testPath} calls an exported function of ${f.path} but is not on the Files line`);
      }
    }
  }
  return findings;
}

module.exports = { checkNextSteps };
