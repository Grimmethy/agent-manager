# agent-manager: mutations/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `mutations/01-render-failure-text.json` -- This file holds a mutation test definition that swaps the body of renderFailureText in verification-gate-route.js with a String( call.
- `mutations/02-empty-diff-trim.json` -- Disables the empty-diff guard in the verification patch precheck by replacing its check with 'if (false)', a mutation test that removes the whitespace trim check.
- `mutations/03-apply-check-invert.json` -- It defines a mutation test that inverts the status check on a patch-apply result in the verification precheck module, to confirm the tests catch that bug.
- `mutations/04-signature-drop-test-name.json` -- This file is a mutation-testing definition that removes the digit-to-"N" normalization step from the verification failure signature code, so tests can check whether that step is covered.
- `mutations/05-remove-repeated-cause.json` -- Mutation test definition that removes the repeated-failure check (same verification failure signature on retry) from routeVerdict in src/lib/verification-failure-signature.js.
- `mutations/06-caller-wiring.json` -- Mutation test config that removes the precheck import from review-executed-verification.js, to check that the caller wiring is exercised.
<!-- wiki-index:end -->
