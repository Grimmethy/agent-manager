# agent-manager: python/visualize_assets/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## community

- `python/visualize_assets/community-drag-toggle.html` -- A checkbox-labeled HTML overlay, fixed in the top-left corner, that lets users toggle dragging an entire community in the asset visualizer.
- `python/visualize_assets/community-drag.js` -- Adds an opt-in checkbox-controlled drag mode that moves an entire graph community together and saves its positions to the project.
- `python/visualize_assets/community-stats-panel.html` -- A hidden-styled HTML panel template that displays community statistics (file counts, average inbound and outbound links, and review status) in a table, with a placeholder for the data rows.

## crossing

- `python/visualize_assets/crossing-check-badge.html` -- A small fixed-position status badge in the bottom-left corner that displays the message "Checking for edge crossings…" while a visualization runs.
- `python/visualize_assets/crossing-check.js` -- Detects and reduces edge crossings in a pyvis network graph by running a crossing-aware local search on nodes attached to crossing edges, leaving star-leaf nodes fixed.

## node

- `python/visualize_assets/node-detail-panel.html` -- A collapsible dark-themed side panel HTML snippet that displays details for a clicked node in the asset visualizer.
- `python/visualize_assets/node-detail.js` -- Client-side script that shows a clicked graph node's community, import in- and out-degree, and its community's staleness since last review in the node detail panel.

## panel

- `python/visualize_assets/panel-toggles.html` -- A fixed-position HTML panel with three checkboxes that toggle the Search, Node details, and Community stats views in the asset visualizer.
- `python/visualize_assets/panel-toggles.js` -- Wires three checkboxes to show or hide their panels in the visualizer, saving each panel's visibility in localStorage and starting all hidden.

## search

- `python/visualize_assets/search-box.html` -- A search input box, fixed at the top-left of the page, that lets users filter visualized assets by filename or community.
- `python/visualize_assets/search-filter.js` -- Adds a search box to a vis-network graph that dims nodes whose filename, label, or community name doesn't match the typed query, and restores them when the query is cleared.

## other

- `python/visualize_assets/autosave-positions.js` -- Periodically (every 60 seconds, while the tab is open) POSTs the full current set of graph node positions to the server so cached layouts keep updating instead of falling back to the seed layout.
- `python/visualize_assets/autosort-toggle.html` -- A small floating checkbox labeled "Autosort" styled as an overlay in the top-left corner of the visualize_assets page.
- `python/visualize_assets/capture-positions.js` -- Injects a loading overlay and saves the settled vis.js graph node positions server-side once, so later renders skip the physics simulation.
- `python/visualize_assets/fill-ancestor-height.css` -- Styles fill the pyvis network and its ancestors to full height, remove page scrolling, and split the width between the graph and a legend panel.
- `python/visualize_assets/legend-panel.html` -- A legend panel HTML fragment that displays a "Communities" heading and a placeholder for color-coded community rows in asset visualizations.
- `python/visualize_assets/stabilizing-overlay.html` -- A full-screen dark loading overlay in an HTML file that shows "Laying out graph…" while a graph visualization is being positioned.
<!-- wiki-index:end -->
