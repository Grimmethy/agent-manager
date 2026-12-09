'use strict';

// Implement-pass completeness checks (2026-12-09). Pure helpers: they look at the
// task's declared required artifacts and the captured diff to decide whether the
// pass actually produced them. Used by resolveNeedsHuman in agentic-draft-common.js
// to distinguish "the model stopped because the environment failed" (infra-error)
// from "the model produced only a decomposition draft, not the implementation the
// task required" (incomplete-output). The latter must NOT be retried as infra-error.
//
// The contract is intentionally narrow:
//   - extractRequiredPaths(taskText)  -> string[] of repo-relative paths the task
//                                        demanded the implement pass produce.
//   - extractChangedPaths(diffText)   -> string[] of paths that appear in a git diff.
//   - checkImplementCompleteness({required, changed}) -> {complete, missing}.
//   - hasEnvironmentEvidence(summary, result) -> boolean. True when the summary /
//        tool log shows a real tool/environment failure (a command exited non-zero,
//        a file op failed, Ollama was unreachable, etc.), so infra-error still
//        applies to genuine faults even when artifacts are also missing.
//
// Nothing in here touches the queue, the task store, or the pipeline directory --
// it is a decision helper, not a dispatcher. The caller (resolveNeedsHuman) decides
// the state transition and the requeue behavior.

// Parse the "FILES THIS TASK NAMES" block the task description injects. Each line
// that starts with "--- " and ends with " ---" names a file the implement pass must
// produce; lines inside the fenced code block after it are the pattern to mirror.
// We collect the file paths themselves (not the content) as "required artifacts".
//
// Also accept the looser "Files:" preamble the IMPLEMENT draft uses, since the
// model sometimes emits that instead of the formal block.
function extractRequiredPaths(taskText) {
  if (typeof taskText !== 'string') return [];
  const paths = [];
  // Formal block: "--- <path> ---"
  const formalRE = /^---\s+(.+?)\s+---$/gm;
  let m;
  while ((m = formalRE.exec(taskText)) !== null) {
    const p = m[1].trim();
    if (p && !paths.includes(p)) paths.push(p);
  }
  // Looser "Files:" list -- one path per line, indented or not.
  const lines = taskText.split('\n');
  let inFiles = false;
  for (const line of lines) {
    if (/^FILES\s*:?\s*$/i.test(line.trim())) { inFiles = true; continue; }
    if (inFiles) {
      if (line.trim() === '' || /^---\s/.test(line.trim())) { inFiles = false; continue; }
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Strip leading bullet, dash, colon, or whitespace.
      const cleaned = trimmed.replace(/^[-*]\s*/, '').replace(/^\d+\.\s*/, '').replace(/^[`:]\s*/, '');
      if (cleaned && !cleaned.startsWith('```') && cleaned.length < 200 && !paths.includes(cleaned)) {
        paths.push(cleaned);
      }
    }
  }
  return paths;
}

// Parse a git diff (unified or otherwise) and return the set of paths touched.
// Works on both `git diff` and `git diff --cached` output.
function extractChangedPaths(diffText) {
  if (typeof diffText !== 'string') return [];
  const paths = [];
  const seen = new Set();
  // unified diff: "--- a/<path>" / "+++ b/<path>"
  const diffHeaderRE = /^(?:---\s+a\/|\\+\+\+\s+b\/)(.+?)\s*$/;
  // git diff --stat: " <path> | <stats>"
  const statRE = /^[\s]*(.+?)\s+\|/;
  const lines = diffText.split('\n');
  for (const line of lines) {
    let p = null;
    const dh = diffHeaderRE.exec(line);
    if (dh) { p = dh[1]; }
    else { const st = statRE.exec(line); if (st) p = st[1]; }
    if (p && !seen.has(p)) { seen.add(p); paths.push(p); }
  }
  return paths;
}

// Compare required vs. changed paths. A required path is "produced" if any changed
// path matches it as a suffix (so a required "src/foo.js" matches a changed
// "a/src/foo.js" or "src/foo.js"). Returns { complete: boolean, missing: string[] }.
function checkImplementCompleteness({ required, changed }) {
  const requiredArr = Array.isArray(required) ? required : [];
  const changedArr = Array.isArray(changed) ? changed : [];
  if (requiredArr.length === 0) return { complete: true, missing: [] };
  const missing = [];
  for (const req of requiredArr) {
    const produced = changedArr.some((c) => c === req || c.endsWith('/' + req) || req.endsWith('/' + c));
    if (!produced) missing.push(req);
  }
  return { complete: missing.length === 0, missing };
}

// Heuristic: does the summary or tool log show a real tool/environment failure?
// Returns true when there is evidence the environment itself failed, not when the
// model simply stopped without producing the required artifacts.
//
// Evidence of a real infra error:
//   - The model explicitly says Ollama / a command / a file op failed.
//   - The tool log contains a tool-call result with an error class.
//   - The summary contains phrases like "could not connect", "command exited",
//     "permission denied", "disk full", "network error".
//
// NOT evidence of infra error (these point to incomplete-output instead):
//   - "I will next...", "The next step is...", "Files:" followed by a plan.
//   - A RESOLUTION: decompose or "Preliminary size check" preamble.
//   - The summary is a numbered list of sub-tasks (the IMPLEMENT draft shape).
function hasEnvironmentEvidence(summary, result) {
  const s = (summary || '').toLowerCase();
  // Explicit failure phrases.
  const failurePhrases = [
    'could not connect', 'connection refused', 'command exited', 'exit code',
    'permission denied', 'disk full', 'no space left', 'network error',
    'ollama.*failed', 'ollama.*unreachable', 'tool.*failed', 'file op.*fail',
    'environment error', 'tool environment', 'sandbox.*fail',
  ];
  for (const phrase of failurePhrases) {
    if (new RegExp(phrase, 'i').test(s)) return true;
  }
  // Tool log error.
  const toolLog = Array.isArray(result && result.toolCallLog) ? result.toolCallLog : [];
  for (const call of toolLog) {
    if (call && typeof call.toolResult === 'string' && /error|fail|refused/i.test(call.toolResult)) {
      return true;
    }
    if (call && call.error) return true;
  }
  return false;
}

// Does the summary look like a decomposition draft (numbered list, "Files:" preamble,
// "Preliminary size check") rather than an actual implementation report?
function looksLikeDecompositionDraft(summary) {
  if (typeof summary !== 'string') return false;
  // "Preliminary size check" preamble is a strong signal.
  if (/preliminary\s+(size|estimate|complexity)\s+check/i.test(summary)) return true;
  // A plain numbered list followed by "Files:" with no code/diff.
  if (/^\s*\d+\.\s+.+$/m.test(summary) && /files\s*:?\s*$/im.test(summary)) return true;
  // RESOLUTION: decompose is itself a decomposition signal.
  if (/resolution:\s*decompose\b/i.test(summary)) return true;
  return false;
}

module.exports = {
  extractRequiredPaths,
  extractChangedPaths,
  checkImplementCompleteness,
  hasEnvironmentEvidence,
  looksLikeDecompositionDraft,
};
