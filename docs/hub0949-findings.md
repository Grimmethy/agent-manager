# HUB0949 Findings: System32/SysWOW64/WindowsApps Rejection Rules

## Investigation Summary

This task investigated whether the codebase contains documented rejection rules for System32, SysWOW64, or WindowsApps paths in shell discovery logic.

## Findings

### Single System32 Hit

**Location:** `docs/local-delegation.md:488`

**Content:** A narrative note in the Apply pass verification section describing a past test outcome:

> "Unit-style smoke test of the applied logic against the real directory tree: real file read succeeded, a `../../../Windows/System32/...` traversal was rejected, and — the specific bug caught above — a `../consumer-evil-sibling/secret.txt` sibling-prefix escape was correctly rejected too."

**Context:** This is a design log entry documenting the verification of `isPathSafe` logic in `ornith-agent-test.js`. It records that a path-traversal attempt through `../../../Windows/System32/...` was rejected by the `isPathSafe` check. This is **not** a rejection rule to be implemented — it is a historical note about a test that was run.

The surrounding section (lines 477–494) describes the Apply pass verification process where the implementation was tested against adversarial inputs including the System32 traversal.

### Zero-Hit Searches

The following terms were searched across the entire repository with **zero hits**:

- `sysWOW64`
- `_sysWOW64`
- `WindowsApps`
- `syswow64`

## Conclusion

**No documented rejection rules for System32/SysWOW64/WindowsApps exist in this codebase.**

The single System32 reference is a narrative note in a design log describing a past verification test, not a rule or specification for shell discovery logic. The absence of any SysWOW64 or WindowsApps references confirms that no such rejection rules have been documented or implemented.

## Implications

For the broader task of shell discovery logic (HUB0946-01), this means:

1. No existing rules need to be preserved or migrated
2. If shell discovery rejection rules for these paths are required, they would need to be designed and implemented from scratch
3. The `isPathSafe` check in `ornith-agent-test.js` provides a precedent for path-safety validation, but it is designed for file-system access sandboxing, not shell discovery

---

*Generated as part of HUB0949 verification pass*
