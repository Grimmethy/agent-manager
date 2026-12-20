# agent-manager: scripts/systemd/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## agent

- `scripts/systemd/agent-manager-crash-recover.service` -- Runs a one-shot crash recovery script for Agent Manager at boot, after the network is online, via a systemd unit the owner must enable.
- `scripts/systemd/agent-manager-dashboard.service` -- Runs the Agent Manager web dashboard as a user systemd service that starts at login and restarts automatically if it crashes.
- `scripts/systemd/agent-manager-tailnet-gateway.service` -- Installs and runs the Agent Manager tailnet gateway as a systemd user service, restricting dashboard and plugin access to the owner over Tailscale.

## other

- `scripts/systemd/50-agent-manager-tailscaled.rules` -- Polkit rule letting the 'wok' user restart only tailscaled.service without authentication, scoped to the manage-units action.
- `scripts/systemd/sshd-lan-only.conf` -- description withheld by the privacy check
<!-- wiki-index:end -->
