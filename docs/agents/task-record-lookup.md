# Task record lookup

Each project keeps its task records in its own pipeline directory. A task record is a single JSON file, and its location is:

```
<pipelineDir>/queue/<stage>/<id>.json
```

- `<pipelineDir>` is the `pipelineDir` field of the project's entry in `projects.json`. The registry is read from `projects.json` (the project registry), and each entry lists its `repoRoot` and `pipelineDir`.
- `<stage>` is the queue state the task is in: `pending`, `review`, `approved`, `blocked`, `done`, `needs-clarification`, `awaiting-confirm`, or `coordinating`.
- `<id>` is the task id.

## One-command lookup

To find the task record for a task id, run:

```
node scripts/task-record.js <taskId>
```

The command prints the path to the task record and its stage. It searches the `queue/<stage>/` folders of the registered projects.

## Exit codes

- `0` (found): the task record exists. The path and stage are printed.
- `1` (not found): no task record with that id exists in any registered project.
- `2` (missing registry): `projects.json` could not be found, so no project can be searched.

## Notes

- This page describes where the task record lives and how to find it. It does not show record contents.
- The `scripts/task-record.js` command is added in a separate step. Until that step is merged, the command above does not exist yet.
