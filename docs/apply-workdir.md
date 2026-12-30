# Apply working copy per project (apply-workdir)

By default, apply runs git-mutating steps in the checkout you edit (AGENT_MANAGER_REPO_ROOT). Setting a project to `dedicated` makes apply use its own clone instead, so the pipeline never stashes or resets your live work.

## Settings

- `AGENT_MANAGER_APPLY_MODE`: `in-place` (default, today's behaviour) or `dedicated`.
- `AGENT_MANAGER_APPLY_WORKDIR`: optional path for the dedicated clone. Defaults to `<pipelineDir>/apply-workdir`.
- `AGENT_MANAGER_APPLY_REPO_ROOT`: an explicit apply directory. It always wins, in either mode.

A dedicated workdir must sit outside the repo. If `pipelineDir` defaults to the repo root, set `AGENT_MANAGER_PIPELINE_DIR` to a directory outside it.

## Behaviour

- The clone is created on the first apply, then `git fetch origin` and a hard reset to `origin/<base>` run before each apply.
- Applied work is pushed to origin exactly as before.
- Nothing runs on a timer. The trigger is the apply stage starting.

## Rollout

1. Turn `dedicated` on for one small project only.
2. Run an approved task through apply.
3. Confirm `git -C <repoRoot> status --porcelain` is unchanged by that apply.
4. Only then enable more projects.
