# agent-manager: Research/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `Research/date-verification-hazard.md` -- Sets a rule to check source dates and linked URLs for staleness against the current date, and to record the date of any earlier review pass, since the note logs a mismatch between the entry's date (2026-11-28) and the session date (2026-12-05).
- `Research/event-log-missing-unique-constraint-aggregate-seq.md` -- Proposes a fix for a suspected missing unique constraint on (aggregate_id, seq) in an unidentified event-log migration, pending verification.
- `Research/investigate-wigolo-tool.md` -- Investigate whether the wigolo tool (a GitHub repo) could solve unspecified research problems, with an optional time-boxed evaluation or prototype integration pending a decision.
- `Research/path-containment-check.md` -- Guards model-proposed file writes by allowing only paths that resolve inside the repo root, using a trailing-separator prefix check to block sibling-directory escapes.
<!-- wiki-index:end -->
