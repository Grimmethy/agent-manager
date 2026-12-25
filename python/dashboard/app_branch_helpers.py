"""Unmerged-branch helpers: merge and sibling conflict checks, change descriptions, hub summaries, the apply lock and commit-log separators.

Moved verbatim out of app.py (2026-10-01 breakdown). app.py re-exports every name below, so `from app import X` and `app.X` keep working."""

import logging
import os
import re
import subprocess

logger = logging.getLogger(__name__)


def _worktree_add_timeout():
    """Return the configured timeout (in seconds) for ``git worktree add``.

    Reads ``AGENT_MANAGER_WORKTREE_ADD_TIMEOUT`` at call time. Returns 30 when the
    value is unset, non-numeric, non-finite, or <= 0.
    """
    raw = os.environ.get("AGENT_MANAGER_WORKTREE_ADD_TIMEOUT")
    if not raw:
        return 30
    try:
        value = int(raw)
    except (ValueError, TypeError):
        return 30
    if value <= 0:
        return 30
    return value


def _detect_main_branch(repo_root):
    """Same candidate order as src/git-runner.js's detectDefaultBranch() (override, origin/HEAD, main, master) -- kept in sync
    by hand (same convention as the task-source-catalog duplication elsewhere in this
    file), since a Python dashboard route and a Node apply step both need to agree on
    which branch 'main' means for the same repo."""
    override = os.environ.get("AGENT_MANAGER_MAIN_BRANCH")
    # origin/HEAD (the remote's own default) before the main-then-master guess: a repo whose real default is master can carry a stray unrelated `main`.
    head_branch = None
    try:
        head = subprocess.run(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd=str(repo_root), capture_output=True, text=True, timeout=10)
        ref = head.stdout.strip() if head.returncode == 0 else ""
        if ref.startswith("origin/"):
            head_branch = ref[len("origin/"):]
    except (OSError, subprocess.SubprocessError):
        pass
    candidates = [c for c in [override, head_branch, "main", "master"] if c]
    for candidate in candidates:
        check = subprocess.run(
            ["git", "show-ref", "--verify", "--quiet", f"refs/remotes/origin/{candidate}"],
            cwd=str(repo_root), capture_output=True, timeout=10,
        )
        if check.returncode == 0:
            return candidate
    return "main"


# Regex, not exact string matching -- git's own conflict-line wording varies by conflict
# TYPE ("Merge conflict in X" for content conflicts, "Merge conflict in X" for add/add
# too, but the parenthesized kind before it differs: "(content)", "(add/add)", "(rename)",
# etc.) -- only the trailing file path after 'in ' is what callers need, so match loosely
# on that structural shape rather than hardcoding one conflict-type's exact wording.
_CONFLICT_LINE_RE = re.compile(r"^CONFLICT \([^)]+\):.*\bin (.+)$", re.MULTILINE)


def _cleanup_worktree(repo, tmp):
    """Remove a throwaway worktree at ``tmp``. Never raises.

    Runs ``git worktree remove --force --force <tmp>``, then rmtree. Only when the
    directory is gone AND an entry for it still exists under the git common dir's
    ``worktrees`` folder does it delete that entry's ``locked`` file and run
    ``git worktree prune``. An entry whose directory still exists is never touched.
    """
    import shutil

    try:
        try:
            subprocess.run(
                ["git", "worktree", "remove", "--force", "--force", str(tmp)],
                cwd=str(repo), capture_output=True, text=True, timeout=15,
            )
        except Exception:
            pass
        try:
            shutil.rmtree(tmp, ignore_errors=True)
        except Exception:
            pass
        if os.path.exists(tmp):
            return
        common = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=str(repo), capture_output=True, text=True, timeout=15,
        )
        if common.returncode != 0 or not common.stdout.strip():
            return
        common_dir = os.path.join(str(repo), common.stdout.strip())
        wt_root = os.path.join(common_dir, "worktrees")
        if not os.path.isdir(wt_root):
            return
        targets = {os.path.abspath(str(tmp)), os.path.realpath(str(tmp))}
        found = False
        for name in os.listdir(wt_root):
            entry = os.path.join(wt_root, name)
            try:
                with open(os.path.join(entry, "gitdir"), encoding="utf-8") as fh:
                    recorded = fh.read().strip()
            except OSError:
                continue
            wt_dir = os.path.dirname(recorded)
            if os.path.abspath(wt_dir) not in targets and os.path.realpath(wt_dir) not in targets:
                continue
            if os.path.exists(wt_dir):
                continue
            try:
                os.remove(os.path.join(entry, "locked"))
            except OSError:
                pass
            found = True
        if found:
            subprocess.run(
                ["git", "worktree", "prune"],
                cwd=str(repo), capture_output=True, text=True, timeout=15,
            )
    except Exception:
        logger.debug("worktree cleanup failed for %s", tmp, exc_info=True)


def _check_merge_conflict(repo_root, main_branch, branch):
    """Throwaway-worktree conflict preview: create a detached worktree on top of
    ``origin/<branch>``, run ``git merge --no-commit --no-ff origin/<main_branch>`` in
    it, and report the unmerged files. The worktree is removed in a ``finally`` block
    regardless of outcome so this function leaves no trace on the host repo.

    This replaces the prior ``git merge-tree`` approach (2026-08-18 -> 2026-10-XX)
    because merge-tree honours merge drivers declared in .gitattributes, which means
    its "no conflict" verdict can disagree with a real merge when a worktree-less
    merge (the one the dashboard actually performs) does not see the same driver.
    Forcing the merge through a real worktree makes the preview indistinguishable from
    the production merge -- same index, same driver resolution, same conflict set.

    Best-effort by design: any failure here (worktree creation, merge, cleanup,
    timeout, OSErrors) is reported as ``willConflict: None`` rather than crashing or
    silently saying "no conflict". A conflict check that lies on its own failure is
    worse than no check at all.

    Returns:
        dict with keys:
            willConflict (bool | None): True if the merge would produce a conflict,
                False if it would succeed without conflicts, None if the check itself
                failed (best-effort failure, not a "no conflict" verdict). This is the
                source of truth for the preview's conflict detection -- callers should
                treat None as "unknown" rather than "safe".
            conflictFiles (list[str]): File paths that would conflict if merged.
                Empty when willConflict is False or None. Populated only when
                willConflict is True.
            checked (bool): True if the check completed successfully (willConflict
                is a real bool, not None), False if the check itself failed.
    """
    import shutil
    import tempfile

    worktree_path = None
    try:
        worktree_path = tempfile.mkdtemp(prefix="hub-merge-conflict-")
        add_timeout = _worktree_add_timeout()
        # Create a detached worktree on origin/<branch>; --detach means the working
        # tree points at HEAD of that ref without creating a local branch -- nothing
        # to track, nothing to leave behind beyond the directory itself.
        try:
            add = subprocess.run(
                ["git", "worktree", "add", "--detach", "--quiet", worktree_path, f"origin/{branch}"],
                cwd=str(repo_root), capture_output=True, text=True, timeout=add_timeout,
            )
        except subprocess.TimeoutExpired:
            logger.warning(
                "git worktree add timed out for branch %s after %d seconds",
                branch, add_timeout,
            )
            return {"willConflict": None, "conflictFiles": [], "checked": False}
        if add.returncode != 0:
            return {"willConflict": None, "conflictFiles": [], "checked": False}

        # Attempt the merge in the throwaway worktree. --no-commit so we inspect the
        # index without committing; --no-ff so git always creates a merge commit
        # (and therefore always exercises the 3-way merge even when a fast-forward
        # would succeed -- that's exactly the case merge-tree misses).
        merge = subprocess.run(
            ["git", "merge", "--no-commit", "--no-ff", f"origin/{main_branch}"],
            cwd=worktree_path, capture_output=True, text=True, timeout=60,
        )

        # Pull the set of unmerged (conflicting) paths from the index. --diff-filter=U
        # is what git itself uses for "unmerged" -- matches what `git status` reports
        # under "both modified" / "both added" / etc.
        diff = subprocess.run(
            ["git", "diff", "--name-only", "--diff-filter=U"],
            cwd=worktree_path, capture_output=True, text=True, timeout=15,
        )
        if diff.returncode == 0 and diff.stdout.strip():
            files = [f for f in diff.stdout.strip().splitlines() if f]
            return {"willConflict": True, "conflictFiles": files, "checked": True}

        # Merge succeeded without conflicts (or was a no-op fast-forward that we
        # forced into a merge commit). Either way: no conflict files in the index.
        return {"willConflict": False, "conflictFiles": [], "checked": True}
    except (subprocess.SubprocessError, OSError, ValueError):
        return {"willConflict": None, "conflictFiles": [], "checked": False}
    finally:
        # Always clean up: even if the merge timed out or worktree add failed partway,
        # the directory (if created) must be removed so we don't leak on the host repo.
        if worktree_path:
            _cleanup_worktree(repo_root, worktree_path)


def _check_sibling_conflict(repo_root, branch_a, branch_b):
    """Same idea as _check_merge_conflict, but between two SIBLING unmerged branches
    instead of one branch against main (2026-09-16, root-caused live: a coordinator hub
    decomposed one feature into 4 sub-tasks that all edit the same file -- local-
    tool-client.js -- but the model never declared `after` links between them, so each
    was independently branched straight off the same main commit. Every branch's own
    willConflict (checked only against main) correctly said False; the real collision
    was invisible until a human/agent merged them one at a time and hit a real conflict
    on the 2nd branch. willConflict has never checked a branch against a SIBLING still
    sitting unmerged in the same hub -- this closes that blind spot).

    Uses the two branches' own merge-base as the 3-way base (not main_branch): they
    usually branch directly off main, in which case this is equivalent, but it stays
    correct even when one is stacked on top of the other.
    """
    base = subprocess.run(
        ["git", "merge-base", f"origin/{branch_a}", f"origin/{branch_b}"],
        cwd=str(repo_root), capture_output=True, text=True, timeout=10,
    )
    if base.returncode != 0:
        return {"willConflict": None, "conflictFiles": [], "checked": False}
    base_sha = base.stdout.strip()
    if not base_sha:
        return {"willConflict": None, "conflictFiles": [], "checked": False}
    # --write-tree's own 2-branch form always computes the merge-base itself; overriding
    # it takes the separate --merge-base=<commit> OPTION, not a 3rd positional argument
    # (that positional form only exists for the older, write-tree-less --trivial-merge
    # mode) -- confirmed live the hard way: the naive 3-positional-arg form used here
    # first always errored with git's own usage text (exit 129), which this function's
    # broad "non-conflict, non-zero code" branch silently swallowed as checked:False,
    # meaning the sibling-conflict check would have silently never fired for ANY pair.
    result = subprocess.run(
        ["git", "merge-tree", "--write-tree", f"--merge-base={base_sha}", f"origin/{branch_a}", f"origin/{branch_b}"],
        cwd=str(repo_root), capture_output=True, text=True, timeout=30,
    )
    if result.returncode == 0:
        return {"willConflict": False, "conflictFiles": [], "checked": True}
    if result.returncode == 1:
        files = _CONFLICT_LINE_RE.findall(result.stdout)
        return {"willConflict": True, "conflictFiles": files, "checked": True}
    return {"willConflict": None, "conflictFiles": [], "checked": False}


def _branch_changed_files(repo_root, main_branch, branch):
    """Set of files a branch changed relative to its merge-base with main, or None if git fails."""
    try:
        r = subprocess.run(
            ["git", "diff", "--name-only", f"origin/{main_branch}...origin/{branch}"],
            cwd=str(repo_root), capture_output=True, text=True, timeout=15,
        )
    except (subprocess.SubprocessError, OSError):
        return None
    if r.returncode != 0:
        return None
    return {ln.strip() for ln in r.stdout.splitlines() if ln.strip()}


def _annotate_hub_sibling_conflicts(repo_root, branches):
    """Mutates `branches` in place, adding `hubSiblingConflicts: [branch, ...]` to any
    branch whose coordinator hub has another still-unmerged sibling it would conflict
    with. O(members^2) merge-tree calls per hub -- hubs are small (2-4 real sub-tasks in
    every one seen so far), so this stays cheap. Best-effort: a git failure on any one
    pairwise check leaves that pair unflagged rather than raising (matches _check_merge_
    conflict's own "unknown, not a false 'safe'" doctrine for a checked=False result, but
    an unflagged pair here just means a human sees one fewer warning, not a false
    all-clear on the branch's own primary willConflict field).
    """
    by_hub = {}
    for b in branches:
        hub = b.get("hub")
        hub_id = hub.get("id") if hub else None
        if hub_id:
            by_hub.setdefault(hub_id, []).append(b)
            # Always present (never a missing key) for any branch with a hub, even when
            # it's the only one of that hub still unmerged -- a consumer should never
            # need to distinguish "no conflicts" from "field not computed yet".
            b["hubSiblingConflicts"] = []
    for siblings in by_hub.values():
        if len(siblings) < 2:
            continue
        hub0 = siblings[0].get("hub") or {}
        piece_branches = hub0.get("pieceBranches")
        # Separate-branch hub (FF-3): only siblings a piece depends on, or whose changed files
        # overlap its own, can hold it. A hub without pieceBranches keeps the check-every-pair behaviour.
        separate = isinstance(piece_branches, dict) and len(piece_branches) > 1
        branch_to_piece = {br: pid for pid, br in piece_branches.items()} if separate else {}
        deps_by_piece = {}
        files_by_branch = {}
        if separate:
            for st in hub0.get("subTasks") or []:
                if isinstance(st, dict) and st.get("id"):
                    deps_by_piece[st["id"]] = set(st.get("dependsOn") or [])
            for s in siblings:
                files_by_branch[s["branch"]] = _branch_changed_files(
                    repo_root, s.get("mainBranch") or "main", s["branch"])
        for i, b in enumerate(siblings):
            conflicts_with = []
            my_piece = branch_to_piece.get(b["branch"])
            my_deps = deps_by_piece.get(my_piece, set())
            for j, other in enumerate(siblings):
                if i == j:
                    continue
                if separate:
                    other_piece = branch_to_piece.get(other["branch"])
                    if other_piece is not None and other_piece in my_deps:
                        # Held behind its still-unmerged prerequisite.
                        conflicts_with.append(other["branch"])
                        continue
                    reverse_dep = my_piece is not None and my_piece in deps_by_piece.get(other_piece, set())
                    fa = files_by_branch.get(b["branch"])
                    fb = files_by_branch.get(other["branch"])
                    # Unknown changed files (git failure) -> fall back to checking the pair.
                    overlap = fa is None or fb is None or bool(fa & fb)
                    if not (reverse_dep or overlap):
                        continue
                try:
                    sib = _check_sibling_conflict(repo_root, b["branch"], other["branch"])
                except (subprocess.SubprocessError, OSError):
                    continue
                if sib["willConflict"]:
                    conflicts_with.append(other["branch"])
            b["hubSiblingConflicts"] = conflicts_with


_RESOLUTION_LINE_RE = re.compile(r"RESOLUTION:\s*(?:implemented|no-changes-needed|decompose)\b", re.IGNORECASE)


_CANDIDATE_METADATA_LINE_RE = re.compile(r"^(?:###.*|Strength:.*|Files?:.*|Source:.*)$", re.MULTILINE)


_DESCRIPTION_MAX_CHARS = 600


def _prompt_context_body(value):
    """The candidate write-up text carried in a task's promptContext. A dict yields its
    'body' value (None when absent; callers apply their own `or ""`), a str is taken as
    the body itself, and anything else yields an empty string."""
    if isinstance(value, dict):
        return value.get("body")
    if isinstance(value, str):
        return value
    return ""


def _describe_change(data: dict) -> str | None:
    """Best-effort plain-English description of what a branch's task actually changed
    (Grimmethy, 2026-08-20: "I'd also like the unmerged branch reports to include a plain
    english description of the fix or change"). Tries strategies in order of how likely
    they are to already BE real prose written for exactly this purpose, rather than
    parsing a diff or guessing:

    1. adhoc's real agentic Claude pass always ends its own final message with a short
       plain-English summary right after its own RESOLUTION: sentinel line
       (adhoc-agentic-draft.js's prompt asks for this explicitly) -- use it verbatim.
    2. A candidate-fulfillment task (arch_review/observability_fix/performance_fix/etc.,
       via nextCandidateFulfillmentTask) carries the ORIGINAL candidate's own
       Problem/Solution/Benefits write-up in promptContext.body -- real prose written for
       a human, unlike implementResponse itself for this task shape (raw Group-B JSON
       diff instructions, no natural language at all).
    3. A verdict-only source (observability_review/performance_review triage after their
       2026-08-20 redirect, arch_discovery's own candidate write-up, etc.) already has
       plain-prose implementResponse -- use it directly if it doesn't look like JSON,
       stripping the same AC-NNN/Strength/Files header lines if it's in candidate format
       (a genuine verdict IS a candidate write-up now, not just fulfillment tasks).
    4. Fall back to planResponse (still real prose, just less specific).
    """
    def strip_candidate_metadata(text: str) -> str:
        cleaned = _CANDIDATE_METADATA_LINE_RE.sub("", text).strip()
        return re.sub(r"\n{3,}", "\n\n", cleaned).strip()

    # 2026-08-26, Grimmethy: "Does the record in the dashboard properly reflect all the
    # information about this entry?" -- caught live on arch-review-ac-4: a split-resolution
    # task (implementResponse is raw {"mode":"split",...} JSON, no RESOLUTION line, no
    # plain-prose implement) fell all the way through to strategy 2 below and showed the
    # ORIGINAL candidate's problem/solution write-up as the branch's description -- reading
    # exactly like a completed refactor (title unchanged too) even though the branch
    # contains ZERO code changes, only two new sub-candidates appended to the doc. Checked
    # FIRST, ahead of every other strategy: candidateSplitProposals is set exclusively by
    # this exact outcome (see apply-task.js's applyCandidateSplit / local-draft.js's
    # parseCandidateSplit) and is unambiguous where implementResponse's shape is not.
    split_proposals = data.get("candidateSplitProposals")
    if split_proposals:
        titles = [p.get("title") for p in split_proposals if isinstance(p, dict) and p.get("title")]
        titles_text = "; ".join(titles) if titles else f"{len(split_proposals)} sub-candidates"
        if data.get("candidateSplitRoute") == "hub":
            return (
                f"Too large for one pass -- split into {len(split_proposals)} chained piece(s) that become a coordinator hub "
                f"when applied (no code on this branch): {titles_text}"
            )[:_DESCRIPTION_MAX_CHARS]
        return (
            f"Split into {len(split_proposals)} sub-candidate(s), not yet implemented: "
            f"{titles_text}"
        )[:_DESCRIPTION_MAX_CHARS]

    # agentic-draft-common.js appends the raw diff after a `=== DIFF ===` marker
    # (`${summary}\n\n=== DIFF ===\n${task.rawDiff}`). Strip it before any strategy below
    # touches the text -- otherwise a short plain-English summary right before the marker
    # (e.g. "RESOLUTION: implemented\ndone" with nothing else) lets the 600-char slice run
    # straight into the diff itself, showing raw `diff --git ...` hunks as the "What this
    # changes" description instead of prose.
    implement = (data.get("implementResponse") or "").split("=== DIFF ===")[0].strip()

    m = _RESOLUTION_LINE_RE.search(implement)
    if m:
        after = implement[m.end():].strip()
        if after:
            return after[:_DESCRIPTION_MAX_CHARS]

    body = (_prompt_context_body(data.get("promptContext")) or "").strip()
    if body:
        cleaned = strip_candidate_metadata(body)
        if cleaned:
            return cleaned[:_DESCRIPTION_MAX_CHARS]

    if implement and not implement.startswith(("{", "[")):
        text = strip_candidate_metadata(implement) if implement.startswith("###") else implement
        if text:
            return text[:_DESCRIPTION_MAX_CHARS]

    plan = (data.get("planResponse") or "").strip()
    if plan:
        return plan[:_DESCRIPTION_MAX_CHARS]

    return None


# Every apply-task.js commit body carries a `Task: <id> (<domain>/<source>)` trailer (see
# its commitMessage). That id is the join key back to the task's real pipeline log.
_TASK_TRAILER_RE = re.compile(r"^Task:\s*(\S+)", re.MULTILINE)


def _is_real_ship(rec):
    """Whether a done-queue task REALLY shipped code (2026-08-25, "24 of 25 'shipped'
    tasks produced zero code" -- 24 ended with 'no candidates in implement response --
    nothing to apply', closed by deterministic-empty-approve or a 3/3 vote on a 0-char
    draft). True only when the record's own terminalDisposition is 'merged' AND its
    history has an 'applied' stage whose detail is non-empty and is not a no-op marker;
    anything else is a no-op and must not count toward the shipped headline, or every
    dashboard/SLO reading queue/done/ as 'shipped' over-reports by ~24x."""
    if not isinstance(rec, dict) or rec.get("terminalDisposition") != "merged":
        return False
    noop_markers = ("nothing to apply", "no candidates", "noop")
    for h in rec.get("history") or []:
        if not isinstance(h, dict) or h.get("stage") != "applied":
            continue
        detail = (h.get("detail") or "").strip()
        if not detail:
            return False
        if any(marker in detail.lower() for marker in noop_markers):
            return False
        return True
    return False


_HUB_TITLE_LABEL_RE = re.compile(r"^(HUB\d{4,})(?:-\d+)?\b")


def _norm_path(p) -> str:
    try:
        return os.path.realpath(str(p)) if p else ""
    except OSError:
        return os.path.normpath(str(p))


def _history_entry_detail_text(e):
    """The visible line under a history entry's stage label in the Unmerged Branches
    modal. Older/hand-written entries (the pre-task-history.js `{"status": "pending"}`
    shape api_task_requeue used to write, still the shape of a `requeued` event's own
    note today) carry their text in `note`, not `detail` -- confirmed live 2026-09-12:
    observability-fix-ac-158's requeue entry rendered as a bare 'pending' label with
    nothing beneath it, because this used to read ONLY `detail`. Also folds in the
    blockedReasonAtRequeue/priorRejectionFeedbackAtRequeue api_task_requeue now stamps on
    its own `requeued` entry (see that endpoint) -- without this, that data is captured in
    the JSON but still invisible at a click, same failure mode this whole mechanism exists
    to close."""
    parts = []
    if e.get("detail"):
        parts.append(str(e["detail"]))
    elif e.get("note"):
        parts.append(str(e["note"]))
    if e.get("blockedReasonAtRequeue"):
        parts.append(f"(blocked for: {e['blockedReasonAtRequeue']})")
    if e.get("priorRejectionFeedbackAtRequeue"):
        parts.append(f"(prior rejections: {e['priorRejectionFeedbackAtRequeue']})")
    return " ".join(parts) if parts else None


def _summarize_task_record(data, state):
    """Compact pipeline log for one task, for the Unmerged Branches detail modal: the
    full `history[]` (created -> plan -> implement tiers -> review votes -> applied ->
    disposition), plus the fields that say what it did and where it stands."""
    history = data.get("history") or []
    provenance_note = None
    for e in reversed(history):
        if (e.get("stage") or e.get("status")) == "approved" and e.get("detail"):
            provenance_note = e.get("detail")
            break
    # reviewVotes is read ONLY from the structured majorityVote record; history text is never a vote.
    review_votes = None
    mv = data.get("majorityVote")
    if (isinstance(mv, dict) and isinstance(mv.get("approved"), bool)
            and isinstance(mv.get("yes"), int) and isinstance(mv.get("no"), int)
            and isinstance(mv.get("voters"), list)):
        review_votes = {"approved": mv["approved"], "yes": mv["yes"], "no": mv["no"], "voters": list(mv["voters"])}
    return {
        "id": data.get("id"),
        "title": data.get("title"),
        "domain": data.get("domain"),
        "source": data.get("source"),
        "state": state,
        "terminalDisposition": data.get("terminalDisposition"),
        "adhocResolution": data.get("adhocResolution"),
        "description": _describe_change(data),
        "reviewVotes": review_votes,
        "provenanceNote": provenance_note,
        "decomposedFrom": (data.get("promptContext") or {}).get("decomposedFrom"),
        "history": [
            {"stage": e.get("stage") or e.get("status"), "at": e.get("at"), "detail": _history_entry_detail_text(e)}
            for e in history
        ],
    }


# Fallback ONLY for a hub record the coordinator has not re-swept since `subTasks[].phase` was introduced (it is rewritten every tick, so this
# is transient). The real definition is coordinator-sweep.js's childPhase(); the sets below mirror it for statuses that were already there.
_HUB_LEGACY_MERGED = {"done", "gone", "merged", "applied-direct", "filed", "dismissed", "noop", "abandoned", "superseded", "aged-out"}


def _hub_child_phase(st):
    phase = st.get("phase")
    if phase in ("merged", "built", "open"):
        return phase
    status = st.get("status")
    if status in _HUB_LEGACY_MERGED:
        return "merged"
    return "built" if status == "pending-merge" else "open"


def _summarize_hub(data, state):
    subs = [st for st in (data.get("subTasks") or []) if isinstance(st, dict)]
    phases = [_hub_child_phase(st) for st in subs]
    done_n = sum(1 for p in phases if p == "merged")
    built_n = sum(1 for p in phases if p in ("merged", "built"))
    gate = data.get("integrationGate") or {}
    all_children_built = len(subs) > 0 and built_n == len(subs)
    gate_clear = not gate or gate.get("status") in ("passed", "skipped")
    # An ABANDONED piece counts as finished for hub auto-completion (coordinator-sweep.js, on purpose), but it is not code that shipped: a hub whose wiring
    # piece was abandoned is not ready to merge (pf-admin-ui HUB0001 read ready with piece 3/3 abandoned, so its sheet was never rendered). The hub record's
    # `abandonedPiecesWaived: true` is the owner's explicit "merge it anyway".
    abandoned = [st.get("id") for st in subs if st.get("status") == "abandoned"]
    abandon_clear = not abandoned or data.get("abandonedPiecesWaived") is True

    # Per-piece readiness (FF-4): a piece is ready when it is built, its own gate is clear, it is not abandoned (unless waived) and every
    # dependsOn sibling has merged. A dependsOn id that is not a sibling counts as unmerged (safe default).
    phase_by_id = {st.get("id"): ph for st, ph in zip(subs, phases)}

    def _piece_ready(st, phase):
        if phase != "built" or not gate_clear:
            return False
        if st.get("status") == "abandoned" and data.get("abandonedPiecesWaived") is not True:
            return False
        return all(phase_by_id.get(d) == "merged" for d in (st.get("dependsOn") or []))

    # Per-piece verdicts for the hub card (HUB0986-02). Imported lazily to
    # avoid a top-level dependency on hub_card (which depends on branch_verdicts).
    from hub_card import build_hub_card

    piece_verdicts = build_hub_card(data)

    # Piece-based hub (FF-3): when pieceBranches is non-empty, report done using
    # hub_all_pieces_merged from hub_pieces (a read-only predicate that checks each
    # piece's branch is merged). This supersedes the phase-based done count for hubs
    # that use pieceBranches, since the phase field alone does not capture whether the
    # branch has actually been merged into base.
    piece_branches = data.get("pieceBranches") or {}
    if isinstance(piece_branches, dict) and piece_branches:
        from hub_pieces import _piece_for_branch, hub_all_pieces_merged
        # hub_all_pieces_merged expects a callable(piece_for_branch) that takes only a
        # branch string; bind the current hub dict to the two-arg _piece_for_branch.
        piece_for_branch = lambda branch: _piece_for_branch(data, branch)
        if hub_all_pieces_merged(data, piece_for_branch):
            done_n = len(subs)

    return {
        "id": data.get("id"),
        "title": data.get("title"),
        "mode": data.get("mode"),
        "branch": data.get("branch"),
        "source": data.get("source"),
        "domain": data.get("domain"),
        "state": state,
        # done = merged/closed; built = done + finished-but-awaiting-merge (see coordinator-sweep.js childPhase)
        "progress": {"done": done_n, "built": built_n, "total": len(subs)},
        "subTasks": [
            {"id": st.get("id"), "title": st.get("title"), "status": st.get("status"), "phase": phase,
             "dependsOn": list(st.get("dependsOn") or []), "readyToMerge": _piece_ready(st, phase)}
            for st, phase in zip(subs, phases)
        ],
        "integrationGate": {"status": gate.get("status"), "checks": gate.get("checks")},
        "blockedReason": data.get("blockedReason"),
        # Ready to merge = every piece is BUILT (finished, committed, waiting on the merge -- not necessarily merged already) and the
        # integration gate has passed or was skipped. A hub already in done/ shipped.
        "readyToMerge": bool(state == "done" or (all_children_built and gate_clear and abandon_clear)),
        "abandonedPieces": abandoned,
        "pieceVerdicts": piece_verdicts,
        "pieceBranches": dict(data["pieceBranches"]) if isinstance(data.get("pieceBranches"), dict) else {},
    }


# Hold unfinished hub children out of the Unmerged Branches pool (yellow hardening 8/8, 2026-10-02). A child of a model-decomposed hub is often the
# first half of a feature: a helper nothing calls, or a test for code that is not there yet. Alone it can only ever be verified as "hold".
# Its branch is still pushed (apply-task.js pushes every branch so no work lives only on one disk); it is just not LISTED until the hub is
# readyToMerge, so the whole hub reaches verification together. Held: hubs whose children a model decomposed (manual / derived_task, in ANY domain: a
# hub filed with domain 'default' is just as unfinished) and change_review_fix hubs (their regression-test piece is the missing half). Still listed
# as before: function-length, performance and arch-review hubs (independent behaviour-preserving pieces, each mergeable alone) and any hub that owns a
# branch of its own.
HOLDABLE_HUB_SOURCES = ("manual", "derived_task", "change_review_fix")


def hold_unfinished_hub_children_enabled():
    return os.environ.get("AGENT_MANAGER_HOLD_UNFINISHED_HUB_CHILDREN", "true").strip().lower() != "false"


def hub_child_is_held(hub):
    if not hub or not hold_unfinished_hub_children_enabled():
        return False
    if hub.get("state") != "coordinating" or hub.get("readyToMerge") or hub.get("branch"):
        return False
    return hub.get("source") in HOLDABLE_HUB_SOURCES


def partition_held_hub_branches(branches):
    """(listed, held_groups). held_groups has one entry per held hub: its id, title, progress, the pieces not built yet and the held branches."""
    listed, groups = [], {}
    for b in branches:
        hub = b.get("hub")
        if not hub_child_is_held(hub):
            listed.append(b)
            continue
        g = groups.setdefault(hub["id"], {
            "hubId": hub["id"],
            "title": hub.get("title"),
            "progress": hub.get("progress"),
            "waitingOn": [st["id"] for st in (hub.get("subTasks") or []) if st.get("phase") == "open"],
            "branches": [],
        })
        g["branches"].append(b["branch"])
    return listed, list(groups.values())


def branch_trailer_ids(run_git, repo_root, main_branch, full_ref):
    """The `Task:` trailer ids on the branch's commits. Raises when git fails (so a caller that remembers the answer never stores a failure as "no trailers")."""
    return _TASK_TRAILER_RE.findall(run_git(["log", f"origin/{main_branch}..{full_ref}", "--format=%b"], repo_root))


def branch_task_ids(run_git, repo_root, main_branch, full_ref, task_id):
    """The branch name's own id plus the `Task:` trailer ids on its commits. The branch NAME is not the sub-task id for a hub child
    (agent/decompose-<hub> carries HUB0113-01-...), so the trailers are what let the listing find the owning hub -- the same join
    branch_verdicts.resolve_owner uses. Without them a hub child had no hub in the listing and could not be held."""
    try:
        trailers = branch_trailer_ids(run_git, repo_root, main_branch, full_ref)
    except (RuntimeError, subprocess.SubprocessError, OSError):
        trailers = []
    return list(dict.fromkeys([task_id, *trailers]))
