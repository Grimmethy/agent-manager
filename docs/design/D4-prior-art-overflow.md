# D4: prior-art search model calls overflow to Haiku when the local GPU is busy

Feature Forge entry "prior-art search runner", FF-3. Code: `src/search/prior-art-overflow.js`, used by `src/search/feature-search.js` defaultCallModel.

## The rule
- The local model goes first, always (`lib/sweep-gpu-lock.js` lockedModelFn around `local-client.js` call, phase `feature-search`).
- **Local-busy condition that triggers the Haiku lane:** the local call threw a busy-GPU error and the model never ran, as `feature-search.js isArbiterWait` decides:
  the GPU arbiter's wait timed out ("timed out waiting to reach the head of the queue") or was cancelled, or the single-flight GPU lock was held by another lane for the whole wait ("single-flight lock acquisition timed out ...").
- Only then is that one call (query writing or labelling) sent to Haiku (`claude-haiku-5-5`) through a cloud-providers gateway: `PRIOR_ART_OVERFLOW_URL` when set (not probed), else a lane with `cloud: true` in the lane registry (its `OLLAMA_URL`): each gateway is asked `GET /api/tags` once (`lane-endpoint-health.js`, no inference) and the first that answers is used, switched-on lanes first, then switched-off ones, in registry order. The lane switches are only read; no lane is turned on, and nothing is asked unless an overflow is needed.
- Any other local error (bad output, HTTP 500, connection refused) is not an overflow case: it stays a failure (owner rule: Haiku is overflow, never a failure fallback).
- A failed overflow is written with its reason: `- model: haiku overflow failed for <step>: <reason>` in the queries list (and in the `.prior-art/` log when query writing failed).
- If the overflow call fails too, the original busy error stands, so the existing handling applies: labels pending, or a failed search the overseer re-runs.
- The request goes straight to the gateway, not through `ollama-http.js` postJson, which would take a GPU arbiter lease again.
- prior-art.md records it in the queries list: `- model: haiku (overflow) for <steps>: the local GPU was busy`.
