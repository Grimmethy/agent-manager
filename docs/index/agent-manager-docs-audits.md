# agent-manager: docs/audits/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `docs/audits/review-verify-git-isolation.md` -- This audit reviews git isolation in src/review-verify.js, finds one git invocation at line 428 whose working directory is unclear, and notes that unapplyPartialDiff is never called there.
<!-- wiki-index:end -->
