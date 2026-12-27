# agent-manager: test/corpus/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## chat

- `test/corpus/chat-run-bash.corpus.json` -- A JSON corpus of shell commands labeled by kind (read, write-attempt, network, background) and notes, used to test chat-run bash command classification.
- `test/corpus/chat-tool-gate.corpus.json` -- This is a test corpus of JSON cases that checks which chat tools are enabled or disabled for a given set of user messages, covering explicit prohibitions, plain questions, direct instructions, prohibition-then-permission sequences, and negation traps.
<!-- wiki-index:end -->
