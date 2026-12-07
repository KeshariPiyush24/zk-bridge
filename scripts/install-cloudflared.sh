#!/usr/bin/env bash
# Installs cloudflared and registers the Cloudflare Tunnel as a boot-time service (Linux: systemd,
# macOS: launchd). Windows hosts: use `install.ps1 -TunnelToken` instead.
# Create the tunnel in Zero Trust > Networks > Tunnels first and add the public hostname ->
# http://localhost:8080 there: a token-based tunnel takes its routes from the dashboard, not a local file.
# Usage: TUNNEL_TOKEN=eyJh... ./scripts/install-cloudflared.sh
set -euo pipefail
: "${TUNNEL_TOKEN:?copy the token from Cloudflare Zero Trust > Networks > Tunnels > your tunnel}"

case "$(uname -s)" in
  Darwin) command -v brew >/dev/null || { echo "Homebrew required on macOS" >&2; exit 1; }
          brew list cloudflared >/dev/null 2>&1 || brew install cloudflared
          CF="$(brew --prefix)/bin/cloudflared" ;;
  Linux)  case "$(uname -m)" in x86_64) A=amd64 ;; aarch64|arm64) A=arm64 ;; *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;; esac
          curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$A" -o /tmp/cloudflared
          sudo install -m 0755 /tmp/cloudflared /usr/local/bin/cloudflared && rm /tmp/cloudflared
          CF=/usr/local/bin/cloudflared ;;
  *) echo "unsupported OS $(uname -s)" >&2; exit 1 ;;
esac

# existing service is kept (to change the token: sudo cloudflared service uninstall)
if [ "$(uname -s)" = Linux ] && systemctl list-unit-files cloudflared.service 2>/dev/null | grep -q cloudflared; then
  echo "cloudflared service already installed; binary upgraded, restarting"
  sudo systemctl restart cloudflared
else
  sudo "$CF" service install "$TUNNEL_TOKEN"
fi
"$CF" --version
