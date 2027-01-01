# Tests 1 and 3 in the claim test file: no failure reproduced (corrected)

Status: CORRECTED. Recorded runs show no failing test. `node --test scripts/review-runner-claim.test.js` gives `# pass 16 / # fail 0` on the working tree and `# pass 13 / # fail 0` on a clean checkout of HEAD. Tests 1 and 3 pass in both.

## Earlier report (withdrawn)

An earlier version of this note reported failures in two tests of `scripts/review-runner-claim.test.js`, one of them the test that checks a claimed item is refused to the other daemon, and one the two-daemon race test. The recorded runs above do not reproduce any failure, so that report is withdrawn.

## Coverage added

The claim block in `scripts/review-runner.sh` (between the `CLAIM_DIR=` and `trap release_current_claim EXIT` markers) is now also checked by three mutant cases in `scripts/review-runner-claim.test.js`. Each takes one branch out of a copy of the block and asserts that its behaviour check throws on that copy:

- live-owner refusal removed (`checkLiveOwnerRefused`)
- release on item end removed (`checkReleaseOnExit`)
- win-only-on-rename inverted (`checkOneWinner`)
