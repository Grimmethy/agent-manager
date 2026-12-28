# agent-manager: test/fixtures/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## lanes

- `test/fixtures/lanes-colliding.json` -- A JSON array of three GPU lane entries, each listing a gpu, ollamaUrl, and model, with the third also including an id.
- `test/fixtures/lanes-valid.json` -- A JSON array of two entries, each listing a gpu name, an ollamaUrl, and a model name.

## other

- `test/fixtures/ff18-task-text.txt` -- Sets out the task for FF-18, a user authentication module covering registration, bcrypt password hashing, JWT tokens, Redis sessions, login rate limiting, and password reset.
- `test/fixtures/grounding-cases.json` -- A JSON fixture of ten test cases, each pairing search state inputs (hits, scopesTried, scopeLadder) with an expected action such as "next-scope", "grounded", or "closed-empty-search".
- `test/fixtures/p5-principles-skill.md` -- A draft fixture of a principles skill file, with 22 generic rules, each giving a rule, reason, plan question, and review check.
<!-- wiki-index:end -->
