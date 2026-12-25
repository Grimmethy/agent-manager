# Path containment check

**Source:** brain dump entry `bd-1795869542851-path-containment-check`

## Pattern

A two-step guard for model-proposed file writes: an allowlist step, followed by a resolved-prefix containment check that requires a trailing path separator.

## Why the trailing separator matters

A plain `startsWith(rootResolved)` check would accept sibling directories that share the root as a string prefix. For example, `/repo-evil` starts with `/repo`. Appending `path.sep` to the root before the prefix test (`rootResolved + path.sep`) blocks that sibling-prefix escape.

## Code reference

`src/apply-group-b.js:52`, inside `resolveInRepo` (about lines 44-57). The check throws `Refusing to write outside the repo root`. It accepts the root itself or any path beginning with `rootResolved + path.sep`.

## Open item

The allowlist regex step described in the brain dump entry was not found in `src/apply-group-b.js`. A grep for "allowlist" in that file returned no matches. Its location, if it exists elsewhere, is still unverified.
