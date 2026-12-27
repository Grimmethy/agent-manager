# agent-manager: adhoc-replay/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `adhoc-replay/replay-extract.js` -- The script demonstrates that 'extractDeclaredTargets' finds the 'python/test_build_graph.py' target only when the spec text sits in 'promptContext.rawText' (the real pipeline shape), not in a top-level 'rawText' field, and writes the results to a JSON file.
- `adhoc-replay/result.json` -- Replays an extractDeclaredTargets check on two task shapes to show that the target file is found only when the rawText is under promptContext.
<!-- wiki-index:end -->
