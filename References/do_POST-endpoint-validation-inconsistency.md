# do_POST endpoint validation inconsistency

**Source:** Docs/FUNCTION_LENGTH_CANDIDATES.md:310  
**Date captured:** 2026-11-29  
**Status:** Stale reference — referenced code not present in repository

## Summary

Docs/FUNCTION_LENGTH_CANDIDATES.md:310 documents that `do_POST` (120 lines) handles dozens of distinct API endpoints with "varying validation, database logic, and response patterns" and "makes it impossible to reason about any single endpoint without navigating the entire function." This is a concrete correctness hazard: endpoints with weak validation (e.g., the bin update or photo upload paths) could accept malformed input that corrupts state, while the 120-line monolith makes it difficult to audit which endpoints have proper validation.

## Current State

**The referenced `do_POST` function does not exist in this repository.** After exhaustive search (`grep -rn "do_POST" .`), no definition was found in any source file. The FUNCTION_LENGTH_CANDIDATES.md entry references code that has been removed, refactored elsewhere, or belongs to a different repository.

## Implications

- The observation about validation inconsistency is no longer actionable against current code
- The entry serves as a historical note about a past code quality concern
- No immediate sorting or refactoring work is required

## Classification

- **Type:** Reference note (historical observation)
- **Actionable:** No
- **Tags:** `code-quality`, `validation`, `stale-reference`, `function-length`
- **Filed under:** References (historical observation, not actionable)

---

*This entry was classified as a stale reference. The referenced `do_POST` function is not present in the current codebase. The observation about monolithic endpoint handling remains valid as a general principle but cannot be acted upon until the referenced code is located or the concern is resolved through other means.*
