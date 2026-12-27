# agent-manager: python/dashboard/static/js/lib/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## forge

- `python/dashboard/static/js/lib/forge.js` -- Defines frontend tab-rendering functions that embed the PromptForge, AdForge, and ScriptForge web apps as iframes in the dashboard, using their configured URLs or default localhost ports.
- `python/dashboard/static/js/lib/forge.test.js` -- Tests verifying that forge.js and tokenfold.js define their four render functions (renderTokenfoldTab, renderPromptForgeTab, renderAdForgeTab, renderScriptForgeTab) as globals when loaded in a vm context.

## script

- `python/dashboard/static/js/lib/script-forge.js` -- an empty file
- `python/dashboard/static/js/lib/script-forge.test.js` -- Node.js test file that checks script-forge.js defines a global renderScriptForgeTab function by running it in a sandboxed VM context.

## other

- `python/dashboard/static/js/lib/deep-dive.js` -- The file is the browser-side script for the dashboard's Deep-dive tab, rendering the scouted-repo list, add-repo bar, hotlist toggles, and detail modal.
- `python/dashboard/static/js/lib/discovery.js` -- Renders the Discovery tab of the dashboard, showing arch-discovery runs, produced candidates, and community review rotation status for the active project.
- `python/dashboard/static/js/lib/tokenfold.js` -- Renders the TokenFold stats tab in the dashboard, showing proxy status, tokens saved, and a per-model breakdown fetched from '/api/tokenfold/stats'.
<!-- wiki-index:end -->
