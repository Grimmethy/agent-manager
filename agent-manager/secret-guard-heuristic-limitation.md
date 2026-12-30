# Risk note: secret path guard is heuristic-only

**Type:** Risk note
**Subject:** `isSecretLookingPath` in `src/accessible-roots.js`
**Related:** brain-dump-sort note (plain note name; its vault path could not be verified)

## What the guard does

`isSecretLookingPath(p)` decides whether a path looks like a credential, using only the path string:

- It matches the basename against `SECRET_BASENAME_RE`: `.env` and `.env.*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `pf-db.env`, and any basename containing `credential`, `secret`, or `token`.
- It flags any path with a `.ssh` or `.gnupg` segment.

It never opens the file and never reads its contents.

## The limitation

A secret stored under a name that does not look like a credential is not caught. Examples that pass the guard:

- `notes.txt` holding an API token
- `config.js` holding a password or key
- Any unprefixed file whose contents are a secret

## How to read this

This guard is a filename heuristic. It must not be read as a content scanner. Nothing in the pipeline scans diffs or file contents for secrets. Do not rely on this check to keep secrets out of committed or pushed output.

`run_bash` is not filtered per file, so the guard does not cover shell reads such as `cat`. The implement prompt tells the model not to read these paths, but that is an instruction, not an enforced control.

## Status

Open. The guard is working as designed for the names it matches. The gap is known and documented here.
