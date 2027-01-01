'use strict';

// Custom apply for the adhoc source (Brain Dump #67) -- registered via
// updateTaskSource('adhoc', { apply: applyAdhocDiff }) in prompts.js, the same
// per-source extension point arch_discovery/arch_import/unused_export already use (see
// apply-task.js's writeArtifact()). Unlike every other Group A/B writer, there is no
// content to WRITE here -- adhoc-agentic-draft.js already produced a real unified diff
// (task.rawDiff) by editing an isolated git worktree directly; this function's only job
// is landing that diff onto the real repoRoot apply-task.js has already fetched/reset/
// branched by the time this runs.
//
// task.rawDiff empty (adhoc-agentic-draft.js's agentic call decided nothing needed to
// change, or something went wrong upstream) -- skipped, same {skipped, reason} shape
// apply-task.js already handles for applyBrainDumpSort/applyProjectSearchFindings/etc.
// Deliberately NOT gated on task.adhocResolution's own claim -- an empty diff always
// means "nothing to apply" regardless of what the model said, and a non-empty diff
// always goes through the normal git-apply + human-gated Apply click regardless of what
// the model said. See adhoc-agentic-draft.js's own comment on this.

const fs = require('fs');
const { becomeLastStep, cutLoses, cutsIntoChain, keepWhole, linkPiece, noCallerYetLine, filesOfPiece, addBeforeFiles, markSeparate, findAlreadyOnBase, alreadyOnMainLine } = require('./split-chain.js');
const { detectDefaultBranch } = require('./git-runner.js');
const { parentCriteria } = require('./split-covers.js');
const { createIntentFiles } = require('./decompose-premise-check.js');
const { allocateHubSerial, formatHubLabel, memberId, memberTitle } = require('./hub-serial.js');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { validPrerequisiteHubs } = require('./hub-prerequisites.js');
const { ownerGateFor } = require('./owner-gates.js');
const { validProposalFiles } = require('./proposal-files.js');
const { targetHintForFailure } = require('./apply-target-hint.js');
const { inferTestDependsOn, validateTestDependencies } = require('./lib/test-dependencies.js');
const { mergeTestsOnlyFolds, foldedText, filesWithFolded, isVerificationOnlyPiece } = require('./lib/tests-only-fold.js');
const { accountProposals } = require('./lib/proposal-accounting.js');
const { checkPieceContract } = require('./piece-contract-check.js');
const { checkRequestPaths } = require('./request-path-check.js');
const { extractAnchors } = require('./decompose-anchor.js');
const { logPipelineEvent } = require('./pipeline-history.js');

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const { gitTimeoutMs } = require('./lib/git-timeout.js');
const GIT_TIMEOUT_MS = gitTimeoutMs();   // AGENT_MANAGER_GIT_TIMEOUT_MS overrides the 60 s default

function slugify(str) {
  return str.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').replace(/[^a-z0-9]+/g, '-');
}

// 2026-12-03 (HUB1176 1/3): reconstructs the human-relevant context around a failed
// `git apply` from two sources -- git's own stderr (tells us which file and which hunk
// failed) and the patch body itself (tells us which base revision the diff was generated
// against, and which hunk headers it contained). Without this, a human reading
// "git apply failed: patch does not apply" has to open the patch file, find the
// corresponding hunk by trial and error, and guess which file git was complaining about
// (git's stderr sometimes only names the blob path, not the working-tree path).
//
// Git's error output follows a small number of well-known shapes:
//   error: <file>: patch does not apply
//   error: <file>: <description>
//   Hunk #N FAILED at <line> (<count> lines).
//   Hunk #N succeeded at <line>.  (in --check output, not failure)
//   git apply: <description>
// The patch itself carries the per-file headers (`diff --git a/x b/y`) and the per-hunk
// header (`@@ -oldStart,oldCount +newStart,newCount @@`). Correlating the two tells us
// which hunk of which file failed, and the diff header's `a/` side tells us the base
// revision's path.
function parseGitApplyError({ stderr, patch }) {
  const result = { file: null, baseRevision: null, hunkNumber: null };
  const stderrStr = (stderr || '').toString();
  const patchStr = (patch || '').toString();

  // 1. File: first `error: <path>: ...` line in stderr is the most informative.
  //    Git's format is `error: <file>: <description>` where <file> is the working-tree
  //    path (or a blob ref for renames). Use a capturing group so we extract just the
  //    file, not everything after the colon.
  const errorFileRe = /(?:^|\n)\s*error:\s*(?:<(?:blob|stash)>|([\w][\w./%-]*[\w])):\s*/;
  const firstErrorFile = errorFileRe.exec(stderrStr);
  if (firstErrorFile && firstErrorFile[1]) {
    result.file = firstErrorFile[1].trim();
  }

  // 2. Base revision: the `diff --git a/<base> b/<new>` header. The `a/` side is the
  //    version the patch was generated against. If the patch has multiple files, the
  //    first one is the most relevant (git's error already named it).
  const diffHeaderRe = /^diff --git a\/(\S+) b\/(\S+)/m;
  const diffMatch = diffHeaderRe.exec(patchStr);
  if (diffMatch) {
    result.baseRevision = diffMatch[1];
  }

  // 3. Hunk number: `Hunk #<N> ` is the canonical marker. If git says "Hunk #N FAILED
  //    at line <L> (<count> lines changed, <X> retained)", we have a precise failure.
  //    Otherwise fall back to counting @@ headers in the patch up to the failed file
  //    to give the user a "this was hunk N of file M" hint.
  const hunkFailRe = /Hunk #(\d+)/;
  const hunkMatch = hunkFailRe.exec(stderrStr);
  if (hunkMatch) {
    result.hunkNumber = parseInt(hunkMatch[1], 10);
  } else if (result.file && patchStr) {
    // No explicit hunk number in stderr -- count which hunk of the failed file the
    // error corresponds to by finding the failed file's first diff header and then
    // counting @@ hunks up to that point in the patch.
    const escapedFile = result.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fileHeaderRe = new RegExp(`^diff --git \\S+ b/${escapedFile}\\b`, 'm');
    const fileHeaderMatch = fileHeaderRe.exec(patchStr);
    if (fileHeaderMatch) {
      const patchUpToHere = patchStr.slice(0, fileHeaderMatch.index + fileHeaderMatch[0].length);
      const hunkHeaders = patchUpToHere.match(/^@@ /gm);
      if (hunkHeaders) {
        result.hunkNumber = hunkHeaders.length;
      }
    }
  }

  return result;
}

// 2026-12-03 (this task): detects whether a task's own text signals that code changes
// are expected. Used when the agentic draft produced no diff, to distinguish "the model
// correctly decided nothing needed to change" (noop) from "the model was supposed to
// edit files but produced nothing" (empty draft, should be blocked).
//
// Heuristic: look for file paths (with known code extensions) in the task text, OR
// imperative verbs like "add", "create", "edit", "fix", "implement" followed by file
// references. A task that says "write a doc" or "summarize X" without naming files is
// NOT expected to produce code.
const CODE_TASK_RE = /\b(?:add|create|edit|fix|implement|write|change|modify|update|replace|remove|delete|introduce|insert|extract|rename)\b[^.]{0,80}?\b([\w./-]+\.(?:js|ts|py|ps1|sh|rs|go|java|c|cpp|h|hpp|css|json|yaml|yml|toml))\b/i;
const FILES_LINE_RE = /^\s*(?:files?|targets?|scope)\s*[:=]\s*(.+)/im;

// 2026-12-19 (adhoc-split-prerequisite-name): discovers the first named export in a source file's text.
// Returns the export name (string) or null if no export is found. This is a matcher, not a cap -- it
// does not validate that the export is actually used or that the file is well-formed.
function discoverExportName(source) {
  if (!source || typeof source !== 'string') return null;
  // Match: export function NAME, export const NAME, export class NAME, export async function NAME
  const exportRe = /export\s+(?:function|const|class|async\s+function)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/;
  const match = exportRe.exec(source);
  if (match && match[1]) return match[1];
  // Match: module.exports = { NAME, ... } or module.exports.NAME
  const moduleExportRe = /module\.exports\s*=\s*\{([^}]+)\}/;
  const moduleMatch = moduleExportRe.exec(source);
  if (moduleMatch) {
    const keys = moduleMatch[1].split(',').map((k) => k.trim()).filter(Boolean);
    if (keys.length) return keys[0];
  }
  return null;
}

// 2026-12-19 (adhoc-split-prerequisite-name): builds the prerequisite line for a dependent piece.
// The line names the prerequisite's file and (if found) its exported symbol, so the lane can locate
// the merged code without guessing from a description.
// Returns one of three forms:
//   - "Prerequisite: <file> exports <exportName>" (file exists, export found)
//   - "Prerequisite: <file>; export not found in the file, read it to find the function" (file exists, no export)
//   - "Prerequisite: no declared file on the earlier piece; find it from the task text" (no file declared)
function prerequisiteLine({ file, exportName }) {
  if (!file) {
    return 'Prerequisite: no declared file on the earlier piece; find it from the task text';
  }
  if (exportName) {
    return `Prerequisite: ${file} exports ${exportName}`;
  }
  return `Prerequisite: ${file}; export not found in the file, read it to find the function`;
}

function taskExpectsCodeChanges(task) {
  if (!task) return false;
  const rawText = (task.rawText || task.title || task.implementResponse || '').toString();
  if (!rawText.trim()) return false;
  
  // Check for explicit "Files:" or similar line naming code files
  const filesMatch = FILES_LINE_RE.exec(rawText);
  if (filesMatch) {
    const fileList = filesMatch[1].split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    const codeFileRe = /\.(?:js|ts|py|ps1|sh|rs|go|java|c|cpp|h|hpp|css|json|yaml|yml|toml)$/i;
    if (fileList.some((f) => codeFileRe.test(f))) return true;
  }
  
  // Check for imperative code-change verbs followed by file paths
  if (CODE_TASK_RE.test(rawText)) return true;
  
  return false;
}

// 2026-09-11 (brain-dump #886): a deterministic backstop for a missed `after` link. The
// decompose prompt already tells the model to set "after": N "when the piece genuinely
// cannot start until that earlier one is merged -- e.g. it edits a file the earlier one
// creates" (local-agentic-write-draft.js) -- but two real incidents (draft-file-guard,
// apply-outcome-classifiers) show the model skipping it even when a LATER proposal's own
// rawText literally `require()`s the exact file path an EARLIER proposal's own title/
// rawText says it creates. Each sub-task then drafted independently against its own
// guess of the other's shape, producing two incompatible siblings -- caught only by luck,
// via a `git cherry-pick` add/add conflict during manual landing.
//
// Narrow and conservative on purpose: only fires on an earlier proposal matching
// "create/add/write/scaffold ... <path>.<ext>" (a real created-file claim, not a passing
// mention), and only links when a LATER proposal's rawText references the basename as code (a
// require()/import() string, an import-from string, or a path/file assignment; see
// referencesFileAsCode), so a passing prose mention never links -- the same "it edits a file the earlier one creates" case the prompt already
// names, just enforced mechanically when the model forgets it. Never overrides an
// `after` the model DID set.
const CREATED_FILE_RE = /\b(?:create|add|write|scaffold)\b(?:[^.\n]{0,60}?)\b([\w./-]+\.(?:js|ts|py|ps1|sh))\b/i;

// Links a later sub-task to an earlier creator only when the basename appears as code:
// inside a require()/import() call, an import ... from string, or a path/file assignment.
// A passing prose mention ("see draft-file-guard.js for the pattern") does not count.
function referencesFileAsCode(text, basename) {
  const esc = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const q = `['"][^'"\\n]*${esc}['"]`;
  const re = new RegExp(
    `\\b(?:require|import)\\s*\\(\\s*${q}|\\bfrom\\s+${q}|\\b(?:path|file|filePath|file_path)\\s*[:=]\\s*${q}`,
    'i'
  );
  return re.test(String(text));
}

// A whole-word mention of the basename anywhere in the piece's text (code or prose), e.g. "requires src/dependency-hygiene-review.js".
// Not preceded by a word char, '-' or '/'-continuation, and not followed by a word char, '-', or a '.' plus a word char (so "foo.js.bak" does not count).
function mentionsFile(text, basename) {
  const esc = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])${esc}(?![\\w-]|\\.\\w)`).test(String(text));
}

// The earlier pieces a proposal says it builds on: `after` as one index or a list of indices, read as given (anything else is no link).
function afterIndices(sub) {
  const raw = sub ? sub.after : undefined;
  return (Array.isArray(raw) ? raw : [raw]).filter((n) => Number.isInteger(n));
}

function inferMissingAfterLinks(subTasks) {
  // Keyed on the file's BASENAME, not its full path -- a wiring sub-task typically
  // `require()`s/`import`s the module by a relative path ("./draft-file-guard.js"), while
  // the creating sub-task names it repo-rooted ("src/draft-file-guard.js"); matching on
  // the shared basename catches both real incidents without needing exact path agreement.
  const createdBy = new Map(); // basename -> earliest sub-task index that creates it
  subTasks.forEach((sub, i) => {
    const m = CREATED_FILE_RE.exec(`${sub.title || ''} ${sub.rawText || ''}`);
    if (!m) return;
    const basename = m[1].split('/').pop();
    if (!createdBy.has(basename)) createdBy.set(basename, i);
  });
  return subTasks.map((sub, i) => {
    // Keep whatever `after` the model set; add each EARLIER sibling that creates a file this piece names.
    // Only earlier creators link, so every edge points backward and no dependency cycle can form.
    // Matches: code-style references (require/import/from) OR explicit dependency wording (requires/needs/depends on/consumes/imports).
    // A passing mention like "See X for the pattern" does NOT count -- must be a real dependency signal.
    const existing = afterIndices(sub);
    const added = [];
    for (const [basename, j] of createdBy) {
      if (j < i && !existing.includes(j) && !added.includes(j) && typeof sub.rawText === 'string' && (referencesFileAsCode(sub.rawText, basename) || namesFileAsDependency(sub.rawText, basename))) added.push(j);
    }
    if (!added.length) return sub;
    const all = [...existing, ...added];
    return { ...sub, after: all.length === 1 ? all[0] : all };
  });
}

// Dependency-wording detector: a piece that says "requires X", "needs X", "depends on X",
// "consumes X", "imports X", "uses X", or "use X" (case-insensitive) followed by a file basename. The wording
// must be a whole-word mention of the basename (not a substring of a longer identifier).
// Used to catch the case where a piece's text explicitly states a dependency on a sibling's
// output without using code syntax -- e.g. "Requires src/dependency-hygiene-review.js to be
// present" -- which `referencesFileAsCode` rejects because it isn't inside require()/import().
function namesFileAsDependency(text, basename) {
  const esc = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const depPhrase = '(?:requires|needs|depends\\s+on|consumes|imports|uses?|need)';
  // Up to 80 characters of the same sentence. A period inside a file name does not end it; a period before white space, or a blank line, does.
  const sameSentence = '(?:(?!\\.(?:\\s|$)|\\n[ \\t]*\\n)[\\s\\S]){0,80}?';
  const re = new RegExp(`\\b${depPhrase}\\b${sameSentence}(?<![\\w-])${esc}(?![\\w-]|\\.\\w)`, 'i');
  return re.test(String(text));
}

// The further files of a creating phrase that lists several: "create a.js and b.js", "add a.js, b.js, and c.js".
const NEXT_LISTED_FILE_RE = /[`'"]?\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)[`'"]?([\w./-]+\.(?:js|ts|py|ps1|sh))\b/iy;

function createdBasenames(text) {
  const m = CREATED_FILE_RE.exec(text);
  if (!m) return [];
  const files = [m[1]];
  NEXT_LISTED_FILE_RE.lastIndex = m.index + m[0].length;
  for (let next = NEXT_LISTED_FILE_RE.exec(text); next; next = NEXT_LISTED_FILE_RE.exec(text)) files.push(next[1]);
  return files.map((f) => f.split('/').pop());
}

// For each piece, scan its text for dependency phrases followed by a file basename. For each
// matched basename, find the earliest sibling whose text creates it (via CREATED_FILE_RE). If
// found and the sibling has a lower index, add the sibling's id to the piece's `dependsOn`
// array (if absent). Never touches `after`. Never overrides an existing `dependsOn` entry.
// Called from queueSubTasks after inferMissingAfterLinks so the `after`-based links are already
// in place; this layer only ADDS edges, never removes or rewrites them.
// `ids` is the parallel array of generated ids (same order as subTasks); needed because the
// function writes actual ids into `dependsOn`, not indices.
function addDependsOnFromDependencyWording(subTasks, ids) {
  // Rebuild the createdBy map the same way inferMissingAfterLinks does, but keyed on id
  // (not index) so the result can be written directly into dependsOn.
  const createdBy = new Map(); // basename -> { index, id } of earliest creator
  subTasks.forEach((sub, i) => {
    for (const basename of createdBasenames(`${sub.title || ''} ${sub.rawText || ''}`)) {
      if (!createdBy.has(basename)) createdBy.set(basename, { index: i, id: ids[i] });
    }
  });
  return subTasks.map((sub, i) => {
    if (typeof sub.rawText !== 'string') return sub;
    const existingDeps = Array.isArray(sub.dependsOn) ? [...sub.dependsOn] : [];
    let changed = false;
    for (const [basename, creator] of createdBy) {
      if (creator.index >= i) continue; // only earlier creators
      if (existingDeps.includes(creator.id)) continue; // already linked
      if (namesFileAsDependency(sub.rawText, basename)) {
        existingDeps.push(creator.id);
        changed = true;
      }
    }
    if (!changed) return sub;
    return { ...sub, dependsOn: existingDeps };
  });
}

// 2026-08-24: applies a RESOLUTION: decompose draft (adhoc-agentic-draft.js) by writing
// each proposed sub-task into queue/adhoc/, the exact schema/location queue-adhoc-task.js
// already uses -- nextAdhocTask() (task-sources.js) force-overrides domain/source to
// 'adhoc'/'manual' on anything it picks up from there regardless of what the file itself
// says, so there's no need to set them here. No git branch/commit involved (same as any
// other skipped apply) -- this is pipeline bookkeeping, not a code change.
// Returns [{ id, title }] (2026-09-02: was [id] -- the coordinator parent needs titles for
// its checklist). A proposal's optional `after: N` (N = index of an EARLIER sub-task, so
// the graph is a DAG by construction) becomes a real dependsOn edge -- isDependencySatisfied
// (task-sources.js) then holds that child in queue/adhoc/ until the earlier one is MERGED.
// premiumPriority propagation (2026-09-07, Grimmethy: "This decompose should be the
// absolute highest priority job and we need a way to make sure it stays that way until
// completion" -- confirmed live: the real task this was built for hit exactly this gap.
// Its own decompose split produced 2 fresh child tasks with no premiumPriority at all,
// silently dropping back to ordinary priority the moment the parent (which no longer
// gets claimed itself -- it becomes a coordinator hub) stopped being the thing actually
// doing the work. Required a manual re-stamp on both children to keep the original
// intent. A parent that was flagged premium clearly wants ITS descendants prioritized
// too -- decomposition is supposed to be transparent to that intent, not reset it.
// 2026-09-12 (screaminggoatclubmt, real live incident: a 2-piece decompose split "add a
// comment" and "run the test suite to confirm it" into TWO separate sub-tasks -- the
// second had no code delta of its own to offer any diff-producing tier, ever, and got
// auto-linked via inferMissingAfterLinks to a dependsOn edge on the first that it didn't
// actually need (a comment cannot change whether a pre-existing test suite passes),
// producing a task that could structurally never complete and a dependency that could
// deadlock an unsupervised run -- see softDependsOn's own header for that half of the
// incident). Root cause: the decompose prompt only has vocabulary for code-change-shaped
// pieces ("touch ONE file"), nothing for "this piece is a verification checkpoint on a
// sibling's change, not new work of its own" -- so the model, following the ORIGINAL
// brain-dump's own "should confirm" phrasing, made that checkpoint its own task instead
// of folding it into the code-change piece's acceptance criteria.
//
// Deliberately conservative (high precision over high recall, same discipline
// CREATED_FILE_RE above already uses): only classifies a proposal as verification-only
// when its TITLE's leading verb is confirm/verify/check/etc. AND the title contains NO
// code-change verb anywhere -- "Add verification comment to X" still correctly reads as
// a real code-change task (leading verb "Add") even though the word "verification"
// appears in it; only "Run X to confirm" / "Verify Y" / "Check Z" survive both filters.
// Checked against the TITLE only, not the full rawText, since rawText commonly mentions
// a code-change verb in passing ("...so a follow-up pass can fix the guard") without
// this piece itself doing that work -- the title is the short, deliberately-imperative
// summary the decompose prompt already asks for, a far more reliable intent signal.
// "gate"/"guard" deliberately excluded: both are extremely common NOUNS in this
// codebase's own vocabulary ("the guard", "the gate") -- caught live via
// 2026-09-27 (HUB0119 2/4): a sub-task proposal whose title/description DISPOSES a
// brain-dump entry (file/route/classify/archive/reject/approve/triage it) is a
// brain_dump_disposition task, not adhoc work -- apply-task.js's brain_dump_disposition
// branch (HUB0119 3/4) owns it. Same high-precision discipline as CREATED_FILE_RE and
// VERIFICATION_LEAD_RE above: a disposition verb must stand close before the entry ID
// (bounded `[^.\n]` window -- never crosses a sentence boundary, so a passing mention of
// "bd-..." elsewhere in the text never fires), and the ID must carry the brain-dump
// entry format ("bd-" + 13-digit ms epoch, cf. `adhoc-brain-dump-<id>-<ts>` in
// apply-group-a-brain-dump.js -- 6+ digits would also accept unrelated hex strings).
// Capture group 1 is the entryId.
// 2026-10-26 follow-up (verified by executing the old pattern): the first version (a disposition verb followed by ANY text within 60 characters
// of the id) missed the very wording the hub was filed for ('Mark brain-dump entry bd-... resolved with this evidence', 'Record verification on
// brain dump bd-...', 'Close bd-... as actioned') and matched real code work ('File the fix for the bug reported in bd-... in src/x.js',
// 'Route the GPU lease through arbiter; see bd-...'), which then reached closeBrainDumpEntryResolved with no code change. Now the proposal must
// START a line with the disposition verb and reach the id through nothing but filler words (the, this, entry, brain-dump, on, for, of, as,
// verification, evidence, note), so any other noun between the verb and the id means it is work, not a disposition.
const BRAIN_DUMP_DISPOSITION_RE = /^\s*(?:please\s+)?(?:file|route|classify|archive|reject|approve|triage|mark|record|close|resolve|dismiss)\b(?:\s+(?:the|this|a|an|on|for|of|as|brain-dump|brain\s+dump|entry|note|verification|evidence))*\s+bd-(\d{13})\b/im;

// HUB0567: overlap warning for queue writes. A new piece whose (file, route) matches an open hub piece gets a warning naming that hub, e.g. 'overlaps HUB0542 piece 02'. The matcher is find_overlaps in python/dashboard/queue_overlap.py, run as a subprocess. A warning never blocks a write. Route is the record's domain.
const OVERLAP_CHILD_STATES = ['adhoc', 'derived', 'pending', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'research', 'drafting', 'done'];
const { spawnSync: overlapSpawnSync } = require('child_process');

function overlapFilesOf(record) {
  const text = String((record && record.promptContext && record.promptContext.rawText) || '');
  const m = /^Files:\s*(.+)$/im.exec(text);
  if (!m) return [];
  return m[1].split(',').map((f) => f.trim()).filter(Boolean);
}

function findChildRecord(pipelineDir, id) {
  for (const state of OVERLAP_CHILD_STATES) {
    const file = path.join(pipelineDir, 'queue', state, `${id}.json`);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return null;
}

function overlapWarningsFor(pipelineDir, newRecords) {
  const warnings = [];
  const coordDir = path.join(pipelineDir, 'queue', 'coordinating');
  if (!fs.existsSync(coordDir)) return warnings;
  const pairs = [];
  for (const rec of newRecords) for (const f of overlapFilesOf(rec)) pairs.push([f, rec.domain || '']);
  if (!pairs.length) return warnings;
  const pieces = [];
  for (const name of fs.readdirSync(coordDir).filter((n) => n.endsWith('.json'))) {
    let hub;
    try { hub = JSON.parse(fs.readFileSync(path.join(coordDir, name), 'utf8')); } catch (e) { warnings.push(`overlap check unavailable: skipped ${name} (${e.message})`); continue; }
    for (const sub of Array.isArray(hub.subTasks) ? hub.subTasks : []) {
      let child = null;
      try { child = findChildRecord(pipelineDir, sub.id); } catch (e) { warnings.push(`overlap check unavailable: skipped ${sub.id} (${e.message})`); continue; }
      if (!child) continue;
      const seq = /^HUB\d{4}-(\d{2})/.exec(String(sub.id || ''));
      for (const f of overlapFilesOf(child)) pieces.push({ hub_id: hub.id, file: f, route: child.domain || '', status: sub.status || '', seq: seq ? seq[1] : '' });
    }
  }
  if (!pieces.length) return warnings;
  const script = "import json,sys\nsys.path.insert(0, sys.argv[1])\nfrom queue_overlap import find_overlaps\nd = json.load(sys.stdin)\nres = find_overlaps([tuple(p) for p in d['pairs']], d['pieces'])\nprint(json.dumps([[h, p] for h, p in res]))\n";
  const matcherDir = path.join(__dirname, '..', 'python', 'dashboard');
  const run = overlapSpawnSync('python3', ['-I', '-c', script, matcherDir], { input: JSON.stringify({ pairs, pieces }), encoding: 'utf8', timeout: 10000 });
  if (run.error || run.status !== 0) {
    const why = run.error ? run.error.message : `exit ${run.status}: ${String(run.stderr || '').trim().slice(0, 200)}`;
    warnings.push(`overlap check unavailable: ${why}`);
    return warnings;
  }
  let matches;
  try { matches = JSON.parse(run.stdout); } catch (e) { warnings.push(`overlap check unavailable: bad matcher output (${e.message})`); return warnings; }
  for (const [hubId, piece] of matches) warnings.push(`overlaps ${hubId} piece ${piece.seq || '?'}`);
  return warnings;
}

function queueSubTasks(rawSubTasks, pipelineDir, parentTaskId, parentTask, { plain = false } = {}) {
  // The parent's Feature Forge feature, copied onto every piece (FF-1/1e part B). Only when the parent has one; the claim order also resolves it
  // from the hub record at claim time (src/feature-rank.js resolveFeatureSlug), so a piece created before this still ranks with its feature.
  const parentSlug = parentTask && typeof parentTask.featureSlug === 'string' && parentTask.featureSlug.trim() ? parentTask.featureSlug.trim() : null;
  // Contract check (src/piece-contract-check.js): a piece whose instruction sentence tells the implementer
  // to use a field/flag/provider/option that no SHARED CONTRACT signature declares is refused before anything
  // is written. Runs before allocateHubSerial, so a refused piece never takes a serial or reaches the write loop.
  const refused = [];
  const admittedRaw = [];
  const admittedFromRaw = new Map(); // original proposal index -> admitted index
  (Array.isArray(rawSubTasks) ? rawSubTasks : []).forEach((sub, i) => {
    const contract = checkPieceContract(sub && sub.rawText);
    if (contract) {
      refused.push({ verdict: 'blocked', reason: 'text-contradiction: a piece tells the implementer to use a field/flag/provider/option that its SHARED CONTRACT does not declare', excerpt: contract.quotes });
      return;
    }
    admittedFromRaw.set(i, admittedRaw.length);
    admittedRaw.push(sub);
  });
  // `after` indices name positions in the ORIGINAL proposal list; re-map them onto the admitted list.
  // A link to a refused piece is dropped -- that piece is never queued, so there is nothing to wait on.
  const remappedRaw = admittedRaw.map((sub) => {
    if (!afterIndices(sub).length) return sub;
    const mapped = afterIndices(sub).map((n) => admittedFromRaw.get(n)).filter((n) => n !== undefined);
    const { after, ...rest } = sub;
    return mapped.length ? { ...rest, after: Array.isArray(after) ? mapped : mapped[0] } : rest;
  });
  const subTasks = inferMissingAfterLinks(remappedRaw);
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  fs.mkdirSync(adhocDir, { recursive: true });
  // HUB#### serial (hub-serial.js): every member's id and title carries its hub's label so a member is recognisable as part of a hub.
  // `plain` (a chain cut from a request): ordinary task ids and titles, no hub serial.
  // The hub serial and member ids are allocated after the fold (below), so a split that folds down to one piece takes no hub serial.

  // Fold targets computed BEFORE any file is written, so a surviving sub-task's own
  // record already carries every criterion folded into it. A verification-only proposal
  // folds onto its declared `after` target when it has one, else the immediately
  // preceding proposal (both always point to an earlier, already-resolved index, so a
  // single forward pass is enough -- no fold ever needs to look ahead). Walks through an
  // already-folded target to the nearest SURVIVING one, so a chain of verification-only
  // proposals in a row still lands on one real task rather than being silently dropped.
  const foldTargets = new Map(); // sub-task index -> surviving target index it folds into
  subTasks.forEach((sub, i) => {
    if (!isVerificationOnlyPiece(sub)) return;
    let targetIndex = Number.isInteger(sub.after) && sub.after >= 0 && sub.after < i ? sub.after : (i > 0 ? i - 1 : null);
    while (targetIndex !== null && foldTargets.has(targetIndex)) targetIndex = foldTargets.get(targetIndex);
    if (targetIndex !== null && targetIndex !== i) foldTargets.set(i, targetIndex);
    // targetIndex === null (a verification-only proposal with nothing earlier to fold
    // onto, e.g. it's sub-task 0) is left un-folded on purpose -- it becomes its own
    // task same as before this fix, the one case this mechanism cannot improve on.
  });

  // A tests-only piece is folded into the code piece it tests, forward when it was planned first; its text and files join the target's own (src/lib/tests-only-fold.js).
  const { testsFolds, into: testsFoldedInto } = mergeTestsOnlyFolds(subTasks, foldTargets, isVerificationOnlyPiece);

  const extraCriteria = new Map(); // surviving index -> string[] folded in from siblings
  foldTargets.forEach((targetIndex, i) => {
    if (testsFolds.has(i)) return; // its text went into the target's own task text below
    const list = extraCriteria.get(targetIndex) || [];
    list.push(subTasks[i].rawText);
    extraCriteria.set(targetIndex, list);
  });

  // The parent's acceptance lines each step must meet (its Covers: line, plan-units.js): written into that step's own stated acceptance, so the step is held
  // to them. A piece folded into another hands its lines to the piece it folded into.
  const parentLines = parentTask ? parentCriteria(parentTask) : [];
  const coveredLines = new Map(); // surviving index -> parent acceptance lines it must meet
  subTasks.forEach((sub, j) => {
    if (!Array.isArray(sub.covers)) return;
    let target = j;
    while (foldTargets.has(target)) target = foldTargets.get(target);
    for (const n of sub.covers) {
      const line = parentLines[n - 1];
      const list = coveredLines.get(target) || [];
      if (line && !list.includes(line)) coveredLines.set(target, [...list, line]);
    }
  });

  // A split is a chain of separate tasks (split-chain.js): every surviving piece (two or more) depends on the one before it, in proposal
  // order, so a piece the model did not link can never draft without the earlier work. A NESTED split of a piece that is already on a
  // hub's shared branch keeps that branch, taking the parent's slot in the sequence.
  const survivingIndices = subTasks.map((_, i) => i).filter((i) => !foldTargets.has(i));
  // A split that folds down to ONE surviving piece is one task, not a hub (a hub of one piece is the waste this fixes): it is queued as an ordinary
  // task, its folded tests text joined in by foldedText below, and it takes no hub serial.
  const solo = !plain && survivingIndices.length === 1;
  if (solo) plain = true;
  const hubSerial = plain ? null : allocateHubSerial(pipelineDir);
  const hubLabel = plain ? null : formatHubLabel(hubSerial);
  const stamp = Date.now();
  const ids = subTasks.map((sub, i) => (plain ? `adhoc-${slugify(sub.title).slice(0, 80)}-${stamp}-${i + 1}` : memberId(hubLabel, i + 1, slugify(sub.title))));
  // Dependency-wording pass: a piece that says "requires X" / "needs X" / "depends on X" /
  // "consumes X" / "imports X" followed by a file basename gets that file's creator added to
  // its `dependsOn`. Runs after ids are computed (the function writes actual ids, not indices)
  // and before depsOf (so the links flow into the dependsOn the record eventually gets).
  const withDependencyLinks = addDependsOnFromDependencyWording(subTasks, ids);
  const chained = survivingIndices.length >= 2;
  const nested = parentTask && parentTask.stacked && parentTask.stacked.branch ? parentTask.stacked : null;
  const chainBranch = nested ? nested.branch : `agent/decompose-${slugify(parentTaskId)}`;
  const firstSeq = nested ? (Number(nested.seq) || 1) : 1;
  const chainTotal = (nested ? (Number(nested.total) || firstSeq) - 1 : 0) + survivingIndices.length;
  const seqOf = new Map();
  const prevOf = new Map();
  // Independent pieces (parallel pieces): when the proposal gives any dependency information, each piece waits only for the pieces it names in
  // `after` (all of them merged), plus any earlier piece that names the same file, plus any earlier piece whose file the piece names with dependency
  // wording. A piece naming none starts its own branch from main. A proposal with no dependency information at all, and a nested split on a hub's
  // shared branch, keep the chain above.
  const depsOf = new Map(); // surviving index -> surviving indices it waits for
  const independent = !nested && survivingIndices.some((i) => afterIndices(withDependencyLinks[i]).length > 0);
  if (independent) {
    const filesOf = (i) => validProposalFiles(filesWithFolded(withDependencyLinks[i], testsFoldedInto.get(i))) || [];
    survivingIndices.forEach((i) => {
      const deps = new Set();
      for (const a of afterIndices(withDependencyLinks[i])) {
        let target = a;
        while (foldTargets.has(target)) target = foldTargets.get(target);
        if (target >= 0 && target < i) deps.add(target);
      }
      // Dependency-wording links: convert ids back to indices.
      const depIds = Array.isArray(withDependencyLinks[i].dependsOn) ? withDependencyLinks[i].dependsOn : [];
      for (const depId of depIds) {
        let depIdx = ids.indexOf(depId);
        while (foldTargets.has(depIdx)) depIdx = foldTargets.get(depIdx);
        if (depIdx >= 0 && depIdx < i) deps.add(depIdx);
      }
      const mine = filesOf(i);
      for (const j of survivingIndices.filter((n) => n < i)) {
        if (filesOf(j).some((f) => mine.includes(f))) deps.add(j);
      }
      depsOf.set(i, [...deps]);
    });
  }
  survivingIndices.forEach((i, k) => {
    seqOf.set(i, firstSeq + k);
    if (independent) {
      // Sequential: the piece names an `after`, or it shares a file with the piece immediately before it. Only those get prevId (and so the step note).
      const prev = k > 0 ? survivingIndices[k - 1] : null;
      const sequential = afterIndices(withDependencyLinks[i]).length > 0 || (prev !== null && depsOf.get(i).includes(prev));
      if (sequential && depsOf.get(i).length) prevOf.set(i, depsOf.get(i)[0]);
    }
    else if (k > 0) prevOf.set(i, survivingIndices[k - 1]);
  });

  // Test-dependency edges (src/lib/test-dependencies.js): a "tests" child is linked to the
  // sibling whose behavior it exercises. Runs on id-bearing proposals before any record is written.
  const withIds = subTasks.map((sub, i) => ({ ...sub, id: ids[i] }));
  const inferred = inferTestDependsOn(withIds);
  const validation = validateTestDependencies(inferred.proposals);
  if (!validation.ok) throw new Error(`test-dependency validation failed: ${validation.errors.join('; ')}`);
  const testDependsOn = new Map(); // surviving child index -> sibling id it must wait on
  inferred.proposals.forEach((p, i) => {
    if (!p.dependsOn || foldTargets.has(i)) return;
    const targetIndex = ids.indexOf(p.dependsOn);
    if (targetIndex < 0 || foldTargets.has(targetIndex)) return;
    testDependsOn.set(i, p.dependsOn);
  });
  const testDependencyUnresolved = inferred.unresolved.slice(); // ambiguous tests children left with no edge

  // A step that is split again may still hold the earlier work it was given (priorPartialDiff): it moves to the new first step.
  const earlier = parentTask && (parentTask.carriedPartialDiff || (plain && parentTask.priorPartialDiff));
  const carriedDiff = typeof earlier === 'string' && earlier.trim() ? earlier : null;
  // Steps cut from a step stay under the original request, so its chain lists all of them.
  const chainOf = (plain && parentTask.promptContext && parentTask.promptContext.decomposedFrom) || parentTaskId;
  const queued = [];
  // Paths every surviving piece of this split says it creates. Each piece gets the others' paths as siblingFilesToCreate, so the
  // staleness check can suppress a citation of a file a sibling creates (the decomposedFrom field is a plain chain id, not a pieces list).
  const allCreatedByPieces = new Set();
  subTasks.forEach((s, i) => { if (!foldTargets.has(i)) for (const f of createIntentFiles(s.rawText)) allCreatedByPieces.add(f); });
  const ownerGates = []; // pieces that wait on the owner (owner-gates.js)
  subTasks.forEach((sub, i) => {
    if (foldTargets.has(i)) return; // folded into a sibling's acceptanceCriteria instead of becoming its own no-diff-possible task
    // HUB0119 2/4: a brain-dump DISPOSITION proposal (BRAIN_DUMP_DISPOSITION_RE above) is
    // routed to domain 'brain_dump_disposition' (apply-task.js owns that branch) INSTEAD
    // of becoming an adhoc/decompose sub-task -- it disposes an entry, it has no code diff
    // of its own. Checked BEFORE any adhoc record is built, so a matching proposal never
    // lands on the adhoc/decompose queue as domain 'adhoc'.
    const brainDumpDisposal = BRAIN_DUMP_DISPOSITION_RE.exec(`${sub.title || ''}\n${sub.rawText || ''}`);
    if (brainDumpDisposal) {
      const routed = {
        id: ids[i],
        domain: 'brain_dump_disposition',
        source: 'manual',
        title: sub.title,
        payload: { entryId: brainDumpDisposal[1], evidenceText: String(sub.rawText || sub.title || '').trim() },
        promptContext: { rawText: sub.rawText, decomposedFrom: parentTaskId },
      };
      if (parentTask && parentTask.premiumPriority) routed.premiumPriority = true;
      if (parentSlug) routed.featureSlug = parentSlug;
      fs.writeFileSync(path.join(adhocDir, `${ids[i]}.json`), JSON.stringify(routed, null, 2) + '\n');
      queued.push({ id: ids[i], title: sub.title });
      return;
    }
    const record = {
      id: ids[i],
      domain: 'adhoc',
      source: 'manual',
      title: solo ? sub.title : plain ? `${sub.title} (step ${survivingIndices.indexOf(i) + 1} of ${survivingIndices.length})` : memberTitle(hubLabel, survivingIndices.indexOf(i) + 1, survivingIndices.length, sub.title),
      promptContext: { rawText: foldedText(sub.rawText, testsFoldedInto.get(i)), decomposedFrom: chainOf },
    };
    // Paths this piece says it will create: the staleness check reads them so a citation of a not-yet-existing file is not a stale premise.
    record.promptContext.filesToCreate = createIntentFiles(sub.rawText);
    const ownFiles = new Set(record.promptContext.filesToCreate);
    record.promptContext.siblingFilesToCreate = [...allCreatedByPieces].filter((f) => !ownFiles.has(f));
    if (coveredLines.has(i)) record.promptContext.acceptanceCriteria = coveredLines.get(i);
    if (testsFoldedInto.has(i)) record.foldedTestsPieces = testsFoldedInto.get(i).map((f) => String(f.title || ''));
    // Work an earlier pass of the parent already landed (agentic-draft-common.js carriedPartialDiff): the pieces describe what REMAINS on top
    // of it, so the FIRST piece's worktree starts from it (applied as uncommitted changes) and every later piece stacks on the result.
    const testDep = testDependsOn.get(i);
    if (testDep) {
      const existingDeps = Array.isArray(record.dependsOn) ? record.dependsOn : [];
      if (!existingDeps.includes(testDep)) record.dependsOn = [...existingDeps, testDep];
    }
    if (carriedDiff && i === survivingIndices[0]) {
      record.priorPartialDiff = carriedDiff;
      record.promptContext.rawText = `PRIOR WORK ALREADY APPLIED: an earlier pass of the parent task made some of this change. Those edits are applied to your worktree as uncommitted changes -- run git diff to see them, and do NOT redo them. Your job is the part below, on top of them.\n\n${sub.rawText}`;
    }
    // The piece's declared scope as the gate-readable `Files:` line (proposal-files.js); never added when the text already has one.
    const declared = validProposalFiles(filesWithFolded(sub, testsFoldedInto.get(i)));
    if (declared && !/^Files:/im.test(record.promptContext.rawText)) record.promptContext.rawText += `\nFiles: ${declared.join(', ')}`;
    // 2026-12-19 (adhoc-split-prerequisite-name): name the prerequisite's file and export in the dependent piece's text, so the lane can locate the merged code.
    const depIndices = depsOf.get(i) || [];
    if (depIndices.length) {
      const prereqLines = [];
      depIndices.forEach((j) => {
        // Get the file from the earlier piece's declared files
        const earlierFiles = validProposalFiles(filesWithFolded(subTasks[j], testsFoldedInto.get(j))) || [];
        const file = earlierFiles[0]; // Use the first declared file
        if (!file) {
          prereqLines.push(prerequisiteLine({ file: null }));
          return;
        }
        // Try to read the file from the checkout
        const filePath = path.join(pipelineDir, 'queue', 'adhoc', '..', file);
        let exportName = null;
        try {
          if (fs.existsSync(filePath)) {
            const source = fs.readFileSync(filePath, 'utf8');
            exportName = discoverExportName(source);
          }
        } catch (e) {
          // File read failed, leave exportName as null
        }
        prereqLines.push(prerequisiteLine({ file, exportName }));
      });
      if (prereqLines.length) {
        record.promptContext.rawText += `\n\nPrerequisites:\n${prereqLines.join('\n')}`;
      }
    }
    // Decompose citations survive file edits as a text anchor (decompose-anchor.js), never as a bare line number: the anchor is read from the
    // final rawText, after the Files:/Prerequisites: appends, and a piece with no extractable span gets no anchor at all.
    const pieceAnchors = extractAnchors(String(record.promptContext.rawText || ''));
    if (pieceAnchors.length) record.promptContext.anchor = pieceAnchors[0];
    if (chained && linkPiece(record, { nested, branch: chainBranch, seq: seqOf.get(i), total: chainTotal, step: survivingIndices.indexOf(i) + 1, steps: survivingIndices.length, prevId: prevOf.has(i) ? ids[prevOf.get(i)] : null })) markSeparate(parentTask);
    // A step with no chain note whose new files a later step names says so (split-chain.js noCallerYetLine).
    if (chained && !nested && !/of a chain/i.test(record.promptContext.rawText)) {
      const at = survivingIndices.indexOf(i);
      const root = record.generatedForRepoRoot || (parentTask && parentTask.generatedForRepoRoot);
      const line = noCallerYetLine({
        step: at + 1, steps: survivingIndices.length, files: filesOfPiece(declared, record.promptContext.rawText),
        later: survivingIndices.slice(at + 1).map((j) => ({ text: subTasks[j].rawText, files: filesOfPiece(validProposalFiles(subTasks[j].files), subTasks[j].rawText) })),
        exists: (f) => !!root && fs.existsSync(path.join(root, f)),
      });
      if (line) record.promptContext.rawText = addBeforeFiles(record.promptContext.rawText, line);
    }
    if (independent) {
      // Every prerequisite, plus a tests-child's sibling; none when the piece is independent.
      const waits = [...new Set([...(depsOf.get(i) || []).map((j) => ids[j]), ...(testDep ? [testDep] : [])])];
      if (waits.length) record.dependsOn = waits; else delete record.dependsOn;
    }
    const extra = extraCriteria.get(i);
    if (extra && extra.length) record.acceptanceCriteria = extra;
    // The first step of a plain chain waits for whatever the request itself waited for.
    if (plain && i === survivingIndices[0]) {
      if (parentTask.dependsOn && parentTask.dependsOn.length) record.dependsOn = [...parentTask.dependsOn];
      if (parentTask.prerequisiteHubs) record.prerequisiteHubs = parentTask.prerequisiteHubs;
    }
    if (parentTask && parentTask.premiumPriority) record.premiumPriority = true;
    // HUB1138-02: a piece inherits its parent's split depth plus one, so a chain of splits stays bounded by
    // src/local-agentic-write-draft.js MAX_AUTO_DECOMPOSE (runGiveUpSplit refuses at autoDecomposeCount >= MAX_AUTO_DECOMPOSE). Before this, every
    // piece started at 0 and a leaf could be re-split into a hub of one piece again and again (nine times seen, 2026-12-02). decomposeBlockCount is
    // NOT inherited: it counts this task's own decompose-without-usable-JSON passes, and inheriting it would trigger a give-up split on a piece's first miss.
    record.autoDecomposeCount = (Number(parentTask && parentTask.autoDecomposeCount) || 0) + 1;
    if (parentSlug) record.featureSlug = parentSlug;   // FF-1/1e part B: a piece carries its parent's Feature Forge feature from creation
    const prereq = validPrerequisiteHubs(sub.prerequisiteHubs); // hubs whose MERGE this piece waits for (hub-prerequisites.js)
    if (prereq) record.prerequisiteHubs = prereq;
    fs.writeFileSync(path.join(adhocDir, `${ids[i]}.json`), JSON.stringify(record, null, 2) + '\n');
    queued.push({ id: ids[i], title: record.title });
    const gate = ownerGateFor({ id: ids[i], title: record.title, rawText: record.promptContext.rawText });
    if (gate) ownerGates.push(gate);
  });
  queued.ownerGates = ownerGates;
  queued.hubSerial = hubSerial;
  queued.hubLabel = hubLabel;
  queued.testDependencyUnresolved = testDependencyUnresolved;
  queued.blocked = refused;
  // HUB0567: overlap warnings name open hub pieces that already cover the same (file, route). Never blocks the write.
  try {
    queued.warnings = overlapWarningsFor(pipelineDir, queued.map((t) => findChildRecord(pipelineDir, t.id)).filter(Boolean));
  } catch (e) {
    queued.warnings = [`overlap check unavailable: ${e.message}`];
  }

  // Build the folds array for accounting: one entry per verification-folded or tests-folded proposal,
  // with title and reason in the form 'folded-into:<target title>'.
  const folds = [];
  foldTargets.forEach((targetIndex, i) => {
    const sub = subTasks[i];
    if (!sub || !sub.title) return;
    const targetSub = subTasks[targetIndex];
    const targetTitle = targetSub && targetSub.title ? targetSub.title : 'unknown';
    folds.push({ title: sub.title, reason: `folded-into:${targetTitle}` });
  });
  // Tests-only folds are already in foldTargets (mergeTestsOnlyFolds), so the loop above records
  // each one under its own title. Iterating testsFoldedInto here logged the kept code piece instead.
  queued.folds = folds;

  // Record dropped proposals (refused, verification-folded, tests-folded) in pipeline history.
  // One history line per dropped proposal, naming its title and reason.
  const historyDir = path.join(pipelineDir, 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  for (const r of refused) {
    const title = r.title || r.excerpt || 'unknown';
    const reason = r.reason || 'refused';
    logPipelineEvent(pipelineDir, 'proposal-dropped', { title, reason, decomposedFrom: parentTaskId });
  }
  for (const f of folds) {
    logPipelineEvent(pipelineDir, 'proposal-dropped', { title: f.title, reason: f.reason, decomposedFrom: parentTaskId });
  }

  return queued;
}

// candidateSplitToSubTasks / applyCandidateSplitAsHub (a hub-routed candidate-fulfillment
// split, task.candidateSplitRoute === 'hub') moved to the agent-manager-hub-tasks plugin
// (S4b of the hub-tasks extraction, 2026-09-25) -- see that repo's src/candidate-split-hub.js.
// They only ever depended on queueSubTasks (below), which stays here as the hub kernel
// primitive until S5. lib/apply-core.js's writeArtifact now dispatches through
// candidate-split-hub-route.js's swap point instead of requiring this file directly.

const { runAcceptanceCommand } = require('./acceptance-command-gate.js');

// Reads a file as the base branch has it: `git show <base>:<file>`, read-only. The branch name is looked up on each read, so no git runs until a read is needed.
function baseFileReader(repoRoot) {
  return (file) => execFileSync('git', ['show', `${detectDefaultBranch(repoRoot)}:${file}`], { cwd: repoRoot, encoding: 'utf8', env: GIT_ENV, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
}

function buildDecomposedPlan(task, pipelineDir, readBaseFile) {
  const subTasks = Array.isArray(task.subTaskProposals) ? task.subTaskProposals : [];
  if (!subTasks.length) {
    return { skipped: true, reason: 'RESOLUTION: decompose but no sub-task proposals survived to apply time -- nothing queued' };
  }
  // A piece that only builds a function the base branch already exports is dropped before anything is filed (split-chain.js findAlreadyOnBase).
  const gate = findAlreadyOnBase(subTasks, readBaseFile);
  const noteGate = (detail) => { task.history = [...(Array.isArray(task.history) ? task.history : []), { stage: 'already-on-main-check', at: new Date().toISOString(), detail }]; };
  for (const d of gate.dropped) noteGate(`dropped ${d.name} in ${d.file}: already on main`);
  for (const f of gate.readFailures) noteGate(`could not read ${f.file} on the base branch: piece for ${f.name} kept`);
  let pieces = subTasks;
  let alreadyLines = [];
  if (gate.dropped.length && gate.kept.length) {
    pieces = gate.kept;
    alreadyLines = gate.dropped.map(alreadyOnMainLine);
  } else if (gate.dropped.length) {
    noteGate('every piece already on main: the split is kept as filed');
  }
  // A chain whose pieces lost one to the gate names its first step, so the step text reads `Step 1 of N` (the chain note names the rest).
  if (gate.dropped.length && pieces.length > 1) {
    const total = pieces.length;
    pieces = pieces.map((p, i) => (i === 0 ? { ...p, rawText: `Step 1 of ${total}. ${p.rawText}` } : p));
  }
  // A hub of ONE sub-task is the same work again: it adds a lane draft, two reviews,
  // and a coordinating record, and nothing is built. When decompose yields exactly one
  // sub-task, skip the hub and proceed to implement with the sub-task's sharper text.
  // This applies to hub pieces and to ordinary pieces alike.
  if (pieces.length === 1) {
    const only = pieces[0];
    const single = alreadyLines.length ? { ...only, rawText: `${only.rawText}\n\n${alreadyLines.join('\n')}` } : only;
    return {
      kind: 'one-piece',
      subTask: single,
      task,
      reason: `Decompose yielded one piece, building it directly: ${single.title}`,
    };
  }
  if (cutsIntoChain(task)) return cutRequestIntoChain(task, pieces, pipelineDir);
  const queued = queueSubTasks(pieces, pipelineDir, task.id, task);
  // The diff now lives on the first piece; the hub record must not keep a second, large copy.
  if (task.carriedPartialDiff) { task.carriedPartialDiffChars = task.carriedPartialDiff.length; delete task.carriedPartialDiff; }
  // Account for dropped proposals: how many came in, how many pieces went out, which were dropped and why.
  const children = queued.map((t) => ({ title: t.title }));
  const refusedForAccounting = (queued.blocked || []).map((r) => ({ title: r.title || r.excerpt || 'unknown', reason: r.reason || 'refused' }));
  const accounting = accountProposals({ proposals: pieces, children, refused: refusedForAccounting, folds: queued.folds || [] });
  // The parent does NOT go to done/ -- it becomes a coordinator in queue/coordinating/,
  // tracking its children on a checklist and auto-completing (coordinator-sweep.js) once
  // every child reaches done/. See recordApplyOutcome + apply-task.sh for the routing.
  return {
    coordinating: true,
    reason: queued.length === 1
      ? `Folded down to one task (no hub): ${queued[0].title}`
      : `Decomposed into ${queued.length} sub-task(s), now coordinating: ${queued.map((t) => t.title).join('; ')}`,
    subTasks: queued.map((t) => ({ id: t.id, title: t.title, status: 'pending' })),
    hubSerial: queued.hubSerial,
    hubLabel: queued.hubLabel,
    ownerGates: queued.ownerGates,
    testDependencyUnresolved: queued.testDependencyUnresolved || [],
    proposalCount: accounting.proposalCount,
    pieceCount: accounting.pieceCount,
    proposalMismatch: accounting.mismatch,
    warnings: queued.warnings || [],
  };
}

// Files a split request as a chain with no hub (split-chain.js): every step but the last as a new task, the request itself as the last one.
function cutRequestIntoChain(task, subTasks, pipelineDir) {
  // Paths the request names that no step carries are copied into the step they belong to (request-path-check.js). The request text is read here,
  // before becomeLastStep replaces the record's promptContext.
  const requestText = task.promptContext && task.promptContext.rawText;
  const checked = checkRequestPaths(requestText, subTasks.map((s) => ({ text: s.rawText, Files: s.Files })));
  task.history = [...(Array.isArray(task.history) ? task.history : []), ...checked.history];
  const checkedSubTasks = subTasks.map((s, i) => ({ ...s, rawText: checked.pieces[i].text }));
  const queued = queueSubTasks(checkedSubTasks, pipelineDir, task.id, task, { plain: true });
  const fileOf = (id) => path.join(pipelineDir, 'queue', 'adhoc', `${id}.json`);
  // A cut that lost a part of the request is withdrawn and the request is built whole (2026-12-29: the main change of a request was dropped here).
  const loses = cutLoses(requestText, queued.map((t) => JSON.parse(fs.readFileSync(fileOf(t.id), 'utf8')).promptContext.rawText), queued.blocked);
  if (loses) {
    for (const t of queued) fs.rmSync(fileOf(t.id));
    keepWhole(task);
    return { requeue: true, reason: `Cut refused, the task is built whole: ${loses}` };
  }
  // The last step that is code work: a brain-dump disposition piece is its own kind of record and stays as filed.
  const isCode = (t) => JSON.parse(fs.readFileSync(fileOf(t.id), 'utf8')).domain === 'adhoc';
  const code = queued.filter(isCode).map((t) => t.id); // only code work ends in a merge, so only that is waited for
  const last = [...queued].reverse().find((t) => t.id === code[code.length - 1]);
  if (!last) return { skipped: true, reason: 'no proposed step is code work -- nothing left for this task to do' };
  const piece = JSON.parse(fs.readFileSync(fileOf(last.id), 'utf8'));
  fs.rmSync(fileOf(last.id));
  becomeLastStep(task, piece, queued.map((t) => t.id).filter((id) => id !== last.id), code.slice(0, -1));
  // Steps that wait on the owner are listed on this record, where a hub would have listed them; its own is under its own id.
  const ownerGates = (queued.ownerGates || []).map((g) => (g.id === last.id ? { ...g, id: task.id } : g));
  if (ownerGates.length) task.ownerGates = ownerGates;
  return { requeue: true, reason: `Cut into a chain of ${queued.length} steps, no hub; this task is the last one: ${queued.map((t) => t.title).join('; ')}` };
}

// A git path as written in a patch header: plain, or C-style quoted ("w\303\251ird.txt") when it holds a quote, a backslash, a control character or a non-ASCII byte.
function unquoteGitPath(raw) {
  const text = String(raw || '').replace(/\r$/, '');
  if (!(text.startsWith('"') && text.endsWith('"') && text.length >= 2)) return text;
  const bytes = [];
  const body = text.slice(1, -1);
  const escapes = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') { for (const b of Buffer.from(ch, 'utf8')) bytes.push(b); continue; }
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i + 1, i + 4));
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += 3; continue; }
    const next = body[i + 1];
    if (next in escapes) { bytes.push(escapes[next]); i += 1; continue; }
    bytes.push(92);
  }
  return Buffer.from(bytes).toString('utf8');
}

// The OLD path of every rename in a unified diff (its `rename from <path>` header lines), in patch order, each once. `git apply --numstat` lists a rename under its NEW
// name only, and plain `git apply` really deletes the old file, so staging only the numstat names left the deletion out of the commit (2026-11-04, HUB0321: a moved test
// file stayed behind on the branch). `copy from` is not a source: the old path survives a copy.
function renameSources(rawDiff) {
  const out = [];
  for (const line of String(rawDiff || '').split('\n')) {
    if (!line.startsWith('rename from ')) continue;
    const p = unquoteGitPath(line.slice('rename from '.length));
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

// Restores the files a failed apply touched. A file with a HEAD entry is checked out from HEAD and never unlinked.
// A file with no HEAD entry (one the patch created) is unlinked, ENOENT tolerated. A file whose HEAD probe fails for
// a non-exit reason (spawn error) is recorded as unrestored and left alone.
function restoreFilesAfterFailedApply(files, repoRoot) {
  const restored = [];
  const removed = [];
  const unrestored = [];
  for (const file of files) {
    let inHead;
    try {
      // `git cat-file -e` exits non-zero when the entry is missing; that is a normal answer, not a failure.
      execFileSync('git', ['cat-file', '-e', `HEAD:${file}`], { cwd: repoRoot, encoding: 'utf8', env: GIT_ENV, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
      inHead = true;
    } catch (probeErr) {
      if (typeof probeErr.status !== 'number') {
        unrestored.push({ file, error: String(probeErr.message || probeErr) });
        continue;
      }
      inHead = false;
    }
    if (inHead) {
      try {
        // `HEAD --` (not bare `--`): a failed --3way leaves the index unmerged, and only a real commit-ish resets it.
        execFileSync('git', ['checkout', 'HEAD', '--', file], { cwd: repoRoot, encoding: 'utf8', env: GIT_ENV, timeout: GIT_TIMEOUT_MS });
        restored.push(file);
      } catch (checkoutErr) {
        unrestored.push({ file, error: String(checkoutErr.stderr || checkoutErr.message || checkoutErr).trim() });
      }
      continue;
    }
    try {
      fs.unlinkSync(path.join(repoRoot, file));
      removed.push(file);
    } catch (unlinkErr) {
      if (unlinkErr.code !== 'ENOENT') unrestored.push({ file, error: unlinkErr.message || String(unlinkErr) });
    }
  }
  return { restored, removed, unrestored };
}

function applyAdhocDiff({ task, repoRoot, pipelineDir, exec, readBaseFile }) {
  if (task && task.adhocResolution === 'decompose') {
    const plan = buildDecomposedPlan(task, pipelineDir, readBaseFile || baseFileReader(repoRoot));
    // One-piece case: skip hub creation, proceed with the sub-task's sharper text.
    if (plan && plan.kind === 'one-piece') {
      const { subTask, task: originalTask } = plan;
      // Replace the task's implementResponse with the sub-task's rawText, which is
      // sharper and more actionable than the original. The task will then proceed to
      // implement with this new text, without the overhead of a hub.
      originalTask.implementResponse = subTask.rawText;
      originalTask.adhocResolution = 'implemented';
      return {
        skipped: true,
        reason: plan.reason,
        onePiece: true,
      };
    }
    return plan;
  }

  const rawDiff = (task && task.rawDiff) || '';
  if (!rawDiff.trim()) {
    // Check if the task itself expects code changes (names files to create/edit).
    // If so, an empty diff is a failed draft, not a legitimate noop.
    const taskExpectsCode = taskExpectsCodeChanges(task);
    
    let reason;
    if (taskExpectsCode) {
      reason = 'empty draft: no diff for a task that names files to change';
    } else if (task && task.adhocResolution === 'no-changes-needed') {
      reason = `no code change needed: ${(task.implementResponse || '').slice(0, 300)}`;
    } else {
      reason = 'adhoc agentic draft produced no diff';
    }
    
    // HUB0306 1/2: flag the caller (applyTask) so a stacked hub child with no diff
    // can be blocked from succeeding instead of silently marked done. NOT set for
    // `no-changes-needed` (that is an explicit model call, not a no-diff artifact) and
    // NOT set for decompose parents (handled earlier, returns a coordinator plan).
    // 2026-12-03 (this task): set emptyDiff when the task expects code (new path)
    // OR when the model did not claim no-changes-needed (legacy path) -- the legacy
    // path keeps existing behavior for tasks with no rawText or ambiguous intent.
    const artifact = { skipped: true, reason, emptyDiff: false };
    if (taskExpectsCode || (task && task.adhocResolution !== 'no-changes-needed')) {
      artifact.emptyDiff = true;
    }
    return artifact;
  }

  const patchPath = path.join(os.tmpdir(), `adhoc-apply-${task.id}-${process.pid}.patch`);
  fs.writeFileSync(patchPath, rawDiff.endsWith('\n') ? rawDiff : `${rawDiff}\n`);
  try {
    // --numstat lists touched files without needing the patch already applied -- run
    // first so a malformed patch fails via the SAME `git apply` error path either way
    // (numstat also validates the patch parses, though not that it applies cleanly).
    // --recount here too (see the real `git apply` call below for why) -- confirmed live
    // 2026-08-18: this call has no --recount of its own, so a hunk with a wrong stated
    // line-count rejected THIS call as "corrupt patch" before ever reaching the real
    // apply below, even after --recount was added there alone.
    const numstat = execFileSync('git', ['apply', '--numstat', '--recount', patchPath], {
      cwd: repoRoot, encoding: 'utf8', env: GIT_ENV, timeout: GIT_TIMEOUT_MS,
    });
    const files = numstat.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split('\t').pop());
    if (files.length === 0) {
      throw new Error('git apply --numstat reported no files touched by this diff');
    }
    // A rename also touches its old path (the apply deletes it): stage it too, and restore it if the apply fails.
    files.push(...renameSources(rawDiff));
    // Rename destinations too (`rename to <path>`): a failed apply can leave the new name behind, so it must be restored or removed as well.
    for (const line of String(rawDiff).split('\n')) {
      if (!line.startsWith('rename to ')) continue;
      const dest = unquoteGitPath(line.slice('rename to '.length));
      if (dest && !files.includes(dest)) files.push(dest);
    }

    // --recount: confirmed live 2026-08-18 -- a real, otherwise-valid diff from
    // adhoc-agentic-draft.js's agentic capture (`git diff` against an isolated worktree)
    // failed here with "corrupt patch at line 68" on a plain `git apply`, while `git apply
    // --check --recount` against the identical bytes succeeded cleanly. The hunk header's
    // stated line counts didn't match the actual hunk body -- recount ignores the stated
    // counts and recalculates them from the body instead, which is exactly the tolerance
    // needed for a diff captured this way (not hand-written, so a header/body mismatch is
    // a capture-format quirk, not a sign of real corruption -- --numstat above already
    // proved the patch parses and lists real files before this point).
    try {
      execFileSync('git', ['apply', '--recount', patchPath], { cwd: repoRoot, encoding: 'utf8', env: GIT_ENV, timeout: GIT_TIMEOUT_MS });
    } catch (plainApplyErr) {
      // 2026-08-24 (pipeline hardening -- caught live: a real task's diff conflicted with
      // an unrelated sibling task's own change that landed on the SAME file in between
      // this draft's worktree being cut and apply actually running -- the classic
      // "patch went stale because something else nearby changed" failure, not a
      // malformed or genuinely wrong diff). Plain `git apply` only ever does literal
      // context-line matching -- it has no way to tell "the code I'm editing is still
      // there, just a few lines further down" from "this code is genuinely gone." A
      // real three-way merge (using the base/ours/theirs blob content the diff's own
      // `index` lines already point at -- this worktree shares the repo's object
      // database, so those blobs are all reachable) resolves exactly this class of
      // conflict automatically, the same way `git apply --3way`/`git am --3way` are
      // git's own documented answer to "the plain apply failed, try harder before
      // giving up." Only attempted as a fallback, never instead of the plain apply --
      // a clean context-based apply is unambiguous and should always be preferred when
      // it works.
      try {
        execFileSync('git', ['apply', '--3way', '--recount', patchPath], { cwd: repoRoot, encoding: 'utf8', env: GIT_ENV, timeout: GIT_TIMEOUT_MS });
      } catch (threeWayErr) {
        // Unlike plain `git apply` (atomic -- either applies cleanly or leaves the
        // working tree untouched), a FAILED `--3way` attempt still writes real
        // <<<<<<< ours / ======= / >>>>>>> theirs conflict markers directly into the
        // working tree file before returning failure -- confirmed live writing this
        // fix's own test. Left alone, a genuine conflict (not just a stale-context
        // shift) would leave corrupted source sitting in the repo under an "apply
        // failed" report that reads as "nothing changed." Restore every file this
        // patch touches to its real HEAD content before rethrowing, so a failed
        // attempt -- 3-way or plain -- has the exact same "untouched" guarantee.
        // Files with a HEAD entry are checked out from HEAD; files the patch created are unlinked (see restoreFilesAfterFailedApply).
        const restoreResult = restoreFilesAfterFailedApply(files, repoRoot);
        if (restoreResult.unrestored.length) plainApplyErr.unrestored = restoreResult.unrestored;
        // Surface the PLAIN apply's error (what a human/redraft decision should
        // actually see), not the 3-way attempt's, since 3-way's own failure mode
        // ("Failed to merge in the changes") is less informative about the real
        // underlying conflict than the plain apply's own message.
        throw plainApplyErr;
      }
    }

    // Component 2 opt-in acceptance gate: the patch is now applied to repoRoot (which
    // apply-task.js has already branched to agent/<id>); run the task-authored command
    // against that state BEFORE apply-task.js commits. A failure throws -- same terminal
    // shape as a failed git apply, so the task goes to blocked/ with the branch left for
    // inspection. Only fires when the task supplies acceptanceCommand AND the flag is on.
    const acceptanceCommand = task && task.promptContext && task.promptContext.acceptanceCommand;
    if (process.env.AGENT_MANAGER_ADHOC_ACCEPTANCE_COMMAND === 'true'
        && typeof acceptanceCommand === 'string' && acceptanceCommand.trim()) {
      const gate = runAcceptanceCommand({ repoRoot, command: acceptanceCommand, exec });
      if (!gate.ok) {
        const detail = (gate.checks[0] && gate.checks[0].detail) || 'no output';
        throw new Error(`acceptance command failed after apply -- branch left for inspection: ${detail}`);
      }
    }

    return { files };
  } catch (e) {
    if (/^acceptance command failed/.test(e.message || '')) throw e;
    const restoreNote = Array.isArray(e.unrestored) && e.unrestored.length ? `\n[restore incomplete -- left in place: ${e.unrestored.map((u) => `${u.file} (${u.error})`).join('; ')}]` : '';
    const detail = (e.stdout || e.stderr || e.message || '').toString().slice(0, 2000) + restoreNote;
    // Only on this failure path: if the diff was written for another registered project, name it and where the record belongs (apply-target-hint.js).
    const hint = targetHintForFailure(rawDiff, repoRoot);
    // 2026-12-03 (HUB1176 1/3): enrich the failure message with the specific file,
    // base revision, and hunk number that git reported -- a human reading this string
    // should not have to open the patch file to know where the conflict is.
    const parsed = parseGitApplyError({ stderr: e.stderr, patch: rawDiff });
    const enriched = [];
    if (parsed.file) enriched.push(`file: ${parsed.file}`);
    if (parsed.baseRevision) enriched.push(`base: ${parsed.baseRevision}`);
    if (parsed.hunkNumber != null) enriched.push(`hunk: #${parsed.hunkNumber}`);
    if (enriched.length) {
      throw new Error(`git apply failed: ${detail}${hint ? `\n${hint}` : ''}\n[context: ${enriched.join(', ')}]`);
    }
    throw new Error(`git apply failed: ${detail}${hint ? `\n${hint}` : ''}`);
  } finally {
    try { fs.unlinkSync(patchPath); } catch (_) { /* best-effort cleanup */ }
  }
}

module.exports = {
  afterIndices, applyAdhocDiff, queueSubTasks, inferMissingAfterLinks, slugify, BRAIN_DUMP_DISPOSITION_RE, renameSources, unquoteGitPath, restoreFilesAfterFailedApply, discoverExportName, prerequisiteLine };
