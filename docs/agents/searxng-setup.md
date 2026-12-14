# SearXNG Setup on wok

SearXNG is installed as a systemd user service on wok, running in its own
Python virtual environment on the HDD. It is a local-only metasearch backend
bound to `127.0.0.1:8080` and speaks JSON to the agent-manager `searxng-client`.

## Pinned version

SearXNG publishes no git tags, so we pin the commit on `master` instead of a
release tag.

| Field           | Value                                                              |
|-----------------|--------------------------------------------------------------------|
| Repo            | `https://github.com/searxng/searxng`                               |
| Branch          | `master`                                                           |
| Commit (pinned) | `41017942909eb759cf3f0ed820d7b8001582ef0a` (verified 2026-12-10)   |

To verify the commit exists on the remote:

```bash
git ls-remote https://github.com/searxng/searxng.git refs/heads/master
```

## Installation

```bash
scripts/install-searxng.sh
```

This creates:

- Python venv at `/media/model-cache/github/_work/searxng`
- `settings.yml` with JSON output enabled and loopback-only binding
- `~/.config/systemd/user/searxng.service`

The script is idempotent: re-running produces identical bytes. It does **not**
enable or start the service -- the owner runs `systemctl --user enable ...` and
`systemctl --user start ...` themselves.

To preview what the script would do without touching real paths:

```bash
scripts/install-searxng.sh --dry-run
```

## Configuration

`settings.yml` uses real SearXNG config keys (see
https://docs.searxng.org/admin/settings/settings.html for the full reference):

```yaml
search:
  formats:
    - html
    - json

server:
  bind_address: "127.0.0.1"
  port: 8080
  secret_key: ""
```

Key points:

- `search.formats` includes `json` so the agent-manager client can parse results.
- `server.bind_address` is `127.0.0.1` -- SearXNG is local-only, never exposed
  on the network. The `searxng-client.js` host guard (`isLocalHost()`) enforces
  this on the consumer side as defense in depth.
- `server.port` is `8080`, matching the default in `src/search/searxng-client.js`.
- `server.secret_key` is empty for development; set it in production.

## Service management

```bash
# Reload, enable, start
systemctl --user daemon-reload
systemctl --user enable searxng.service
systemctl --user start searxng.service

# Check status
systemctl --user status searxng.service

# View logs
journalctl --user -u searxng.service -f

# Stop
systemctl --user stop searxng.service
```

## Client

The agent-manager talks to SearXNG via `src/search/searxng-client.js`:

```js
const { searchSearxng } = require('./src/search/searxng-client');
const results = await searchSearxng('query string');
```

The client defaults to `127.0.0.1:8080` and requests `format=json` in the URL.
It rejects any host that is not `127.0.0.1` or `localhost` via the
`isLocalHost()` guard, returning `SEARXNG_NON_LOCAL_HOST`.
