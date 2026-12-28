# Two pre-existing failing tests in the claim test file (open for owner decision)

Status: OPEN. Flagged for owner review. No test has been changed, skipped, or removed. `scripts/review-runner-claim.test.js` is unchanged.

## Observed behaviour

Tests 1 and 3 in `scripts/review-runner-claim.test.js` already fail on clean main:

- Test 1: "a claimed item is refused to the other daemon while the owner is alive, and a released claim is gone"
- Test 3: "two daemons racing for the same item: exactly one wins"

The claim logic under test is the block in `scripts/review-runner.sh` between the `CLAIM_DIR=` and `trap release_current_claim EXIT` markers.

## Decision still open

For each failing test, a person needs to decide: fix the test, rewrite it, or delete it. Nothing has been decided. The task asked only that these failures be recorded, so this note does not change either file.

## Source task

Brain-dump entry: "Two pre-existing failing tests in the claim test file. Tests 1 and 3 in `scripts/review-runner-claim.test.js` already fail on clean main. The task says not to fix them, so they are recorded here only so a person can decide on them."
