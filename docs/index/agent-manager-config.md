# agent-manager: config/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `config/import-cycles-allowlist.json` -- A JSON config file that holds an empty list of allowed import cycles, so no circular imports are permitted.
- `config/nodes.example.json` -- The file is a JSON file that defines two placeholder nodes, each with settings for dispatch, pipeline directories, token files, host, heartbeat timeout, and heartbeat interval.
- `config/required-plugins.json` -- Lists a required plugin (agent-manager-hub-tasks, version range ^0.1.0, entry register.js) that the project depends on.
- `config/size-ratchet-allowlist.json` -- A JSON allowlist that records the size limits (line counts) for oversized files and functions, so a size-ratchet check can prevent them from growing further.
- `config/task-domains.template.json` -- Maps each task domain (such as deep_dive, research, or wiki_content) to its working directory kind and success check, as a config template.
<!-- wiki-index:end -->
