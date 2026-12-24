# Dashboard navigation (sidebar and phone menu)

Source: `python/dashboard/static/js/nav-sections.js` (pure builder), `python/dashboard/static/js/core-ui.js` (`renderNav`, `renderNavSections`, `renderNavRail`, `loadNavQuickSelect`, `navBuildSections`).

## Section order

Fixed order, top to bottom: **Quick select**, Work, Queue, Ideas, Business, Forges (sub-groups Create / Practice / Other), Knowledge, System. Quick select and Work are open by default; a section holding the active tab opens by itself. Fold choices are remembered per section in localStorage. A tab that is not listed anywhere lands in Forges > Other (plugin tabs of the Forges group) or in a final More section, so a new tab is never lost.

## Quick select rule

- Quick select is the first section and holds the **5 most-opened** tabs over the last **7 days** (today and the 6 UTC days before it), ranked by `pickQuickSelect` from the shared usage returned by `GET /api/nav/state`.
- Ties on opens are broken by visible time, then by tab key, so the order is always the same. Tabs with no opens are left out.
- It is **re-sorted on load only**: `loadNavQuickSelect` reads `/api/nav/state` once when the page loads and freezes the ranking in `navQuickKeys`. There is no timer and no polling, so buttons never move while the page is open.
- The items are copies: each tab keeps its button in its home section too. Tabs without a button of their own (link-only keys such as the queue states) are skipped.
- If the read fails, or no tab has opens yet, Quick select is left out and the rest of the nav is unchanged.

## Desktop and phone share one builder

The desktop sidebar (for example at 1366 px wide), the collapsed icon rail and the phone menu (`max-width: 860px`) all call `navBuildSections()` with the same frozen `navQuickKeys`. They therefore show Quick select first with the same tabs in the same order. Only the collapse button and the icon rail are wide-only. This is pinned by a test in `python/dashboard/static/js/nav-sections.test.js`.

## Drag-sort and reset

Planned, not yet implemented: dragging tabs to reorder them and a reset back to the default order. Nothing in the nav code does this today.

## Phone expand menu

Planned, not yet implemented. Today the phone shows the same sections as one sideways-scrolling row, with the same fold chevrons as the desktop.
