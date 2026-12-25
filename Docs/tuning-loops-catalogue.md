# Tuning loops catalogue

Status: evidence catalogue, one-off. Written from the checkout as it stands. Nothing here runs on a schedule and no code reads this file.

Path note: the request named Docs/tuning-loops-catalogue.md; that path is used as given. The pre-filter flag suggested docs/design-notes/; that directory exists but was not chosen.

## Sources read and sources that could not be read

Read (confirmed):
- git log --since=2026-08-01 origin/master (subjects and counts below).
- docs/agents/ directory listing (44 entries) and docs/agents/unmerged-branch-review.md.
- Docs/ directory listing (12 entries, including Docs/ARCH_IMPORT_CANDIDATES.md, Docs/PIPELINE_FIX_CANDIDATES.md, Docs/DEAD_CODE_CANDIDATES.md).
- src/task-sources.js (3302 lines; source registration and adhoc/derived source functions).
- src/needs-clarification-triage.js and src/context-trim-sweep.js (header comments only).
- src/adhoc-diff-sanity.test.js line 854 (the nine-loop guess; a fixture, not evidence).

Could not be read (absent from this checkout, confirmed by a test-existence check):
- brain-dump.json at the repo root and under agent-manager/ (absent).
- queue/ and queue/done/ and every _archived* folder (the task records and their history stages) (absent).
- The memory index MEMORY.md and the project-agent-manager-* notes under /home/wok/.claude/projects/-home-wok/memory/ (absent).
- The hygiene source under /media/model-cache/github/agent-manager-hygiene/src (absent).
- queue-watchdog.ps1: referenced in several src/ comments but not present in the checkout (a file search returned nothing; unconfirmed as existing).

Because the queue, brain-dump and memory sources are absent, no run counts, retry counts or dates for any loop can be stated. Those are marked unconfirmed below.

## Commit counts (git log, origin/master, since 2026-08-01)

All counts are from git log --since=2026-08-01 --format=%s origin/master, with case-insensitive substring matches on the subject line. A commit can match more than one theme.

| Measure | Count | Status |
|---|---|---|
| All commits since 2026-08-01 | 8721 | confirmed (request said 2,799: does not match) |
| Subjects containing "Triage batch" | 474 | confirmed (request said ~220: does not match) |
| Subjects containing "merge" | 3780 | confirmed |
| Subjects containing "fix" | 644 | confirmed |
| Subjects containing "review" | 609 | confirmed |
| Subjects containing "adhoc" | 707 | confirmed |
| Subjects containing "apply" | 368 | confirmed |
| Subjects containing "sweep" | 194 | confirmed |
| Subjects containing "docs" | 193 | confirmed |
| Subjects containing "blocked" | 152 | confirmed |
| Subjects containing "retry" | 147 | confirmed |
| Subjects containing "stall" | 121 | confirmed |
| Subjects containing "requeue" | 115 | confirmed |
| Subjects containing "brain" | 442 | confirmed |
| Subjects containing "drafting" | 56 | confirmed |
| Subjects containing "env" | 62 | confirmed |
| Subjects containing "scanner" | 15 | confirmed |
| Subjects containing "check-in" | 0 | confirmed |
| Subjects containing "hung" | 4 | confirmed |

The subject counts are a theme signal, not a loop count. Subject matches for "merge" include the paired merge commits that land each change.

Example commits (confirmed): 728d70f0 ("Merge Triage batch: 13 candidate-doc update(s)"), 175450a2 and 3927c065 ("Triage batch: 1 candidate-doc update(s)").

Working tree: git status --porcelain was empty before this write.

## (a) Recurring loops found

The request's nine candidate loops were checked against what can be read. Run counts and dates are unconfirmed for every row because the queue and brain-dump sources are absent.

| # | Candidate loop | Decision | Evidence looked at | Count and dates | Artefact | Already automated? |
|---|---|---|---|---|---|---|
| 1 | Stalled-bucket drain | Keep, split into two | 121 "stall" and 152 "blocked" subjects; src/chat-task-requeue.js line 4 (stuck tasks) | unconfirmed | commits and requeues | Partly: src/chat-task-requeue.js acts on stuck tasks; src/context-trim-sweep.js line 18 sweeps the blocked bucket on each watchdog tick |
| 2 | Incident to root cause to sibling sweep | Keep, unconfirmed as a loop | no incident record readable; "hung" appears in 4 subjects | unconfirmed | unconfirmed | none found |
| 3 | Unmerged-branch review | Keep as human gate | docs/agents/unmerged-branch-review.md (exists); docs/agents/branch-verdicts.md (exists) | unconfirmed | verdicts doc | Doc only; no sweep confirmed |
| 4 | Scanner precision tuning | Merge into a review-quality loop | 15 "scanner" subjects | unconfirmed | commits | none found |
| 5 | Policy-change follow-up | Drop as stated; no evidence found | no memory notes or queue data readable to confirm recurrence | unconfirmed | unconfirmed | unconfirmed |
| 6 | Triage candidate sifts | Keep, automate evidence | 474 "Triage batch" subjects; docs/agents/triage-labels.md (exists); Docs/ARCH_IMPORT_CANDIDATES.md (exists) | 474 commits since 2026-08-01 (count confirmed; per-run dates unconfirmed) | candidate-doc updates (commit 728d70f0) | Partly: src/needs-clarification-triage.js line 31 runs on each watchdog tick (comment) |
| 7 | Code-health and history analysis | Keep, split into sizing and churn | docs/agents/size-ratchet.md, docs/agents/io-churn-detector.md, docs/agents/review-throughput-2026-11-16.md (all exist) | unconfirmed | docs | Doc-level; the detectors are not verified as sweeps |
| 8 | Brain-dump and docs hygiene | Keep; source absent | 442 "brain" subjects; src/apply-group-a-brain-dump.js (exists) | unconfirmed (brain-dump.json absent) | unconfirmed | src/apply-group-a-brain-dump.js applies brain-dump entries (not verified line-by-line) |
| 9 | Environment drift | Keep, unconfirmed | 62 "env" subjects | unconfirmed | unconfirmed | none found |

Merges and splits:
- Loop 1 is split into a stuck-task requeue and a blocked-bucket sweep, because src/chat-task-requeue.js and src/context-trim-sweep.js cover different parts.
- Loop 4 is merged into a review-quality loop with loop 3, since both judge pipeline output.
- Loop 7 is split into sizing and churn checks, as the separate docs suggest.
- Loop 5 is dropped as a standing loop until a queue or memory source can confirm recurrence.

## (b) Verdicts

- Loop 1 (stalled bucket): automate evidence-gathering and keep a human gate. The watchdog already sweeps the blocked bucket, but a human should decide which bucket to release.
- Loop 2 (incident to sibling sweep): keep manual. No incident record is readable, so a sweep would have no input.
- Loop 3 (unmerged-branch review): automate evidence-gathering and keep a human gate. Verdicts (merge, needs-work, discard) are owner decisions, per docs/agents/unmerged-branch-review.md.
- Loop 4 (scanner precision): automate evidence-gathering and keep a human gate. False-positive cuts change behaviour.
- Loop 5 (policy follow-up): keep manual until its recurrence is confirmed from data.
- Loop 6 (triage sifts): automate evidence-gathering and keep a human gate. The volume (474 subjects) makes a sift useful, but keep/drop decisions stay with the owner.
- Loop 7 (code health): automate the metric collection; keep the threshold decisions manual.
- Loop 8 (brain-dump hygiene): keep manual. The source is not readable here, so no automation can be judged.
- Loop 9 (environment drift): keep manual. Env switches are operator decisions.

## (c) Five most valuable gaps, ranked

Ranked by frequency times cost of forgetting. Frequency figures are subject-count signals, not loop runs.

1. Open check-in for hung or crashed local-model calls. Evidence: 0 subjects mention "check-in"; "heartbeat" (77) and "watchdog" (77) refer to node heartbeats and the watchdog tick, not job start and end records (src/node-registry-behind.test.js tests the node heartbeat, not a job). Whether a hung job leaves silence is unconfirmed; the idea from the import is the candidate. Status: partly unconfirmed.
2. Blocked and stuck bucket drain with no recorded owner. Evidence: 121 "stall" and 152 "blocked" subjects; src/chat-task-requeue.js line 4. Cost of forgetting: stuck tasks pile up. Status: confirmed that stuck tasks exist as a category.
3. Triage candidate volume with no measured precision. Evidence: 474 "Triage batch" subjects; src/needs-clarification-triage.js line 31. Cost: low-quality candidates reach the owner. Status: volume confirmed; precision unconfirmed.
4. Unmerged-branch verdicts with no sweep. Evidence: docs/agents/unmerged-branch-review.md and docs/agents/branch-verdicts.md exist; 609 "review" subjects. Cost: branches sit unreviewed. Status: docs confirmed; backlog size unconfirmed.
5. Environment drift with no recorded check. Evidence: 62 "env" subjects; no env-check source found in src/. Cost: silent config divergence. Status: unconfirmed.

## (d) Claim status

- 8721 commits since 2026-08-01 -- confirmed (git log count).
- 474 "Triage batch" subjects -- confirmed (git log subject grep).
- The request's 2,799 commits and ~220 "Triage batch" commits -- do not match the checkout; treated as wrong for this checkout.
- docs/agents/unmerged-branch-review.md -- confirmed (exists).
- src/needs-clarification-triage.js line 31 runs on the watchdog tick -- confirmed as a comment, not as executed behaviour.
- src/context-trim-sweep.js line 18 sweeps the blocked bucket on each tick -- confirmed as a comment.
- src/chat-task-requeue.js line 4 acts on stuck tasks -- confirmed as a comment.
- queue-watchdog.ps1 exists -- unconfirmed (referenced in comments; not in the checkout).
- Run counts and dates for every loop -- unconfirmed (queue and brain-dump sources absent).
- Memory-note findings -- unconfirmed (memory path absent).
- The hygiene source under /media/model-cache/github/agent-manager-hygiene/src -- unconfirmed (absent).
- Hung local-model calls leave silence -- unconfirmed.
- The 2026-12-25 date and the 2026-08-01 window -- taken from the request.

## Summary of what could not be done

No loop has a confirmed run count or date. The queue, brain-dump and memory sources are absent, so the table's counts are blank by design. The checks run were path existence, git subject counts and header-comment reads. No sweep, pipeline command, src/task-sources.js run, or git write was run.
