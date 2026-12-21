#!/usr/bin/env bash
# Copies the crash-recovery systemd units into DEST_DIR and prints the commands the owner runs.
# This script enables nothing and starts nothing.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$REPO_ROOT/scripts/systemd"
UNITS=(agent-manager-crash-recover.service agent-manager-dashboard.service)

if [ "$#" -ne 1 ]; then
  echo "usage: $0 DEST_DIR   (absolute path; units are copied there, nothing is enabled)" >&2
  exit 2
fi
case "$1" in
  /*) ;;
  *) echo "DEST_DIR must be an absolute path" >&2; exit 2 ;;
esac
DEST_DIR="$1"
mkdir -p "$DEST_DIR"

# Grimm's forced-command key: GRIMM_PUBKEY, else the first line of GRIMM_PUBKEY_FILE.
# Only a single-line ed25519 public key that matches KEY_RE is printed; anything else falls back to a placeholder.
KEY_RE='^ssh-ed25519 [A-Za-z0-9+/=]+( [^"\n]*)?$'
WRAPPER="$REPO_ROOT/scripts/ssh/crash-recover-wrapper.sh"
GRIMM_OPTS='no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding'
key_raw=""
if [ -n "${GRIMM_PUBKEY:-}" ]; then
  key_raw="$GRIMM_PUBKEY"
elif [ -n "${GRIMM_PUBKEY_FILE:-}" ] && [ -r "$GRIMM_PUBKEY_FILE" ]; then
  key_raw="$(head -n 1 "$GRIMM_PUBKEY_FILE" || true)"
fi
key_ok=0
if [ -n "$key_raw" ] && [[ "$key_raw" =~ $KEY_RE ]]; then
  case "$key_raw" in
    *$'\n'*) ;;
    *) key_ok=1 ;;
  esac
fi
if [ "$key_ok" -eq 1 ]; then
  grimm_key="$key_raw"
else
  grimm_key='ssh-ed25519 <grimm-public-key>'
fi

copied=0
unchanged=0
differs=0
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

for unit in "${UNITS[@]}"; do
  sed "s|@REPO@|$REPO_ROOT|g" "$SRC_DIR/$unit" > "$tmp"
  dest="$DEST_DIR/$unit"
  if [ ! -e "$dest" ]; then
    cp "$tmp" "$dest"
    echo "copied $dest"
    copied=$((copied + 1))
  elif cmp -s "$tmp" "$dest"; then
    echo "unchanged $dest"
    unchanged=$((unchanged + 1))
  else
    echo "differs (not overwritten) $dest"
    differs=$((differs + 1))
  fi
done

echo ""
echo "copied: $copied  unchanged: $unchanged  differs: $differs"
echo ""
echo "Run these yourself (system unit, needs root):"
echo "  sudo systemctl daemon-reload"
echo "  sudo systemctl enable $DEST_DIR/agent-manager-crash-recover.service"
echo "Run these yourself (dashboard user unit):"
echo "  systemctl --user daemon-reload"
echo "  systemctl --user enable $DEST_DIR/agent-manager-dashboard.service"
echo "  loginctl enable-linger ${USER:-<your-login>}"
echo ""
echo "Run these yourself (crash-recover SSH path):"
echo "  # authorized_keys line for the wok user (you add it; this script writes nothing):"
echo "  command=\"$WRAPPER\",from=\"192.168.40.0/24\",$GRIMM_OPTS $grimm_key"
if [ "$key_ok" -ne 1 ]; then
  echo "  # no valid grimm key given: set GRIMM_PUBKEY or GRIMM_PUBKEY_FILE to grimm's ed25519 .pub line (make one with: ssh-keygen -t ed25519)"
fi
# Wok's forced-command key for GRIMM's authorized_keys (node-ensure): WOK_PUBKEY, else the first line of WOK_PUBKEY_FILE.
NODE_ENSURE_WRAPPER="${NODE_ENSURE_WRAPPER:-$REPO_ROOT/scripts/ssh/node-ensure-wrapper.sh}"
WOK_FROM="${WOK_FROM:-192.168.40.0/24}"
wok_raw=""
if [ -n "${WOK_PUBKEY:-}" ]; then
  wok_raw="$WOK_PUBKEY"
elif [ -n "${WOK_PUBKEY_FILE:-}" ] && [ -r "$WOK_PUBKEY_FILE" ]; then
  wok_raw="$(head -n 1 "$WOK_PUBKEY_FILE" || true)"
fi
wok_ok=0
if [ -n "$wok_raw" ] && [[ "$wok_raw" =~ $KEY_RE ]]; then
  case "$wok_raw" in
    *$'\n'*) ;;
    *) wok_ok=1 ;;
  esac
fi
if [ "$wok_ok" -eq 1 ]; then wok_key="$wok_raw"; else wok_key='ssh-ed25519 <wok-public-key>'; fi
echo "Run these yourself (node-ensure SSH path, on grimm):"
echo "  # authorized_keys line for the grimm user, pasted on grimm (you add it; this script writes nothing):"
echo "  command=\"$NODE_ENSURE_WRAPPER\",from=\"$WOK_FROM\",$GRIMM_OPTS $wok_key"
if [ "$wok_ok" -ne 1 ]; then
  echo "  # no valid wok key given: set WOK_PUBKEY or WOK_PUBKEY_FILE to wok's ed25519 .pub line"
fi
echo "Run these yourself (sshd LAN-only drop-in, needs root):"
echo "  # replace @WOK_LAN_ADDR@ in the drop-in with this host's 192.168.40.x address${WOK_LAN_ADDR:+ (this host: $WOK_LAN_ADDR)} first"
echo "  sudo install -m 0644 $REPO_ROOT/scripts/systemd/sshd-lan-only.conf /etc/ssh/sshd_config.d/sshd-lan-only.conf"
echo "  sudo sshd -t && sudo systemctl reload ssh"
echo ""
echo "Nothing was enabled or started"

if [ "$differs" -gt 0 ]; then
  exit 3
fi
