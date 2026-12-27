# agent-manager: python/dashboard/static/js/work-queue/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## list

- `python/dashboard/static/js/work-queue/list-paging.js` -- Pure JavaScript helper module for the work-queue list that computes page requests, tallies filter counts by kind and severity, and merges feature reorderings.
- `python/dashboard/static/js/work-queue/list-renderer.js` -- Builds pure HTML strings for the work-queue unified list view (filter chips, rows, row actions), with a dual browser/Node export.
- `python/dashboard/static/js/work-queue/list-view.css` -- Phone-sized (375 px) stylesheet for the work-queue list, covering row layout, severity colours, filter chips, sort toggle, row actions, and drag handling.
- `python/dashboard/static/js/work-queue/list-view.js` -- A browser and Node-compatible classic script that wires a work-queue list renderer and paging helpers to a host-supplied adapter for fetching, reordering, and opening rows.

## other

- `python/dashboard/static/js/work-queue/LICENSE` -- MIT license text, copyright 2026 Grimmethy, granting permission to use, copy, modify, and distribute the work-queue JavaScript software.
- `python/dashboard/static/js/work-queue/VERSION` -- The file holds the version number, 0.2.0, for the work-queue JavaScript module in the dashboard's static assets.
- `python/dashboard/static/js/work-queue/queue-filter.js` -- Pure, synchronous filter logic for the dashboard's work queue, covering status and kind filter matching, filter counts, and text search over rows.
- `python/dashboard/static/js/work-queue/row-model.js` -- Pure, synchronous JavaScript module that turns work-queue file rows into ordered, nested, colour-coded display rows for the dashboard.
<!-- wiki-index:end -->
