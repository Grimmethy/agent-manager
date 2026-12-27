# HUB1330: queue watcher decision record

## Decision

Option 2: reuse the existing wait path. No second watcher daemon, no launch.sh process, and no AGENT_MANAGER_QUEUE_WATCH kill switch are added.

The owner's answers to the three open questions follow from this decision:
- (a) No new long-running daemon under launch.sh.
- (b) No new wake path. The existing `wait_for_queue_change` behaviour (fs.watch, 1 s debounce, catch-up) stands.
- (c) No AGENT_MANAGER_QUEUE_WATCH switch is built.

The existing path is `src/wait-for-change.js` (`waitForChange`, `poolQueueDirs`), wrapped by `wait_for_queue_change` in `scripts/wake-common.sh` and called by the review daemon, apply loop and worker lanes.

## Superseded work

HUB1330 2/4 and 4/4 are no longer needed. They are not closed or changed by this record, because the task asks that other tasks stay untouched.

## Acceptance results (recorded against the working tree)

- `node --test src/wait-for-change.test.js` exits 0: `# pass 24`, `# fail 0`.
- `grep -rn AGENT_MANAGER_QUEUE_WATCH src scripts | wc -l` prints `0`. No switch is built.
- `grep -rnE 'setInterval|schedule\.every' src/wait-for-change.js src/wait-for-change.test.js` finds no match. No timer is added.
- Option 2 and `wait_for_queue_change` are named in this record.

## Open follow-up

Whether the existing path meets the latency target against the real queue is not measured here. That is a separate Needs-Work task.
