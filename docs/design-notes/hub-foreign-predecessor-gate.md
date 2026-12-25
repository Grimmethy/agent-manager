# Design note: foreign-hub predecessor gate

Status: proposed · Parent: HUB0585 (decomposed piece 4 of 4)

## Context

The foreign-hub predecessor gate blocks a hub piece branch from merging while an earlier
piece it stacks on is unfinished or unwired.

The existing `dependsOn` checks are not this gate. They are `src/pinned-lane.js:128`,
`src/dependency-release.js:166` and `src/node-stamp-task.js:10`. They release or stamp tasks
and do not run on a merge route. The new gate does not extend them.

## Decisions

### Predecessor range

The predecessor range is `origin/<main>..<branch>`, not the merge base.

Protected case: piece branch B stacks on predecessor P, which lives on a foreign hub and has
not reached main. If the range started at a merge base, commits of P that sit below that base
could drop out of the range, and the gate would pass a branch that still depends on unmerged
work. With `origin/<main>..<branch>`, every commit not yet on main stays in range, so P's
commits still block B.

This assumes foreign hub branches are cut this way. That is still to be verified.

### Ordering

The gate runs before any "nothing to merge" or "already merged" short-circuit. An empty-looking
range therefore cannot dismiss a real predecessor. Any dedup key uses predecessor id plus branch
head commit, not task id alone, so one piece's pass does not clear another piece.

### Trigger

The gate is evaluated only on the merge route call. There is no timer, no re-check loop and no
polling. Nothing wakes up between merge calls, so idle cost is zero.

### Failure states

- `origin/<main>` is missing or the fetch fails: block, state the reason, record an event.
- Predecessor lookup fails: block, state the reason, record an event.
- Force-bypass: not decided. Until the owner decides, the bypass path does not exist.

### Decision visibility

Every gate decision (pass, block, bypass) is written as a history event holding the predecessor
id, the range, the branch head commit and the decision. A counter is kept per decision class, so
wrongly blocked or wrongly passed cases can be found by querying those events. The location of
the history event store is still to be verified.

## Open decision (owner)

The force-bypass decision is open for the owner. This note does not choose a bypass. The owner
should choose between allowing a bypass with a recorded reason and no bypass at all.

## Follow-up

The hubcheck entry point lives in the owner's skills directory, outside this repository. It needs
a follow-up change that imports the new helper module. The helper module is not created by this
task, and its name is not decided yet.

## Scope

This note adds no code and no tests. The protected-case test belongs to the gate implementation
in the follow-up. This note records that case so the test has a stated target.
