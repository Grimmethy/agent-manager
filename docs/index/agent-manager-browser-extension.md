# agent-manager: browser-extension/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `browser-extension/allowlist.js` -- A JavaScript module that exports an isUrlAllowed function, which checks whether a URL matches an allowlist of http or https origin patterns, with optional "/*" path wildcards.
- `browser-extension/manifest.json` -- A Chrome extension manifest (version 3) named "100xbuilder helper" v0.1.0 requesting tabs, tabGroups, and scripting permissions for 100xbuilder.io, localhost, and 127.0.0.1 hosts.
- `browser-extension/refusal.js` -- The file is a JavaScript module of pure policy checks that detect password fields, flag controls containing buy, pay, checkout, or delete, and allow sending only when an explicit send or submit action is listed.
<!-- wiki-index:end -->
