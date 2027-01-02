# Forge Drain Launchers and Toast Emitter Map

This document maps the locations of drain launchers, the toast emitter, and pipeline-paused marker code in the repository. It is consumed by later pieces that add pause-marker checks and remove a false toast.

## Drain launchers

### nw-tick --drain
- **Status**: Not found
- **Grep command**: `grep -rn "nw-tick.*--drain" .`
- **Result**: No hits. The string `nw-tick` appears only in test fixtures (`src/plan-target-guard.test.js:664-674`) as synthetic filenames for plan-target resolution tests, not as a launcher.

### stalled-tick --drain
- **Status**: Not found
- **Grep command**: `grep -rn "stalled-tick.*--drain" .`
- **Result**: No hits. The string `stalled-tick` appears only in `src/schedule-schema.test.js:296` as a migrated-from service name in a schema test, not as a launcher.

### branch-defect-readmit-sweep
- **Launcher file**: `scripts/readmit-sweeps.sh`
- **Launcher line**: 36
- **Grep command**: `grep -n "branch-defect-readmit-sweep" scripts/readmit-sweeps.sh`
- **Result**: Line 36 iterates over sweeps: `for sweep in branch-conflict-readmit-sweep.js branch-defect-readmit-sweep.js; do`
- **Source file**: `src/branch-defect-readmit-sweep.js`

### Verifier launcher
- **Status**: Not found in this repository
- **Grep command**: `grep -rn "verifier" scripts/ src/ --include="*.sh" --include="*.js" | grep -i "launch\|start\|exec\|spawn" | head -20`
- **Result**: The verifier code lives in the `agent-manager-pipeline-ops` repository (a separate plugin repo), not in this core repository. The dashboard has a route at `python/dashboard/routes/verifier_worker.py` but no launcher script in this repo.

## Toast emitter

### 'window started' toast
- **Status**: Not found
- **Grep command**: `grep -rn "window started" .`
- **Result**: No hits matching a toast emitter. The string "window started" does not appear in the codebase as a UI toast message.

### Existing toast references (for context)
- **File**: `python/dashboard/static/js/forge-navigate.js`
- **Lines**: 70, 90
- **Grep command**: `grep -n "toast" python/dashboard/static/js/forge-navigate.js`
- **Result**: Error toasts (not 'window started'). These are excluded from the false-toast removal scope.

## Pipeline-paused marker code

### markerPath definition
- **File**: `src/forge-mode.js`
- **Line**: 40
- **Grep command**: `grep -n "markerPath" src/forge-mode.js`
- **Result**: Line 40: `const markerPath = (env) => path.join(stateDir(env), 'pipeline-paused');`

### Marker write
- **File**: `src/forge-mode.js`
- **Line**: 215
- **Grep command**: `grep -n "pipeline-paused marker created" src/forge-mode.js`
- **Result**: Line 215: `io.log('step 1: pipeline-paused marker created (drains finish their tick and exit; no trigger starts one)');`

### Marker read
- **File**: `src/crash-recovery-plan.js`
- **Line**: 62
- **Grep command**: `grep -n "pipeline-paused marker set" src/crash-recovery-plan.js`
- **Result**: Line 62: `skipped.push({ what: 'pipeline', reason: 'pipeline-paused marker set; not resuming' });`

### Marker remove
- **File**: `src/forge-mode.js`
- **Line**: 275
- **Grep command**: `grep -n "pipeline-paused marker removed" src/forge-mode.js`
- **Result**: Line 275: `io.log('step 3: pipeline-paused marker removed (the triggers restart the drains on their next wake)');`

## Unresolved

- **nw-tick --drain**: The launcher does not exist in this repository. The string `nw-tick` appears only in test fixtures as synthetic filenames.
- **stalled-tick --drain**: The launcher does not exist in this repository. The string `stalled-tick` appears only in a schema test as a migrated-from service name.
- **Verifier launcher**: The verifier code lives in the `agent-manager-pipeline-ops` repository, not in this core repository.
- **'window started' toast**: No toast emitter with this message exists in the codebase.
