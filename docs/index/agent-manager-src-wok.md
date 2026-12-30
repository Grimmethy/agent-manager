# agent-manager: src/wok/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## make

- `src/wok/make-live.js` -- A JavaScript module that handles merge notices by fast-forwarding a clean, non-diverged live git checkout, and identifies plugins needing restart under src/pipeline and src/dashboard.
- `src/wok/make-live.test.js` -- This file contains Node.js tests that check how a merge handler updates a live git checkout, covering dirty, diverged, clean, and failing checkout cases plus restart reporting.
<!-- wiki-index:end -->
