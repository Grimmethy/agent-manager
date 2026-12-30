# agent-manager: src/config/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## layered

- `src/config/layered-config.js` -- Loads and merges JSON config files from multiple layered sources in order, with later sources overriding earlier ones, validating each and handling required or optional failures.
- `src/config/layered-config.test.js` -- Tests for the layered config loader, covering how it merges global, project, and override JSON sources and handles missing, malformed, or invalid files.
<!-- wiki-index:end -->
