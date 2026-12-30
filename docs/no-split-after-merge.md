# Do NOT split: live check after merge

## Status

Not yet run. The live check needs the change merged to main and a real task run through the lane. Nothing below records observed history; it is filled in only after that run.

## What the code does

- `src/lib/no-split-directive.js` `detectNoSplitDirective(text)`: finds an unquoted, unbackticked `Do NOT split` line.
- `src/lib/draft-context.js` `runPreliminaryDecomposeGate`: when the directive is present, the size check is skipped and the history records `adhoc: preliminary size check skipped -- do-not-split (line N)`.
- `src/lib/draft-context.js` `decomposeDraftRefusal` / `refuseDecomposeDraft`: the apply point refuses a split for a forbidden text, records `adhoc: decompose draft refused -- Do NOT split at line N (refusal k/MAX)`, and at the limit sends the task to the operator as `needsClarification`.

Note: because the size-check skip runs first and returns for the same text, the apply-point refusal is a second guard that is not reached for an unquoted directive in the normal flow. It is kept as defense in depth.

## Procedure for the live run

1. Confirm the change is on main.
2. File one task whose text contains the line `Do NOT split` outside quotes, with a plan that would otherwise be cut into steps (for example, a finished commit placed by one command).
3. Let the lane draft it.
4. Read the task history with `read_task` and record below:
   - the skip line `adhoc: preliminary size check skipped -- do-not-split (line N)`, or the refusal line `adhoc: decompose draft refused -- Do NOT split at line N (refusal k/MAX)`;
   - whether any `split` or `decompose` event appears.

A history that shows a split is a failure and is recorded as one.

## Results

- Run date: (not yet run)
- Skip line seen: (not yet run)
- Refusal line seen: (not yet run)
- Split seen: (not yet run)
- Verdict: pending
