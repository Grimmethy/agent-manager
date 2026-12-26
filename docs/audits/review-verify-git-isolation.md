# Audit: git isolation in src/review-verify.js

Scope: read-only reading of `src/review-verify.js` (1100 lines). Every git invocation was located with three literal searches: `runGit(`, `spawnSync('git'`, and `execFileSync('git'`, plus a broad search for `git` to catch other forms.

## Git invocations

| line | call form | cwd source | verdict |
|---|---|---|---|
| 428 | `runGit(['apply', '-R', '--binary', '--whitespace=nowarn', file], worktreeDir)` (inside `unapplyPartialDiff`) | `worktreeDir` parameter; this file has no call site for `unapplyPartialDiff`, so the value passed in is not established here | unclear |

## Helper side

`runGit(args, cwd)` in `src/agentic-draft-common.js` (line 84) takes an explicit cwd and passes it to `execFileSync('git', args, { cwd, ... })`. It has no fallback to the caller's repo root, so the isolation of line 428 depends only on the `worktreeDir` value its caller supplies.

## Other findings

- `unapplyPartialDiff` is defined at line 422 and not called anywhere in `src/review-verify.js`.
- `prepareAdhocWorktree` is imported but never called in this file; the scratch worktree is created elsewhere.
- The `git` broad search matched only diff-parsing regexes and comments, not git invocations.

Summary: 1 git invocation, 0 inside, 0 outside, 1 unclear.
