# Review race audit: approve, reject, re-queue and cancel write paths (HUB1225 1/3)

Read-only audit. No source file is changed by this note. It records what the dashboard and the runner write to the shared task JSON, and it stops at a human decision between two fixes.

## 1. Scope check: the five-handler list was not matched

The request names five `def approve*` handlers plus reject, re-queue and cancel handlers. Grep results for python/dashboard (`grep_codebase`, all-words match, so a line matches when it contains every word of the query, not the exact phrase):

| Query | Hits | What the hits are |
|---|---|---|
| `def approve` | 7 | Test function names (`python/dashboard/test_branch_staleness.py:112`, `test_completed_tasks_log.py:99`, `test_hub_retire.py:81`, `test_requeue_apply_only.py:78`, `test_wikilink_card.py:125`, `test_windows_retired.py:51`) and `run_approved` in `python/dashboard/chat_command_runner.py:144`. None is a task approve handler. |
| `def reject` | 20 (search cap) | Test names and JS test strings only. No reject handler. |
| `def requeue` | 20 (search cap) | Includes `_record_manual_requeue` (`python/dashboard/app.py:1412`) and `api_task_requeue` (`python/dashboard/routes/task.py:958`). The real re-queue handler is `api_task_requeue`, not a `def requeue*` name. |
| `def cancel` | 6 | `_arbiter_cancel_below` (`python/dashboard/chat_preempt.py:296`) and test names. No cancel handler. |

Conclusion: the five-handler list in the request was not matched. The paths below are the closest real handlers.

## 2. Paths audited

### Approve

- `api_task_apply` at `python/dashboard/routes/task.py:1515`. Checks that `approved/<id>.json` exists, then returns 501 (`routes/task.py:1515-1530`).
- Unlocked read-modify-write: **NO**. It writes nothing.

### Re-queue

- `api_task_requeue` at `python/dashboard/routes/task.py:958`. Reads the source task file with `read_json_safe`, then mutates it and writes it. The read-mutate-write body is in `routes/task.py:958-1124`.
- Write site confirmed: `python/dashboard/routes/task.py:1100` (`dest.write_text(json.dumps(data, indent=2), encoding="utf-8")`, the apply-failure branch that returns to approved/). Other write branches after line 1124 were not read in full.
- Lock on the read and the write: none. No `flock` or lock helper appears in `routes/task.py`.
- Unlocked read-modify-write: **YES**.

### Reject

- Reject is sent by the UI as `archive`: `python/dashboard/static/js/work-queue-page.js:294` (`kind === 'reject' ? 'archive' : kind`).
- `api_task_archive` at `python/dashboard/routes/task.py:414`. It calls `_archive_task_file` at `routes/task.py:538`.
- `_archive_task_file` is defined in `python/dashboard/app_task_helpers.py:387`. It checks whether the destination exists (`:397`), then runs `shutil.move(src, dest)` at `app_task_helpers.py:399`. The existence check and the move are not under a lock, so two writers can race between them.
- Unlocked read-modify-write: **YES**, in the sense that the existence check and the move are not atomic. The move itself does not read or rewrite the task body. The stamp step `_stamp_manual_archive` (called from `api_task_archive`, body not read in full) may also write the task before the move. Unverified.

### Cancel

- No handler named cancel exists (section 1).
- The UI "done" action (`python/dashboard/static/js/queue-tab.js:515`) calls `postTaskAction` with `'done'`. The server route it reaches is not confirmed. `python/dashboard/routes/task.py:1457` (`/api/task/needs-clarification/<task_id>/done`) writes `queue/done/<id>.json` directly, and the write is at `routes/task.py:1509`. Whether this is the route "done" uses is **unknown** (not verified).
- Unlocked read-modify-write: **YES** for `routes/task.py:1457-1509` (no lock, read then write). Mapping to the UI action is unknown.

## 3. Other dashboard writers (class sweep, not fixed here)

`grep write_text` in `python/dashboard/routes/task.py` found these task-file writes. The function attribution comes from the grep line and the plan, not from a full read of each handler.

| Write line | Handler (per plan) | Unlocked read-modify-write |
|---|---|---|
| 238 | (not read) | yes |
| 646 | `_write...` / archive path, not read | yes |
| 699 | hub file write, not read | yes |
| 837 | `api_task_staleness_keep` (`routes/task.py:810`, per plan) | yes |
| 870 | `api_task_confirm_delete` (`routes/task.py:875`, per plan) | yes |
| 923 | `api_task_context_trim_keep` (`routes/task.py:842`, per plan) | yes |
| 1100 | `api_task_requeue` (`routes/task.py:958`) | yes |
| 1190, 1297, 1336, 1450, 1509 | not read | yes (not verified) |

No write in these sites is under a lock.

## 4. Runner side

- `scripts/review-runner.sh` does not write the task JSON directly. It moves files with `queue-owner.js` `move()`: `scripts/review-runner.sh:369` (move to approved/) and `scripts/review-runner.sh:386` (move to blocked/). Per the script's own header, `move()` is atomic by hard-link plus rename, and it quarantines a clash to `queue/clash/` rather than overwriting.
- Does the runner and the dashboard write the same file? **Yes.** Both change `queue/<state>/<id>.json`. The runner moves it between folders through `queue-owner.js`. The dashboard re-queue and archive paths write and move it with `write_text` and `shutil.move`, which do not go through `queue-owner.js`.
- Locks: `flock` hits in `python/dashboard` are in `app_source_plugin_helpers.py:36,64` (apply-task lock waiter), `chat_preempt.py`, `routes/nav_usage.py:11`, and `app_proactive_sweep.py`. None guards the task-file writes in `routes/task.py`. The runner's own locks were not searched.

## 5. Summary of the race class

The dashboard's task-file writes (`read_json_safe` or existence check, then mutate, then `write_text` or `shutil.move`) take no lock. The runner moves the same files through `queue-owner.js`, which is atomic per move but does not cover the dashboard's read-modify-write. An interleaving can therefore lose one side's update or move a file the other side has just moved.

## 6. Decision (not made)

Two fixes are possible. This note does not choose between them.

**Option (a): backend per-task write queue.** Add `writeTaskSerialized(taskId, fn)` in `src/review-task-write-queue.js`, exported as in the shared contract. Every dashboard write path and the runner's move would run through a per-task queue, so the read, mutate, and write for one task run in order. This changes the dashboard write sites in section 3 and the runner's move call. It leaves open how the runner and the dashboard share the queue across processes (a file lock or a single owner), and it does not cover writes this audit did not read.

**Option (b): client overlay.** Keep the backend writes as they are. The dashboard client keeps an overlay of pending actions for each task and reconciles against the server, so a stale write does not replace a newer state. This changes only the client. It leaves open the server-side race itself: the file can still be written twice, and the overlay only hides it from the operator.

Subtasks 2 and 3 of this task assume option (a). If option (b) is chosen, those two subtasks are replaced.
