# No-split sweep: callers of `redoUncoveredSplit` and other split apply points

Scope: a read-only search of `src/` (step 4 of 5). No code was changed.

## Export state

`redoUncoveredSplit` is **not** in the `module.exports` block of `src/lib/draft-context.js` (block at lines 694-707). The exports there are `resolveDraftContext`, `resolveGateLane`, `PER_CALL_LOCKED_PASSES`, `runStalenessFastpath`, `runPreliminaryDecomposeGate`, `decomposeDraftRefusal`, `refuseDecomposeDraft`, `draftAdhocBranch`, `draftResearchBranch`, `runUiVisibilityFastpath`, `turnsNote`.

## Hits

`redoUncoveredSplit` (search of `src/`, 2 hits):

| path:line | role | reads helper | disposition |
|---|---|---|---|
| src/lib/draft-context.js:356 | definition | n/a | out of scope -- the helper's own definition, not an apply point |
| src/lib/draft-context.js:483 | caller | reads helper | reads helper -- inside `runPreliminaryDecomposeGate`, after the tests-only fold and `decomposeDraftRefusal`, before `task.subTaskProposals` is set |

Other split apply points (code hits only; comment-only and test-only hits are listed after the table):

| path:line | role | reads helper | disposition |
|---|---|---|---|
| src/decompose-pass-route.js:31 | definition of `runDecomposePassIfAvailable` | no | out of scope -- definition, not an apply point |
| src/decompose-pass-route.js:37 | export | no | out of scope -- export line only |
| src/lib/draft-context.js:23 | require | no | out of scope -- import only |
| src/lib/draft-context.js:347 | producer in `sizeCheck` (`runDecomposePassIfAvailable`, mode `preliminary`) | no | out of scope -- produces the split that line 483 redoes; the redo runs downstream, so this line does not call the helper itself |
| src/lib/draft-context.js:385 | definition of `decomposeDraftRefusal` | no | out of scope -- definition of the "Do NOT split" refusal, not a split apply point |
| src/lib/draft-context.js:481 | caller of `decomposeDraftRefusal` | no | out of scope -- refusal check that runs before line 483; it gates the split, it does not apply one |
| src/lib/draft-context.js:486 | sets `task.subTaskProposals` from `finalSplit` | reads helper | reads helper -- takes the result of `redoUncoveredSplit` (line 483) |
| src/lib/draft-context.js:700 | export of `decomposeDraftRefusal` | no | out of scope -- export line only |
| src/local-agentic-write-draft.js:41 | require | no | out of scope -- import only |
| src/local-agentic-write-draft.js:773 | post-exhaustion / repeated-decompose backstop: `runDecomposePassIfAvailable` | no | out of scope for the redo -- does NOT call `redoUncoveredSplit`; see Gaps |
| src/local-agentic-write-draft.js:789 | sets `task.subTaskProposals = split.subTasks` (backstop) | no | out of scope -- sets proposals directly with no coverage redo; see Gaps |
| src/local-agentic-write-draft.js:954 | scope-complexity gate: `runDecomposePassIfAvailable` (mode `preliminary`) | no | out of scope for the redo -- does NOT call `redoUncoveredSplit`; see Gaps |
| src/local-agentic-write-draft.js:962-963 | sets `task.adhocResolution` and `task.subTaskProposals` (scope gate) | no | out of scope -- sets proposals directly with no coverage redo; see Gaps |
| src/agentic-draft-common.js:1044 | sets `task.subTaskProposals = subTasks` on an agentic `RESOLUTION: decompose` | no | out of scope -- the split comes from the agentic implement pass, not a size check; does not call the helper; see Gaps |
| src/apply-adhoc-diff.js:319 | definition of `queueSubTasks` | no | out of scope -- definition, not a split producer |
| src/apply-adhoc-diff.js:623 | consumer: reads `task.subTaskProposals` | no | out of scope -- reads proposals only and produces no split; it cannot redo one |
| src/apply-adhoc-diff.js:641 | caller of `queueSubTasks` (adhoc apply) | no | out of scope -- queues pieces, does not take a split from the helper |
| src/apply-adhoc-diff.js:669 | caller of `queueSubTasks` (`plain: true`) | no | out of scope -- queues pieces, does not take a split from the helper |

Comment-only and test-only hits (not apply points): `src/agentic-draft-common.js:469, 500, 1048, 1344`; `src/agentic-draft-common.test.js:182, 738, 747, 768, 783, 785, 1474, 1509, 1620`; `src/apply-adhoc-diff.js:616, 920`; `src/apply-adhoc-diff-anchor.test.js:12, 21, 23, 33, 35`; `src/apply-adhoc-diff.test.js:125, 238, 281, 306, 332, 360, 380, 457, 484, 491, 500, 506, 511, 513, 698`; `src/plugin-api.test.js:43`. All are out of scope.

## Gaps

These producers put a split on the task without calling `redoUncoveredSplit`, so a split from them is not coverage-checked before review:

- `src/local-agentic-write-draft.js:773-789` -- post-exhaustion and repeated-decompose backstop; sets `task.subTaskProposals` at line 789.
- `src/local-agentic-write-draft.js:954-963` -- scope-complexity gate; sets `task.subTaskProposals` at line 963.
- `src/agentic-draft-common.js:1044` -- agentic `RESOLUTION: decompose`; sets `task.subTaskProposals` directly.

No fix is proposed here; a later step decides it.

## Search note

The `subTaskProposals` search of `src/` did not return `src/lib/draft-context.js:486`, though the line sets the field. It was found by reading the file directly, so the search result is incomplete for that file.
