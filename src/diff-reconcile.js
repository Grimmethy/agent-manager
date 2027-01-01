'use strict';

// Reconciles a stale diff against the current contents of its target file (the scratch worktree's copy)
// when `git apply` reports 'patch does not apply'. The model is reached only through src/local-client.js,
// which pins the context and keep-alive. The model's answer is accepted only if `git apply --check` passes
// in the worktree; nothing is written to the worktree here.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const localClient = require('./local-client.js');

// Parses git's apply stderr: the first 'error: patch failed: <file>:<line>' and whether the 'does not apply' line is present.
function parseApplyFailure(stderr) {
  const text = String(stderr || '');
  const m = /error: patch failed: ([^\n]+?):(\d+)/.exec(text);
  return {
    file: m ? m[1] : null,
    line: m ? Number(m[2]) : null,
    doesNotApply: /patch does not apply/.test(text),
  };
}

const HUNK_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

// The first '@@ -a,b +c,d @@' header inside the section of `file` in a unified diff, or null.
function hunkOf(diffText, file) {
  let inFile = false;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inFile = line.includes(` a/${file} `) || line.endsWith(` b/${file}`);
      continue;
    }
    if (line.startsWith('+++ b/') && line.slice(6) === file) inFile = true;
    if (inFile) {
      const h = HUNK_RE.exec(line);
      if (h) return h[0];
    }
  }
  return null;
}

function modelText(raw) {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') return String(raw.response || raw.text || '');
  return '';
}

// Asks the local model for a diff that applies to the current file contents. Returns { ok: true, diff } or { ok: false, reason }.
async function reconcileDiff({ diffText, worktree, file }) {
  const header = hunkOf(diffText, file) || '(no @@ hunk header found)';
  const fail = (cause) => ({ ok: false, reason: `reconcile failed for ${file} at ${header}: ${cause}` });
  if (typeof file !== 'string' || !file.trim()) return fail('no file named');
  const root = path.resolve(worktree);
  const target = path.resolve(root, file);
  if (!target.startsWith(root + path.sep)) return fail('file is outside the worktree');
  let current;
  try {
    current = fs.readFileSync(target, 'utf8');
  } catch (e) {
    return fail(`cannot read the current file: ${e.message}`);
  }
  const prompt = [
    `The unified diff below for ${file} no longer applies, because the file has changed since the diff was made.`,
    `Rewrite the diff so it applies to the CURRENT file contents below. Keep the same intent. Output only the diff, starting with 'diff --git'.`,
    '',
    'DIFF:',
    String(diffText || ''),
    '',
    `CURRENT CONTENTS OF ${file}:`,
    current,
  ].join('\n');
  let raw;
  try {
    raw = await localClient.callOnce({ prompt, temperature: 0.2, numPredict: 2000, source: 'diff-reconcile' });
  } catch (e) {
    return fail(`model call failed: ${e.message}`);
  }
  const text = modelText(raw);
  const fenced = /```(?:diff)?\n([\s\S]*?)```/.exec(text);
  const candidate = `${(fenced ? fenced[1] : text).trim()}\n`;
  if (!candidate.includes('@@')) return fail('model returned no diff');
  const check = spawnSync('git', ['apply', '--check'], { cwd: root, input: candidate, encoding: 'utf8' });
  if (check.status !== 0) return fail(`reconciled diff does not pass git apply --check: ${String(check.stderr || '').trim().slice(0, 200)}`);
  return { ok: true, diff: candidate };
}

module.exports = { parseApplyFailure, hunkOf, reconcileDiff };
