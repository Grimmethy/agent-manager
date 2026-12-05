# Shell Discovery Logic — Investigation Findings

**Status:** Subtask 2 (SHELL_DISCOVERY.md documentation) **cannot proceed as specified.**

**Parent:** HUB0949 — Shell Discovery Logic Investigation

**Date:** 2026-05-27

---

## Findings

### 1. `backend/tests/support/shell.py` does not exist

A search for `shell.py` across the entire repository returned **zero hits**. The file `backend/tests/support/shell.py` referenced in the task scope was never created. No shell-related Python module exists anywhere in the codebase.

### 2. None of the five expected shell functions exist

Because no `shell.py` (or any shell-related Python file) exists in the repository, none of the five shell discovery functions that this documentation would describe are implemented. There is no shell discovery logic to document.

### 3. No System32/SysWOW64/WindowsApps rejection rules exist in shell-related code

| Search term | Hits in code | Notes |
|---|---|---|
| `shell.py` | 0 | No shell module exists |
| `SysWOW64` | 0 | No reference anywhere |
| `WindowsApps` | 0 | No reference anywhere |
| `System32` | 1 | `docs/local-delegation.md:488` — a narrative note in a design log describing a past verification test (`isPathSafe` path-traversal rejection). This is **not** a documented rejection rule for shell discovery logic. |

The single System32 reference is a historical test note, not an implemented rule. No SysWOW64 or WindowsApps references exist anywhere in the codebase.

### 4. Conclusion: Subtask 2 cannot proceed

The documentation task (SHELL_DISCOVERY.md) was scoped to describe existing shell discovery logic — path resolution, environment variable handling, System32/SysWOW64/WindowsApps rejection rules, and Windows-specific shell detection. **None of this logic exists in the repository.** There is nothing to document.

---

## Decision

**Subtask 2 is aborted as specified.** The underlying shell discovery implementation that this documentation was intended to describe does not exist and would need to be created first before any corresponding documentation could be written.

---

## References

- Sibling task HUB0949-1/3: Confirm shell.py absence and enumerate shell-related Python files (noop — confirmed)
- Sibling task HUB0949-2/3: Investigate the single System32 hit and confirm SysWOW64/WindowsApps absence (pending-merge — confirms the zero-hit result)
- `docs/hub0949-findings.md`: Cross-reference findings document
