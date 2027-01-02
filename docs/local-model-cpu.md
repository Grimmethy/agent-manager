# Local-model CPU use: measuring llama-server per call

This doc covers how to measure how much CPU the local model server (llama-server, run through Ollama) uses on each local-model call. The goal is to decide, from measured numbers, whether Ollama's `num_thread` or `num_gpu` options should ever be set away from Ollama's own defaults. Every call goes through `src/local-client.js`. Nothing here calls Ollama's `/api/generate` or `/api/chat` directly.

## The three switches

All three are environment variables, and each one is **unset by default**. When a switch is unset, the client sends nothing for it and Ollama's own defaults apply.

- `LOCAL_MODEL_NUM_THREAD`: unset by default. When set to a whole number, it is passed to Ollama as `num_thread`, the number of CPU threads llama-server uses for a call.
- `LOCAL_MODEL_NUM_GPU`: unset by default. When set to a whole number, it is passed to Ollama as `num_gpu`, the number of model layers offloaded to the GPU. Read the warning below before touching it.
- `LOCAL_MODEL_CPU_LOG`: unset by default. When set, it turns on the per-call CPU log that the render script reads to fill the results table. With it unset, no log is written.

Set these in the environment of the process that makes the local-model calls, e.g the shell that starts the pipeline, or a project's `run.sh`, e.g `LOCAL_MODEL_CPU_LOG=1 ./run.sh`. Do **not** put them in `ollama.service`. That unit owns the resident model, and editing or restarting it reloads the model for every caller.

> The code that reads these switches comes from the earlier steps of this chain. If the code accepts different values from the ones described here, the code wins. Update this doc to match it.

## How to compare runs

1. Make a baseline run with `LOCAL_MODEL_NUM_THREAD` and `LOCAL_MODEL_NUM_GPU` unset and `LOCAL_MODEL_CPU_LOG` set.
2. Change one setting at a time. Never change both knobs in the same run, or you cannot tell which one caused a difference.
3. Use the same prompts for every run, in the same order, so the runs do the same work.
4. After each run, run the render script. It reads the CPU log and writes one row per run into the results table below.
5. Compare each row against the baseline row: CPU per call, wall time per call and tokens per second.

## Warning: `num_gpu` can reload the model

Changing `num_gpu` may make Ollama reload the resident 21 GB model from disk, and every local-model call stalls until the reload finishes.

Only make `num_gpu` runs when a stall is acceptable. Do not try to avoid the reload by restarting `ollama.service` or by changing `keep_alive` or `num_ctx`. Leave those to `src/local-client.js` and the service unit.

## Rule

Do not set `LOCAL_MODEL_NUM_THREAD` or `LOCAL_MODEL_NUM_GPU` on the live system until a measured run in the table below recommends a value.

No thread or layer count is hard-coded here. A recommended value comes only from a measured row.

## Results

The render script fills this section. It replaces everything between the `local-model-cpu` start and end comment markers below and leaves the rest of this file alone. If either marker is missing, the render script should fail rather than append. Do not edit between the markers by hand.

<!-- local-model-cpu:start -->
<!-- empty until the render script writes the measured runs table -->
<!-- local-model-cpu:end -->
