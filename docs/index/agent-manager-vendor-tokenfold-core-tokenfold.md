# agent-manager: vendor/tokenfold/core/tokenfold/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `vendor/tokenfold/core/tokenfold/__init__.py` -- an empty file
- `vendor/tokenfold/core/tokenfold/cli.py` -- The file is the command-line entry point for TokenFold, a prompt-encoding proxy, providing subcommands to serve, benchmark, encode, and manage its dictionary and config.
- `vendor/tokenfold/core/tokenfold/engine.py` -- Engine facade that adapters use to encode messages, decode text, and stream-decode, with per-scope dictionaries and metrics.
- `vendor/tokenfold/core/tokenfold/hook_pretool.py` -- A Claude Code PreToolUse hook that measures Agent/Task prompt size and, only when TOKENFOLD_HOOK_COMPRESS=1 is set, compresses them via the tokenfold engine.
- `vendor/tokenfold/core/tokenfold/paths.py` -- Defines cross-platform functions that locate tokenfold's data, config, dictionaries, sessions, metrics database, and cache directories, honoring the TOKENFOLD_HOME override.
<!-- wiki-index:end -->
