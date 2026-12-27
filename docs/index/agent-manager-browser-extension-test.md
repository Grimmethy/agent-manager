# agent-manager: browser-extension/test/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `browser-extension/test/allowlist.test.js` -- A test file that checks whether a function called isUrlAllowed correctly accepts or rejects URLs against allowlist patterns, covering ports, schemes, lookalike hosts, credentials, and malformed input.
- `browser-extension/test/refusal.test.js` -- A Node.js test file using the built-in test runner that checks a refusal module's functions for detecting password fields, forbidden controls like Pay, Checkout, and Delete, and whether Send is allowed by policy.
<!-- wiki-index:end -->
