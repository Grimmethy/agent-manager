# agent-manager: src/maintenance/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## fortnight

- `src/maintenance/fortnight-reminder.js` -- Checks whether the fortnightly maintenance reminder is due by comparing the last run time against the current time, treating missing or invalid timestamps as due.
- `src/maintenance/fortnight-reminder.test.js` -- Tests that verify the fortnight-reminder module correctly decides whether a reminder is due, based on the time since the last run (14+ days, or no prior run).

## run

- `src/maintenance/run-now.js` -- Provides a one-click, non-overlapping trigger for the owner's maintenance card that runs the price refresh, lazily loading its Chrome bridge dependency.
- `src/maintenance/run-now.test.js` -- Tests that a run-now handler ignores repeat clicks while a start call is in flight, and allows a new start once the previous one settles, including after a rejection.
<!-- wiki-index:end -->
