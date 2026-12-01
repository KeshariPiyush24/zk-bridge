#!/usr/bin/env bash
# Builds dist-windows/zk-bridge-windows-x64.zip (needs Docker, curl, unzip, zip).
# Includes the vendor SDK (bundled with eSSL permission).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$ROOT/dist-windows"
WORK="$DIST/work"
BUNDLE="$DIST/zk-bridge"
APT_MIRROR="${APT_MIRROR:-http://mirrors.edge.kernel.org/ubuntu}"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

rm -rf "$DIST"
mkdir -p "$WORK"

echo "[1/6] worker + proxy (mingw, in Docker)"
docker build --platform linux/amd64 --build-arg "APT_MIRROR=$APT_MIRROR" --target worker-build -t zk-bridge-worker-build "$ROOT"
cid=$(docker create --platform linux/amd64 zk-bridge-worker-build)
docker cp "$cid:/build/zkworker.exe" "$WORK/zkworker.exe"
docker cp "$cid:/build/ZKEMCrypto.proxy.dll" "$WORK/ZKEMCrypto.proxy.dll"
docker rm "$cid" >/dev/null

echo "[2/6] server (tsc + production node_modules, in Docker)"
docker build --platform linux/amd64 --build-arg "APT_MIRROR=$APT_MIRROR" --target server-build -t zk-bridge-server-build "$ROOT"
cid=$(docker create --platform linux/amd64 zk-bridge-server-build)
docker cp "$cid:/build/dist" "$WORK/dist"
docker cp "$cid:/build/node_modules" "$WORK/node_modules"
docker cp "$cid:/build/package.json" "$WORK/package.json"
docker rm "$cid" >/dev/null

echo "[3/6] no native addons (a Linux-built node_modules must run on Windows unchanged)"
native=$(find "$WORK/node_modules" -name '*.node' | wc -l | tr -d ' ')
if [ "$native" != "0" ]; then echo "ERROR: $native native .node files in node_modules"; find "$WORK/node_modules" -name '*.node'; exit 1; fi

echo "[4/6] Node.js 20 for Windows, verified against nodejs.org's SHASUMS256.txt"
BASE="https://nodejs.org/dist/latest-v20.x"
curl -fsSL "$BASE/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
line=$(grep -E ' node-v20\.[0-9]+\.[0-9]+-win-x64\.zip$' "$WORK/SHASUMS256.txt" || true)
[ -n "$line" ] || { echo "ERROR: no node-v20.*-win-x64.zip entry in SHASUMS256.txt"; exit 1; }
want=$(echo "$line" | awk '{print $1}')
zipname=$(echo "$line" | awk '{print $2}')
curl -fsSL "$BASE/$zipname" -o "$WORK/$zipname"
got=$(sha256 "$WORK/$zipname")
[ "$want" = "$got" ] || { echo "ERROR: SHA256 mismatch for $zipname (want $want, got $got)"; exit 1; }
echo "      $zipname sha256 OK ($got)"
unzip -q "$WORK/$zipname" -d "$WORK"
NODE_EXE="$WORK/${zipname%.zip}/node.exe"
[ -f "$NODE_EXE" ] || { echo "ERROR: node.exe missing from $zipname"; exit 1; }

echo "[5/6] assemble"
mkdir -p "$BUNDLE"/{app,runtime,bin,config,scripts,logs,data,sdk}
cp -R "$WORK/dist" "$BUNDLE/app/dist"
cp -R "$WORK/node_modules" "$BUNDLE/app/node_modules"
cp "$WORK/package.json" "$BUNDLE/app/package.json"
cp "$NODE_EXE" "$BUNDLE/runtime/node.exe"
cp "$WORK/zkworker.exe" "$WORK/ZKEMCrypto.proxy.dll" "$BUNDLE/bin/"
cp -R "$ROOT/sdk"/*.dll "$BUNDLE/sdk/"
cp "$ROOT/windows/zk-bridge.env.example" "$ROOT/config/devices.example.yaml" "$ROOT/config/zk-bridge.example.yaml" "$BUNDLE/config/"
cp "$ROOT"/windows/{lib,install,uninstall,run,status,restart}.ps1 "$BUNDLE/scripts/"
cp "$ROOT/windows/README-WINDOWS.txt" "$BUNDLE/README-WINDOWS.txt"
cp "$ROOT/docs/WINDOWS.md" "$ROOT/docs/PUSH.md" "$BUNDLE/"

echo "[6/6] zip"
( cd "$DIST" && zip -q -r zk-bridge-windows-x64.zip zk-bridge )
ZIP="$DIST/zk-bridge-windows-x64.zip"
unzip -l "$ZIP" | grep -E ' zk-bridge/(scripts|runtime|bin|config)/[^/]+$| zk-bridge/[^/]+$| zk-bridge/app/(package.json|dist/index.js)$'
# every file install.ps1 requires must be in the zip
for f in zk-bridge/app/dist/index.js zk-bridge/runtime/node.exe zk-bridge/bin/zkworker.exe zk-bridge/bin/ZKEMCrypto.proxy.dll zk-bridge/config/zk-bridge.env.example zk-bridge/config/devices.example.yaml zk-bridge/config/zk-bridge.example.yaml zk-bridge/scripts/{lib,install,uninstall,run,status,restart}.ps1; do
  unzip -l "$ZIP" "$f" >/dev/null || { echo "ERROR: $f missing from the zip"; exit 1; }
done
# Checks read a captured listing: `unzip -l | grep -q` under pipefail reports failure when grep exits early (SIGPIPE),
# which made the SDK check fail on a correct zip and would let the .mdb check pass on a leaky one.
LISTING=$(unzip -l "$ZIP")
grep -qE 'zk-bridge/sdk/zkemkeeper\.dll' <<<"$LISTING" || { echo "ERROR: zkemkeeper.dll missing from the bundle"; exit 1; }
if grep -qiE '\.mdb' <<<"$LISTING"; then echo "ERROR: database files leaked into the bundle"; exit 1; fi
echo
echo "OK  $ZIP  ($(du -h "$ZIP" | awk '{print $1}'), sha256 $(sha256 "$ZIP"))"
