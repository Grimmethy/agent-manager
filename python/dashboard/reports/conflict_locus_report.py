"""Conflict-locus report for HUB0373-1.

Structured findings on where the 'rebased or redrafted' needs-work verdict is
produced, which gate triggers it, where the drafting prompt lives, and what the
reviewer does. Intended to be imported by sibling pieces (2/6, 3/6, 4/6) that
need these exact paths/lines to make their edits.

Cause determination: (c) the drafting prompt not knowing master moved.
Evidence: `src/lib/prompt-blocks.js` has a `kind === 'main-moved'` branch that
says "the code it was written against has changed and it no longer merges" but
gives no instruction to rebase onto origin/master or check if the change already
landed. The LLM reviewer never evaluates branch readiness -- it only evaluates
applied changes.
"""

# ---------------------------------------------------------------------------
# 1. Verdict producer
# ---------------------------------------------------------------------------
VERDICT_PRODUCER = {
    "file": "python/dashboard/branch_verdicts.py",
    "line": 290,
    "function": "_check_conflicts",
    "returns_when_conflict": (
        '("needs-work", ["conflicts with " + main_branch + " on: " + (", ".join(files))])'
    ),
    "caller": "run_deterministic_checks",
    "caller_line": 318,
    "caller_file": "python/dashboard/branch_verdicts.py",
    "notes": (
        "Uses `git merge-tree --write-tree` to detect conflicts against origin/"
        "main_branch. Exits 1 on conflict; regexes _CONFLICT_RE to extract "
        "conflicting file paths. Returns None (quiet) if no real conflict "
        "markers found -- the check itself failing is not a conflict verdict."
    ),
}

# ---------------------------------------------------------------------------
# 2. Gate that blocks branch readiness
# ---------------------------------------------------------------------------
GATE = {
    "file": "python/dashboard/branch_reverify.py",
    "line": 103,
    "function": "Demotion.demote",
    "condition": (
        "existing verdict is 'merge' AND b['willConflict'] is True -- the "
        "branch used to be mergeable but origin/master moved and now conflicts"
    ),
    "action": (
        "Replaces the merge verdict with a deterministic needs-work record, "
        "writes a task-log journal event, and emits a verdict_recorded event "
        "that the Needs-Work worker reacts to. The 'supersedes' field keeps "
        "the old merge record so it can be restored when the conflict clears."
    ),
    "caller": "demote_or_restore",
    "caller_line": 124,
    "caller_file": "python/dashboard/branch_reverify.py",
    "secondary_gate": {
        "file": "python/dashboard/branch_verdicts.py",
        "line": 318,
        "function": "run_deterministic_checks",
        "condition": "any check (including _check_conflicts) returns non-None → verdict is 'needs-work'",
    },
}

# ---------------------------------------------------------------------------
# 3. Drafting prompt
# ---------------------------------------------------------------------------
DRAFTING_PROMPT = {
    "file": "src/lib/prompt-blocks.js",
    "line": 74,
    "function": "priorVerdictBlock",
    "lines_74_77": (
        "  const intro = pv.kind === 'main-moved'\n"
        "    ? 'Your previous attempt for this task was not rejected, but the "
        "code it was written against has changed and it no longer merges. "
        "Read what follows before you start:'\n"
        "    : 'A reviewer examined your previous attempt for this task and "
        "judged it needs-work. Do not repeat that change; the reasons below "
        "say what is wrong and what to do instead:';"
    ),
    "notes": (
        "For kind 'main-moved' (the conflict case), the prompt describes the "
        "situation but gives NO actionable instruction: no 'rebase onto "
        "origin/master', no 'fetch origin and rebase', no 'check if the "
        "conflict already landed upstream'. The LLM is told the code no "
        "longer merges but not what to do about it. This is the missing "
        "instruction that sibling 3/6 must add."
    ),
}

# ---------------------------------------------------------------------------
# 4. Reviewer
# ---------------------------------------------------------------------------
REVIEWER = {
    "file": "python/dashboard/routes/reviewer_worker.py",
    "line": 1,
    "function": "N/A -- reviewer never evaluates branch readiness",
    "condition": "The LLM reviewer only evaluates applied changes (file diffs, "
        "test results, style). It never checks git state, merge-base, or "
        "origin/master movement. There is no reviewer-side conflict routing.",
    "notes": (
        "Confirmed: no 'willConflict', 'merge-base', 'origin/master', or "
        "'rebase' checks in the reviewer. The reviewer evaluates the patch "
        "content, not the branch's position relative to main. Sibling 4/6 "
        "must add conflict routing if desired, but the natural fix is in "
        "the drafting prompt (sibling 3/6), not the reviewer."
    ),
}

# ---------------------------------------------------------------------------
# 5. Conflict redraft watchdog (related, not the verdict producer)
# ---------------------------------------------------------------------------
CONFLICT_READMIT_SWEEP = {
    "file": "src/branch-conflict-readmit-sweep.js",
    "line": 129,
    "function": "clearStall (dead code, never invoked)",
    "notes": (
        "The sweep itself exists to re-queue branches that hit this same "
        "conflict verdict, but it has its own gating rules (task must be "
        "done, branch ahead of main, conflict seen on two runs at least "
        "SETTLE_MS apart, at most one redraft per task). The sweep is "
        "orthogonal to the verdict producer and does not fix the root cause."
    ),
}

# ---------------------------------------------------------------------------
# 6. Additional path citations (for the 5+ path:line criterion)
# ---------------------------------------------------------------------------
ADDITIONAL_CITATIONS = [
    "python/dashboard/branch_verdicts.py:290",
    "python/dashboard/branch_verdicts.py:318",
    "python/dashboard/branch_reverify.py:103",
    "python/dashboard/branch_reverify.py:124",
    "src/lib/prompt-blocks.js:74",
    "src/branch-conflict-readmit-sweep.js:129",
]

# ---------------------------------------------------------------------------
# Cause determination
# ---------------------------------------------------------------------------
CAUSE = {
    "letter": "c",
    "label": "The drafting prompt not knowing master moved",
    "evidence": (
        "1. The verdict is produced deterministically by git merge-tree "
        "(branch_verdicts.py:_check_conflicts) -- not by a stale ref. "
        "Origin/master ref is queried fresh each run.\n"
        "2. Branches ARE rebased before review in some paths (the conflict "
        "readmit sweep attempts it), but the sweep is not the primary "
        "path -- the primary path is the drafting prompt.\n"
        "3. The drafting prompt (prompt-blocks.js:74-77) has a specific "
        "case for 'main-moved' kind but says only 'the code it was written "
        "against has changed and it no longer merges' with NO instruction "
        "to rebase, fetch, or rebase onto origin/master. This is the "
        "missing piece that causes the loop: the agent drafts against a "
        "stale main, hits the conflict verdict, gets no actionable "
        "instruction, and drafts again against the same stale main."
    ),
    "implications": {
        "sibling_2_6": (
            "Route conflicts from the gate back to drafting instead of a "
            "terminal verdict. The gate is branch_reverify.py:Demotion.demote."
        ),
        "sibling_3_6": (
            "Add rebase-onto-origin/master instruction to the drafting prompt. "
            "The prompt is src/lib/prompt-blocks.js:priorVerdictBlock around "
            "line 75 (the 'main-moved' branch of the intro string)."
        ),
        "sibling_4_6": (
            "Make the reviewer return resolvable conflicts to drafting. "
            "The reviewer currently never evaluates branch readiness -- "
            "this sibling must add that check."
        ),
    },
}

# ---------------------------------------------------------------------------
# Summary table (for human consumption and downstream doc generation)
# ---------------------------------------------------------------------------
SUMMARY_TABLE = [
    ("Stage", "File", "Line", "Function/Symbol", "Role"),
    ("Verdict producer", VERDICT_PRODUCER["file"], VERDICT_PRODUCER["line"],
     VERDICT_PRODUCER["function"], "Produces 'needs-work' on conflict"),
    ("Gate (demote)", GATE["file"], GATE["line"], GATE["function"],
     "Replaces merge→needs-work when willConflict=True"),
    ("Gate (deterministic)", GATE["secondary_gate"]["file"],
     GATE["secondary_gate"]["line"], GATE["secondary_gate"]["function"],
     "Runs all deterministic checks including conflict check"),
    ("Drafting prompt", DRAFTING_PROMPT["file"], DRAFTING_PROMPT["line"],
     DRAFTING_PROMPT["function"], "Presents prior verdict to agent"),
    ("Reviewer", REVIEWER["file"], REVIEWER["line"],
     REVIEWER["function"], "Evaluates applied changes only (no readiness)"),
    ("Conflict sweep", CONFLICT_READMIT_SWEEP["file"],
     CONFLICT_READMIT_SWEEP["line"], CONFLICT_READMIT_SWEEP["function"],
     "Attempts rebase (dead code path for clearStall)"),
]

def get_report():
    """Return the full report as a dict. Importable by sibling pieces."""
    return {
        "task": "HUB0373-1",
        "title": "Locate the conflict verdict producer, gate, drafting prompt and reviewer",
        "verdict_producer": VERDICT_PRODUCER,
        "gate": GATE,
        "drafting_prompt": DRAFTING_PROMPT,
        "reviewer": REVIEWER,
        "conflict_readmit_sweep": CONFLICT_READMIT_SWEEP,
        "additional_citations": ADDITIONAL_CITATIONS,
        "cause": CAUSE,
        "summary_table": SUMMARY_TABLE,
    }


if __name__ == "__main__":
    import json
    print(json.dumps(get_report(), indent=2))
