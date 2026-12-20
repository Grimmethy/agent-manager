# agent-manager: test/fixtures/p5-history/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## state

- `test/fixtures/p5-history/state-1.diff` -- Adds a best-effort lane-state ledger that appends a JSON row to lane-state.jsonl whenever a heartbeat file's status changes.
- `test/fixtures/p5-history/state-2.diff` -- Adds a SessionEnd/Stop hook script that writes a per-session transcript marker file into a queue inbox, failing open so it never blocks the hook.
- `test/fixtures/p5-history/state-3.diff` -- A Node.js CLI script that sweeps stale entries from the /dev/shm scratch directory to free inodes and logs each run to a ledger.
- `test/fixtures/p5-history/state-4.diff` -- A diff that adds a loop detector module, which skips reprocessing queue items whose record is unchanged since their last recorded outcome and logs a notice once per unchanged sequence.
- `test/fixtures/p5-history/state-5.diff` -- A new module, claim-repeat-guard.js, counts how often a worker claims the same task within a time window and moves the task to blocked once a limit is hit, so a looping lane cannot keep re-claiming it.
- `test/fixtures/p5-history/state-6.diff` -- A streaming pass-through proxy in front of Ollama that forwards requests unchanged and writes a per-call audit log, without enforcing any limits.
<!-- wiki-index:end -->
