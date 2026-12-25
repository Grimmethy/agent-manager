'use strict';
// review-contracts.js -- deterministic, read-only contract checks over one unified diff.
//
// Called once per diff by the review pipeline. No timers, no polling, no model-client code.
// Only read-only git subcommands are used (grep, show, diff); see git() below.
//
// PROVISIONAL: blocking-entry shape not found in docs/ (searched 'blocking'); confirm before merge.
// Every entry is built by makeEntry() so the shape can be changed in one place.
//
// Detection is regex-based and heuristic, not AST-based. Blocking is emitted only for
// single-line patterns that are unambiguous; anything less certain is advisory.
//
// Checks:
//   (a) changed functions: each added line is mapped to its enclosing function (hunk
//       header or nearest function signature). Emits nothing by itself; feeds (b) and (d).
//   (b) unchecked callers: blocking for a chained, unguarded dereference of a result the
//       diff makes possibly null/undefined, and for a dereference of a removed field.
//   (c) reads with no writer: task.<f> / options.<f> reads with no writer in the diff or tree.
//   (d) new exports or parameters with no caller.
//   (e) reviewInconclusive stamps: advisory only.

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SEARCH_DIRS = ['src', 'test'];
const IDENT = '[A-Za-z_$][\\w$]*';
const FUNC_DEF = new RegExp('\\bfunction\\s+(' + IDENT + ')\\s*\\(([^)]*)\\)');
const NULL_RETURN = /\breturn\s+(?:null|undefined)\b/;
const REVIEW_STAMP = /\breviewInconclusive\s*(?::\s*true\b|=(?!=)\s*true\b)/;
const FIELD_KEY = /^\s*([A-Za-z_]\w*)\s*:/;
const READ_RE = /\b(?:task|options)\.(?!options\b)([A-Za-z_]\w*)\b(?!\s*=(?!=))/g;

function makeEntry(kind, fields) {
  return Object.assign({ kind: kind }, fields);
}

// Only read-only subcommands may reach execFileSync.
function git(args) {
  const sub = args[0];
  if (sub !== 'grep' && sub !== 'show' && sub !== 'diff') {
    throw new Error('disallowed git subcommand: ' + sub);
  }
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// A git failure becomes a check-unavailable advisory; it is never a silent empty result.
// git grep exits 1 when nothing matches, which is an empty result, not a failure.
function runGit(args, sink) {
  try {
    return git(args);
  } catch (err) {
    if (args[0] === 'grep' && err.status === 1) return '';
    sink.advisory.push(makeEntry('check-unavailable', {
      command: 'git ' + args.join(' '),
      message: String(err.message).split('\n')[0],
    }));
    return null;
  }
}

// Fixed-string search of SEARCH_DIRS. rev null means the working tree; otherwise a git revision.
function grepRepo(pattern, rev, sink) {
  const args = ['grep', '-n', '-F', '-e', pattern];
  if (rev) args.push(rev);
  args.push('--', ...SEARCH_DIRS);
  const out = runGit(args, sink);
  if (out === null) return [];
  const hits = [];
  for (const raw of out.split('\n')) {
    if (!raw) continue;
    let s = raw;
    if (rev && s.startsWith(rev + ':')) s = s.slice(rev.length + 1);
    const m = s.match(/^(.+?):(\d+):(.*)$/);
    if (m) hits.push({ path: m[1], line: Number(m[2]), text: m[3] });
  }
  return hits;
}

function enclosingFn(text) {
  const m = text ? text.match(FUNC_DEF) : null;
  return m ? m[1] : null;
}

function paramNames(list) {
  const names = [];
  for (const part of list.split(',')) {
    const m = part.trim().match(new RegExp('^(' + IDENT + ')'));
    if (m) names.push(m[1]);
  }
  return names;
}

function argCountOf(text, name) {
  const m = text.match(new RegExp('\\b' + name + '\\s*\\(([^)]*)\\)'));
  if (!m) return null;
  return m[1].trim() === '' ? 0 : m[1].split(',').length;
}

function isDef(text, name) {
  return new RegExp('\\bfunction\\s+' + name + '\\s*\\(').test(text);
}

function writerRe(field) {
  return new RegExp('\\b' + field + '\\s*:(?!:)|\\b' + field + '\\s*=(?!=)');
}

function conditionMentions(text, recv) {
  const m = text.match(/\b(?:if|while)\s*\(([^)]*)\)/);
  return m !== null && new RegExp('\\b' + recv + '\\b').test(m[1]);
}

// Splits the unified diff into files with their added and removed lines.
// Each added line carries the enclosing function name (fn) for check (a).
function parseDiff(diffText) {
  const files = [];
  let file = null;
  let hunkFn = null;
  let newLine = 0;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ')) { file = null; hunkFn = null; continue; }
    if (raw.startsWith('+++ ')) {
      file = { path: raw.slice(4).replace(/^b\//, ''), added: [], removed: [] };
      files.push(file);
      continue;
    }
    if (raw.startsWith('--- ')) continue;
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) { newLine = Number(hunk[1]); hunkFn = enclosingFn(hunk[2]) || hunkFn; continue; }
    if (!file) continue;
    if (raw.startsWith('+')) {
      const text = raw.slice(1);
      file.added.push({ path: file.path, line: newLine, text: text, fn: enclosingFn(text) || hunkFn });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      const text = raw.slice(1);
      file.removed.push({ path: file.path, text: text, fn: enclosingFn(text) || hunkFn });
    } else if (raw.startsWith(' ')) {
      newLine += 1;
      hunkFn = enclosingFn(raw.slice(1)) || hunkFn;
    }
  }
  return files;
}

// (b) callers of one changed function. A chained dereference of a null-capable result,
// without optional chaining, is blocking. Every other caller is advisory.
function checkCallers(name, nullReturn, added, base, sink) {
  const callPat = new RegExp('\\b' + name + '\\s*\\(');
  const hits = [];
  for (const a of added) {
    if (callPat.test(a.text) && !isDef(a.text, name)) hits.push({ path: a.path, line: a.line, text: a.text });
  }
  for (const h of grepRepo(name + '(', base, sink)) {
    if (callPat.test(h.text) && !isDef(h.text, name)) hits.push(h);
  }
  const chainedRe = new RegExp('\\b' + name + '\\s*\\([^()]*\\)\\s*(\\?)?\\.(' + IDENT + ')');
  for (const h of hits) {
    const chained = h.text.match(chainedRe);
    if (chained && chained[1]) {
      sink.advisory.push(makeEntry('guard-accepted', {
        path: h.path, line: h.line, symbol: name,
        message: 'optional chaining on the result of ' + name + '()',
      }));
    } else if (chained && nullReturn) {
      sink.blocking.push(makeEntry('unchecked-caller', {
        path: h.path, line: h.line, symbol: name, field: chained[2],
        message: name + '() can return null/undefined and ' + h.path + ':' + h.line + ' reads .' + chained[2] + ' with no guard',
      }));
    } else {
      sink.advisory.push(makeEntry('unclear-caller', {
        path: h.path, line: h.line, symbol: name,
        message: 'call to ' + name + '() is not proven guarded; review by hand',
      }));
    }
  }
}

function checkContracts(input) {
  const baseRef = input && typeof input.baseRef === 'string' && input.baseRef.trim() !== ''
    ? input.baseRef.trim() : 'HEAD';
  const diffText = input && typeof input.diffText === 'string' ? input.diffText : '';
  const sink = { advisory: [], blocking: [] };
  if (diffText.trim() === '') return sink;

  const added = [];
  const removed = [];
  for (const f of parseDiff(diffText)) {
    for (const a of f.added) added.push(a);
    for (const r of f.removed) removed.push(r);
  }

  // Definitions and null-capable functions in the diff (check (a) mapping).
  const addedDefs = new Map();
  const removedDefs = new Map();
  const nullReturnFns = new Set();
  for (const a of added) {
    const def = a.text.match(FUNC_DEF);
    if (def) addedDefs.set(def[1], { path: a.path, params: paramNames(def[2]) });
    if (NULL_RETURN.test(a.text) && a.fn) nullReturnFns.add(a.fn);
  }
  for (const r of removed) {
    const def = r.text.match(FUNC_DEF);
    if (def) removedDefs.set(def[1], { path: r.path, params: paramNames(def[2]) });
  }

  // (b) unchecked callers.
  for (const name of nullReturnFns) checkCallers(name, true, added, baseRef, sink);
  for (const name of removedDefs.keys()) {
    if (!addedDefs.has(name)) checkCallers(name, false, added, baseRef, sink);
  }

  // (b) removed fields: any added dereference of a field the diff removed and did not re-add.
  const removedFields = new Set();
  const addedFields = new Set();
  for (const r of removed) { const m = r.text.match(FIELD_KEY); if (m) removedFields.add(m[1]); }
  for (const a of added) { const m = a.text.match(FIELD_KEY); if (m) addedFields.add(m[1]); }
  for (const f of addedFields) removedFields.delete(f);
  for (const field of removedFields) {
    const re = new RegExp('\\b(' + IDENT + ')(\\?)?\\.' + field + '\\b', 'g');
    for (const a of added) {
      for (const m of a.text.matchAll(re)) {
        const recv = m[1];
        if (m[2] || conditionMentions(a.text, recv)) {
          sink.advisory.push(makeEntry('guard-accepted', {
            path: a.path, line: a.line, field: field,
            message: 'read of removed field .' + field + ' is guarded on ' + recv,
          }));
        } else {
          sink.blocking.push(makeEntry('removed-field-read', {
            path: a.path, line: a.line, field: field,
            message: 'read of removed field .' + field + ' on ' + recv + ' with no guard',
          }));
        }
      }
    }
  }

  // (c) task.<f> / options.<f> reads with no writer.
  const reads = new Set();
  for (const a of added) for (const m of a.text.matchAll(READ_RE)) reads.add(m[1]);
  for (const field of reads) {
    const re = writerRe(field);
    if (added.some(a => re.test(a.text))) continue;
    const hits = grepRepo(field + ':', null, sink).concat(grepRepo(field + ' =', null, sink));
    if (hits.some(h => re.test(h.text))) continue;
    const readRe = new RegExp('\\b(?:task|options)\\.' + field + '\\b');
    const site = added.find(a => readRe.test(a.text));
    sink.advisory.push(makeEntry('unwritten-read', {
      path: site ? site.path : null, line: site ? site.line : null, field: field,
      message: 'read of .' + field + ' has no writer in the diff or the working tree',
    }));
  }

  // (d) new exports with no caller outside their defining file.
  const exported = new Map();
  for (const a of added) {
    const viaExports = a.text.match(new RegExp('^\\s*exports\\.(' + IDENT + ')\\s*='));
    const viaExport = a.text.match(new RegExp('^\\s*export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+(' + IDENT + ')'));
    const name = viaExports ? viaExports[1] : viaExport ? viaExport[1] : null;
    if (name) exported.set(name, a.path);
  }
  for (const [name, defPath] of exported) {
    const re = new RegExp('\\b' + name + '\\b');
    const refs = added.filter(a => a.path !== defPath && re.test(a.text))
      .concat(grepRepo(name, null, sink).filter(h => h.path !== defPath && re.test(h.text)));
    if (refs.length === 0) {
      sink.advisory.push(makeEntry('unused-export', {
        path: defPath, symbol: name,
        message: 'new export ' + name + ' has no caller outside ' + defPath,
      }));
    }
  }

  // (d) new parameters that some caller does not pass, or that have no caller at all.
  for (const [name, def] of addedDefs) {
    const old = removedDefs.get(name);
    if (!old || old.path !== def.path) continue;
    const oldParams = new Set(old.params);
    const newParams = [];
    def.params.forEach((p, i) => { if (!oldParams.has(p)) newParams.push({ p: p, i: i }); });
    if (newParams.length === 0) continue;
    const callPat = new RegExp('\\b' + name + '\\s*\\(');
    const calls = [];
    for (const a of added) {
      if (callPat.test(a.text) && !isDef(a.text, name)) calls.push({ path: a.path, line: a.line, text: a.text });
    }
    for (const h of grepRepo(name + '(', baseRef, sink)) {
      if (callPat.test(h.text) && !isDef(h.text, name)) calls.push(h);
    }
    for (const np of newParams) {
      const lacking = calls.filter(c => { const n = argCountOf(c.text, name); return n !== null && n <= np.i; });
      if (calls.length === 0 || lacking.length > 0) {
        sink.advisory.push(makeEntry('unused-param', {
          path: def.path, symbol: name, param: np.p,
          message: 'new parameter ' + np.p + ' of ' + name + '() ' +
            (calls.length === 0 ? 'has no caller' : 'is not passed at ' + lacking[0].path + ':' + lacking[0].line),
        }));
      }
    }
  }

  // (e) reviewInconclusive stamps: advisory only, never blocking.
  for (const a of added) {
    if (REVIEW_STAMP.test(a.text)) {
      sink.advisory.push(makeEntry('inconclusive-stamp', {
        path: a.path, line: a.line,
        message: 'reviewInconclusive stamp: confirm its consumer re-rolls the task rather than holding it',
      }));
    }
  }

  return sink;
}

module.exports = { checkContracts };
