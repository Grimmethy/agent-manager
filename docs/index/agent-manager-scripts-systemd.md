# agent-manager: scripts/systemd/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## agent

- `scripts/systemd/agent-manager-crash-recover.service` -- This file is a systemd oneshot unit that runs scripts/crash-recover.js at boot and calls src/announce-shutdown.js on stop to announce a clean shutdown to the node registry.
- `scripts/systemd/agent-manager-dashboard.service` -- Runs the Agent Manager web dashboard as a user systemd service that starts at login and restarts automatically if it crashes.
- `scripts/systemd/agent-manager-tailnet-gateway.service` -- Installs and runs the Agent Manager tailnet gateway as a systemd user service, restricting dashboard and plugin access to the owner over Tailscale.

## rx580

- `scripts/systemd/rx580-on-limit.path` -- A systemd path unit that triggers rx580-on-limit.service when any of fourteen gateways' plan-limit.json files under ~/.local/state/cloud-providers changes.
- `scripts/systemd/rx580-on-limit.service` -- Systemd unit running one RX 580 lane check against weekly plan limits, retrying failed runs up to five times.

## other

- `scripts/systemd/50-agent-manager-tailscaled.rules` -- Polkit rule letting the 'wok' user restart only tailscaled.service without authentication, scoped to the manage-units action.
- `scripts/systemd/sshd-lan-only.conf` -- description withheld by the privacy check
<!-- wiki-index:end -->
