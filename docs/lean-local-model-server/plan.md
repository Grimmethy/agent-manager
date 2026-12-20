# Plan: Lean local model server

## Idea

One small supervisor process per host. It starts llama-server with explicit flags (model blob path, context size, gpu layers, mmap, cache settings) and keeps a fixed set of models resident. It loads or unloads a model only when told to, by Forge mode, the GPU broker or the dashboard, never on a timer or on idle. It exposes the same endpoint shape the pipeline's local client already uses, so callers change as little as possible.

## What it replaces and keeps

- Replaces: the ollama scheduler (load, idle eviction, keep-alive), the model registry and pulls.
- Keeps: llama.cpp underneath; the blob files; the GPU broker and Forge mode as the only things that ask for loads and unloads (triggers, not polls).
- Open: the chat-template and tool-call parsing that ollama and our fork do for qwen models. Either call into the fork for those, or port the parser fixes.

## Measure first (FF-1)

Compare ollama and a hand-started llama-server on one model: cold load time off the HDD and off the SSD, resident memory, behaviour across a Forge-mode unload and reload, and whether the tool-call output of the local worker matches. Nothing else in this plan is built before this table is filled.

`scripts/measure-llama-server.js` writes everything between the two markers. Do not edit it by hand.

<!-- ff1:start -->
| Engine | Store | Cold load, s | Server-reported load, s | Tokens/s | VRAM, MiB | Resident memory, MiB (anon / file) | Reload after Forge window, s (blob still cached) | Tool-call output |
|---|---|---|---|---|---|---|---|---|
| Ollama | HDD | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| llama-server | HDD | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| Ollama | SSD | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| llama-server | SSD | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
<!-- ff1:end -->

How to read it:

- **Cold load** starts with none of the model file in the page cache and ends when a short reply is complete. For Ollama the clock starts at the load request, for llama-server at the process start.
- **Server-reported load** is Ollama's own load time, and for llama-server the time from process start to its "server is listening" log line.
- **Resident memory** is summed over the server and its child processes. The file part is mapped model data that the kernel can drop; the anon part is not.
- **Reload after Forge window** does not clear the cache first. The percentage is how much of the model file was still cached when the reload began.
- **Tool-call output** compares two fixed requests (flat arguments, and a nested object with an array) at temperature 0. Both engines get them on `/v1/chat/completions`; the Ollama row is the baseline.
- The notes under the table give each engine's context size and layers on the GPU. If the layers differ, the speed and memory columns are not a fair comparison.

### Running the measurement

One measurement window is approved (owner decision 2026-12-06). The operator runs the script at a quiet time and **announces the window first**: the live model is unloaded for the whole run, and the local lane waits.

1. **Prepare the second store.** The same model must be in two Ollama model directories, one on an HDD and one on an SSD. Copy the live store with `rsync -a <live store>/ <second store>/`. The script checks that both hold the same file and that each is on the right kind of disk.
2. **Use the right user.** Run as the owner of the model files. The kernel hides the cache state of a file from other users, and the script then reports `blob still cached` instead of a cold time.
3. **Use the live settings.** Export the same `OLLAMA_*` tuning variables as the live service (for example flash attention and KV cache type), and `LOCAL_MODEL` as the live lane has it. The private Ollama inherits them. Give llama-server the matching flags after `--`.
4. **Look first.** Without `--unload-window` the command changes nothing. It prints the exact eviction and server commands, and anything it would refuse, then exits with code 2.
5. **Run it** from a terminal:

   ```sh
   node scripts/measure-llama-server.js \
     --model <name:tag> --label "<hardware, for the table>" --lane <lane id> \
     --instances-dir <pipeline instances dir> \
     --hdd-models <store on the HDD> --ssd-models <store on the SSD> \
     --ollama-bin <path to ollama> --llama-server-bin <path to llama-server> \
     --state /tmp/measure-llama-server.json \
     --unload-window -- <extra llama-server flags>
   ```

   On a machine with several GPUs, add `--gpu <index>`.
6. **Do the Forge step when asked**, four times in total: turn Forge mode on, generate one image, turn it off, press Enter.

The table is written after each of the four runs, so an interrupted session keeps the rows it finished. The script loads the live model again at the end, also after an error or Ctrl-C. If the script itself was killed, or says `RESTORE FAILED`, run:

```sh
node scripts/measure-llama-server.js --restore --lane <lane id> --instances-dir <pipeline instances dir> --state /tmp/measure-llama-server.json
```

## Open questions

1. Do the pipeline's local workers depend on any ollama-only API (chat template, tool calls, keep_alive, model listing)?
2. Which models are used now, and can they all run from raw blobs with llama-server?
3. Should the supervisor live in agent-manager or in its own repo?
4. Pin models to the SSD, or measure each first (the owner's rule: SSD only for measured wins)?

Prefer a trigger over a poll or timer: wake on the event that changes the state (a file change, a task-state event, a deadline trigger) and add no setInterval, no repeating timer and no sleep loop.
