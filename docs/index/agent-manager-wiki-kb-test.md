# agent-manager: wiki-kb/test/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `wiki-kb/test/secondbrain-fs.test.js` -- Tests for the secondbrain filesystem module, checking that listPages returns sorted Markdown notes while skipping excluded folders and that readPage reads notes and rejects paths escaping the vault.
- `wiki-kb/test/wikilinks.test.js` -- Unit tests for the wikilink parser and resolver in wiki-kb, covering target extraction, case-insensitive basename lookup, and null results for unknown or ambiguous names.
<!-- wiki-index:end -->
