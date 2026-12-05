# Stale selection pointer hazard -- sort note

## Finding
If agent-manager tracks a "current task" or "apply target" as a reference/ID without re-validating it before use, a queue change between vote and apply could make it act on a removed or completed task.

## Apply-time re-resolution evidence
- `src/apply-group-a-brain-dump.js:223` `loadAndValidateEntry` reloads the brain-dump data at apply time (`loadBrainDump(brainDumpPath)`, line 226) and re-finds the entry by id (`findEntry`, line 228).
- `src/apply-group-a-brain-dump.js:229-231`: when the entry is missing, the function returns a terminal `{ done: { skipped: true, reason: 'brain-dump entry ... no longer exists' } }`. It does not fall back to a default entry.
- `src/apply-group-a-brain-dump.js:233-236`: a suppressed entry is also terminal (`skipped`). Lines 238-253 treat a status or text change as a terminal `stale` result. No sort attempt is recorded and nothing is re-targeted.
- `src/apply-group-a-brain-dump.js:355-359` `loadAndClassifyEntry` delegates to `loadAndValidateEntry` and returns its `done` value unchanged when present.
- `src/apply-group-a-brain-dump.js:666` is the call site in `applyBrainDumpSort`.

## Pointer search (step 2)
Query run from the repo root with `grep_codebase` (dir `.`):
- `loadAndClassifyEntry`: `src/apply-group-a-brain-dump.js:221` (comment), `:354` (comment), `:355` (definition), `:666` (call).
- `currentTask`: hits only in docs and dashboard code, for example `CONTEXT.md:55`, `python/dashboard/app.py:1203`, `python/dashboard/chat_preempt.py:243`, and `Docs/FUNCTION_LENGTH_CANDIDATES.md`. The result was truncated, so `src/` hits for this term are not fully enumerated.
- `selectedTask`: zero hits.
- `applyTarget`: `src/group-b-worktree-diff.test.js:90-95`, a test temp-directory name only, not a pointer.
- `apply target`: hits only in docs (for example `Docs/ARCH_IMPORT_CANDIDATES.md`), truncated.
- `current task`: hits only in docs and `AGENTS.md:488` (a UI slot prose rule), truncated.

No src/ code path was found that holds a long-lived current-task or apply-target pointer.

## Verdict
The apply path re-validates its reference against the live brain-dump file and treats a missing entry as terminal. It does not fall back to a default task or target. The hazard as described is not present for the sort apply path.

Verdict: not confirmed
