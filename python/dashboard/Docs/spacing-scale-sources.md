# Off-grid spacing sources (step 1 of 5)

Read-only grep over `python/dashboard/templates` and `python/dashboard/static`, excluding `Docs/`. Each row is one hit. Nothing in this file is a fix; it is the map that later steps use. Choosing which hits are off-grid is a manual call for the reviewer.

The search tool caps each query at 20 lines. Counts below come from a literal `grep -F` run, which is uncapped.

## Primary button

`python/dashboard/static/js/workers-tab.js:254` emits the primary button: `<button class="btn btn-primary" ...>Run now</button>`. No `.btn` rule was found in templates or in `python/dashboard/static/css`, so the styling source of the primary button is unknown.

## Hits

| path:line | term | note |
|---|---|---|
| `python/dashboard/static/js/workers-tab.js:254` | btn-primary | emits the primary button (`btn btn-primary`) |
| `python/dashboard/templates/index.html:181` | 1px 6px | CSS comment only, not a rule; inside the block after line 90 |
| `python/dashboard/templates/index.html:90` | 1px 6px (context) | generic `button { padding: 4px 8px; }`, read from the line window 80-99; not a match for `1px 6px` |
| `python/dashboard/templates/index.html:95` | 1px 6px (context) | `nav button { padding-right: 32px; }`, read from the line window 80-99; not a match for `1px 6px` |
| `python/dashboard/static/js/branch-verdicts.js:159` | gap:6px | inline style |
| `python/dashboard/static/js/cloud-dial-panel.js:80` | gap:6px | inline style |
| `python/dashboard/static/js/concepts-and-adhoc-tab.js:334` | gap:6px | inline style |
| `python/dashboard/static/js/queue-tab.js:34` | gap:6px | inline style |
| `python/dashboard/static/js/queue-tab.js:51` | gap:6px | inline style |
| `python/dashboard/static/js/sidebar-and-claude-panels.js:399` | gap:6px | inline style |
| `python/dashboard/static/js/task-detail-modal.js:626` | gap:6px | inline style |
| `python/dashboard/static/js/workers-grid.test.js:44` | gap:6px | test assertion text |
| `python/dashboard/static/js/browser-plugins-grid.test.js:63` | margin-left:6px | test assertion text |
| `python/dashboard/static/js/chips-grid.test.js:5` | margin-left:6px | comment |
| `python/dashboard/static/js/task-detail-modal.js:683` | margin-left:6px | inline style |
| `python/dashboard/static/js/unlaunched-workers-panel.js:34` | margin-left:6px | inline style |
| `python/dashboard/static/js/worker-machine-badge.js:19` | margin-left:6px | inline style |
| `python/dashboard/static/js/worker-switch-ui.js:55` | margin-left:6px | inline style |
| `python/dashboard/static/js/branches-grid.test.js:55` | margin-bottom:10px | test assertion text |
| `python/dashboard/static/js/lib/discovery.js:179` | margin-bottom:10px | inline style |
| `python/dashboard/static/js/models-tab.js:213` | margin-bottom:10px | inline style |
| `python/dashboard/static/js/plugins-tab.js:323` | margin-bottom:10px | inline style |
| `python/dashboard/static/js/workers-grid.test.js:44` | margin-bottom:10px | test assertion text |
| `python/dashboard/static/js/workers-grid.test.js:50` | margin-top:2px | test assertion text |
| `python/dashboard/static/js/needswork-worker-panel.js:104` | margin-top:2px | inline style |
| `python/dashboard/static/js/needswork-worker-panel.js:108` | margin-top:2px | inline style |
| `python/dashboard/static/js/needswork-worker-panel.js:114` | margin-top:2px | inline style |
| `python/dashboard/static/js/verifier-worker-panel.js:96` | margin-top:2px | inline style |
| `python/dashboard/static/js/stalled-worker-panel.js:98` | margin-top:2px | inline style |
| `python/dashboard/static/js/stalled-worker-panel.js:112` | margin-top:2px | inline style |
| `python/dashboard/static/js/stalled-worker-panel.js:128` | margin-top:2px | inline style |
| `python/dashboard/static/js/branches-grid.test.js:47` | margin-top:2px | test assertion text |
| `python/dashboard/static/js/brain-dump-and-second-brain.js:779` | margin-top:2px | inline style |
| `python/dashboard/static/js/browser-plugins-grid.test.js:43` | margin-top:2px | test assertion text |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:123` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:127` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:133` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:154` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:157` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:160` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:167` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:181` | margin-top:2px | inline style on `<details>` |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:192` | margin-top:2px | inline style on `<details>` |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:214` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-workers-panel.js:230` | margin-top:2px | inline style |
| `python/dashboard/static/js/pipeline-ops-owner-batch.js:10` | margin-top:2px | inline style |
| `python/dashboard/static/js/sidebar-and-claude-panels.js:162` | margin-top:2px | inline style |
| `python/dashboard/static/js/sidebar-and-claude-panels.js:167` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:117` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:140` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:170` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:176` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:186` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:190` | margin-top:2px | inline style |
| `python/dashboard/static/js/context-worker-panel.js:196` | margin-top:2px | inline style |
| `python/dashboard/templates/index.html:178` | .meta | `.worker-card .meta` rule |
| `python/dashboard/templates/index.html:180` | .meta | `p.meta` rule |
| `python/dashboard/templates/index.html:230` | .meta | `.wf-node .meta` rule |
| `python/dashboard/templates/index.html:298` | .meta | `.task-history-row .meta` rule |
| `python/dashboard/templates/index.html:374` | .meta | `.bd-entry .meta` rule |
| `python/dashboard/templates/index.html:387` | .meta | comment |
| `python/dashboard/templates/schedule.html:17` | .meta | `.meta` rule in a separate template |
| `python/dashboard/templates/wikilink_card.html:16` | .meta | `.meta` rule in a separate template |
| `python/dashboard/templates/dirty_repo_card.html:14` | .meta | `.meta` rule in a separate template |
| `python/dashboard/templates/questions.html:19` | .meta | `.meta` rule in a separate template |
| `python/dashboard/templates/post_op.html:16` | .meta | `.meta` rule in a separate template |
| `python/dashboard/templates/concerns.html:20` | .meta | `.meta` rule in a separate template |
| `python/dashboard/static/atomizer.html:13` | .meta | `.meta` rule |
| `python/dashboard/static/js/shared-grid.test.js:27` | .meta | `SHARED` list entry `.worker-card .meta` |
| `python/dashboard/static/js/shared-grid.test.js:48` | .meta | `.worker-card .meta` margin-top assertion |
| `python/dashboard/static/js/shared-grid.test.js:49` | .meta | `.worker-card .meta` font-size assertion |
| `python/dashboard/static/js/switch-confirm.test.js:9` | .meta | matches `import.meta`, not a class |
| `python/dashboard/static/js/joblist-spacing.test.js:9` | .meta | test title for `p.meta` |
| `python/dashboard/static/js/joblist-spacing.test.js:10` | .meta | `p.meta` assertion |

Some `.meta` lines were cut from the tool output after `joblist-spacing.test.js:10` (21 hits in total; the last two are not listed here).

## Terms with no hit

| term | result |
|---|---|
| button.btn.btn | no hit in python/dashboard/templates or python/dashboard/static (literal grep) |
| span.badge.idle.worker | no hit in python/dashboard/templates or python/dashboard/static (literal grep) |
| span.worker | no hit in python/dashboard/templates or python/dashboard/static (literal grep) |

## Notes

- The two-word `1px 6px` query matched lines that hold `1px` and `6px` separately. Its 20 results are not real hits. The literal string has one hit, `index.html:181`, which is a comment.
- Line numbers for `index.html` come from a read of lines 80-99 and from the literal grep; they are confirmed.
- The `margin-top:2px` list is complete (32 lines, from a literal grep).
