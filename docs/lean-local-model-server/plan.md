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

## Ollama-only API inventory (FF-2)

Read-only inventory of every Ollama-specific endpoint and field the pipeline's local workers and local client use. Evidence is `path:line` from this pass; anything not read in this pass is marked **verify**.

| API or field | Call sites (path:line) | Ollama-only | llama-server equivalent |
|---|---|---|---|
| `POST /api/generate` (plain plan/implement path) | `src/local-client.js:367` (body), `src/ollama-http.js` (`postJson` transport) | yes | `POST /completion` or `/v1/completions` |
| `POST /api/chat` (agentic tool loop) | `src/local-tool-client.js:9` (header), `:886` (`postJson`), `:899` (`postJsonStream`), `:1108` (turn wrapper) | yes | `POST /v1/chat/completions` |
| `keep_alive` (residency, incl. value `0` for unload) | `src/local-client.js:367` (body); `src/local-tool-client.js` imports `KEEP_ALIVE` from `local-client.js` (require block) | yes | none; residency moves to the supervisor |
| `think` (reasoning on/off) | `src/local-client.js:318` (`callOnce`, default `think = true`), `:367` (body), `:298-310` (retry without `think`) | yes | none; **verify** llama-server reasoning flags |
| `THINK_UNSUPPORTED_RE` / `does not support thinking` 400 handling | `src/local-client.js:293` (regex), `:287-291` (comment), `:306`, `:310` | yes (message text is Ollama's) | none; port the retry rule to the supervisor client |
| `options.num_ctx`, `options.num_batch`, `options.num_predict`, `options.temperature`, `options.repeat_penalty` | `src/local-client.js` (options object, ~`:360-366`); `src/local-tool-client.js` `CHAT_OPTIONS` (require block) | no for the field names, yes for the `options` envelope | llama-server flags (`-c`, `-b`, `-n`) at start-up |
| `format` (grammar-constrained JSON) | `src/local-client.js:374` (`body.format`) | yes (Ollama grammar) | `grammar` / `json_schema` on llama-server; **verify** |
| `images` (vision input) | `src/local-client.js` (`body.images`, just after `:374`) | yes (base64 array in `/api/generate`) | **verify** multimodal support of the model |
| `tools` and `tool_calls` | `src/local-tool-client.js:837` (normalises one `/api/chat` turn to `{content, tool_calls}`); request-side `tools` array **verify** | yes (Ollama response shape) | OpenAI-style `tool_calls` on `/v1/chat/completions`; compare in FF-1 |
| `done_reason` | prior grep reported 20 hits in `src`; not read in this pass | **verify** | `finish_reason` on the OpenAI-style response |
| `GET /api/tags` (model listing) | `src/lane-endpoint-health.js:7` (`PROBE_PATH`), `src/node-lane-feed.js:41`, `src/one-shot-lane.js:87`, `src/search/prior-art-overflow.js:12` (comment, probe is used) | yes | `GET /v1/models` |
| `GET /api/ps` (resident model and VRAM) | `src/forge-mode.js:121`, `src/gpu-guard.js:216`, `src/lane-health.js:122` | yes | none in llama-server; supervisor must report residency itself |
| Chat template applied server-side | not confirmed in this pass | **verify** | `--chat-template` / `--jinja` on llama-server |

Notes:

- The `/api/` grep in `src` is noisy: most hits are test fixtures (`src/*.test.js`). Only production call sites are listed above.
- The unload path (`/api/generate` with `keep_alive: 0`) was reported by the orientation pass but not re-read here. **verify** before the supervisor design relies on it.
- `ORNITH_KEEP_ALIVE` (legacy env name read by `KEEP_ALIVE`) was reported at `src/local-client.js:182` and `:172` by the orientation pass; not re-read here. **verify**.

### Gaps

1. `think` has no direct llama-server equivalent in the current client. The 400 fallback at `src/local-client.js:287-310` depends on Ollama's exact error text.
2. `keep_alive` and the never-expire behaviour (`NEVER_EXPIRE` export) must move from the client to the supervisor.
3. `GET /api/ps` is used by three production modules (`forge-mode.js`, `gpu-guard.js`, `lane-health.js`). Each needs a replacement residency signal from the supervisor.
4. Tool-call output format (`tool_calls` normalisation at `src/local-tool-client.js:837`) must be checked against llama-server's OpenAI-style output. This is the FF-1 comparison.
5. The `format` grammar and `images` fields are Ollama request fields. Each needs a llama-server check before migration.
6. The chat template for qwen models is applied server-side by Ollama. It is still open whether llama-server's `--jinja` path produces the same prompt. Unresolved.
7. `ORNITH_KEEP_ALIVE` must be carried into supervisor config, not hard-coded. **verify** its current definition.

## FF-3 supervisor (built, dormant)

Status: **dormant**. The supervisor is built and tested, but nothing in production starts it and no caller points at it yet. The reason is that the FF-1 table above still reads "not measured", and this plan says nothing is wired before it is filled. The local client, tool client, `/api/ps` readers, Forge mode, the GPU guard and the GPU arbiter are unchanged and still talk to Ollama.

Files:

- `src/llama-spec.js`: the explicit llama-server command line (`llamaSpec`). It is shared with `scripts/measure-llama-server.js`.
- `src/llama-supervisor-config.js`: reads and checks the config file named by `LLAMA_SUPERVISOR_CONFIG`. A missing field stops the start with its name. No number has a default.
- `src/llama-supervisor.js`: the state machine for one named model. States are `idle | loading | loaded | unloading | failed`, each with model, since and reason.
  - Readiness comes from llama-server's own `server is listening on` line. The end comes from the child's `exit` event.
  - A dead child is reported as `failed` and never restarted.
  - A load of a different model while one is loaded or loading is refused with `conflict`.
- `src/llama-supervisor-server.js`: the Ollama-shaped endpoint.
- `scripts/llama-supervisor.js`: the entry point. It loads nothing at start, and SIGTERM or SIGINT unloads the child before exit.
- `docs/lean-local-model-server/supervisor-config.example.json`: placeholder config.
- Tests: `test/llama-supervisor.test.js` and `test/llama-spec.test.js` (fake spawn, loopback fake upstream).

Config fields: `listen.host`, `listen.port`, `upstreamPort`, `llamaServerBin`, `keepAlive` (optional; takes over `ORNITH_KEEP_ALIVE`, stored and reported only, never acted on), and `models.<name>`. Each model has `blobPath`, `ctxSize`, `gpuLayers`, `mmap`, `cacheTypeK`, `cacheTypeV`, and optionally `extraArgs`, `batch` and `gpu`.

Endpoints:

- `POST /supervisor/load {model}`, `POST /supervisor/unload`, `GET /supervisor/status`: the only way a model loads or unloads.
- `GET /api/ps`: the loaded model (`name`, `model`, `size` = blob size on disk), or `{models: []}`.
- `GET /api/tags`: the configured models.
- `POST /api/generate` and `POST /api/chat`: forwarded to llama-server.
  - Non-raw requests go to `/v1/chat/completions`, so the chat template applies. Raw generate goes to `/completion`.
  - Streaming is re-emitted as Ollama NDJSON.
  - A request for another model gets 409. With nothing loaded, it gets 503 with state, since and reason.
  - `options.num_ctx`, `keep_alive` and the other load-time fields are dropped.
  - A request with no prompt or messages (including `gpu-arbiter.unloadLane`'s `{keep_alive: 0}`) is answered at once and changes nothing.
- Not mapped yet: `think`, `images`, `context`, and VRAM (`size_vram`) in `/api/ps`. `gpu-guard.js` reads `size_vram`, so it would read 0 behind the supervisor until this is added.

Fix task: fill the FF-1 table at the top of this plan by running `scripts/measure-llama-server.js` on the host. Wiring of the supervisor waits on it.

Milestones (later stages, not built now):

- **Wire residency:** point the `/api/ps` readers at the supervisor `listen` URL via config, and add `size_vram`.
- **Explicit unload:** replace `gpu-arbiter.unloadLane`'s `{keep_alive: 0}` post with `POST /supervisor/unload`. Forge mode and the GPU broker call `/supervisor/load`.
- **Keep-alive retired:** `src/keep-alive.js` becomes a no-op behind the supervisor, and is archived, not deleted.
- **Tool-call parity:** compare `/api/chat` tool-call output against the fork's qwen parser. This is the open question in "What it replaces and keeps".
- **`think`, `images`, `format` parity:** check each against llama-server before callers move (FF-2 gaps 1 and 5).
- **Dashboard card:** a supervisor state card (state, model, since, reason from `GET /supervisor/status`), one column at 375 px.
- **Run as a service:** a host service unit started on boot. It is a process, not a timer.

## Open questions

1. Do the pipeline's local workers depend on any ollama-only API (chat template, tool calls, keep_alive, model listing)?
2. Which models are used now, and can they all run from raw blobs with llama-server?
3. Should the supervisor live in agent-manager or in its own repo?
4. Pin models to the SSD, or measure each first (the owner's rule: SSD only for measured wins)?

Prefer a trigger over a poll or timer: wake on the event that changes the state (a file change, a task-state event, a deadline trigger) and add no setInterval, no repeating timer and no sleep loop.
