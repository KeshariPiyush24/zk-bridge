#!/bin/bash
set -e

# ZK Bridge Docker entrypoint
# Fail fast if SDK is missing, initialize Wine, stage the proxy, then run the Node server

SDK_DIR="${ZKB_SDK_DIR:-/sdk}"
OPT_SDK_DIR="${ZKB_OPT_SDK_DIR:-/opt/sdk}"
WINE_PREFIX="${WINEPREFIX:-/home/zkb/.wine}"
ZKWORKER_PATH="${ZKB_ZKWORKER_PATH:-/app/worker/zkworker.exe}"
PROXY_PATH="${ZKB_PROXY_PATH:-/app/worker/ZKEMCrypto.proxy.dll}"

# 1. Check SDK: prefer mounted override, fall back to bundled
SDK_OVERRIDE="${ZKB_SDK_OVERRIDE:-}"
if [ -n "$SDK_OVERRIDE" ] && [ -f "$SDK_OVERRIDE/zkemkeeper.dll" ]; then
  SDK_DIR="$SDK_OVERRIDE"
  echo "[entrypoint] SDK override found at $SDK_DIR (mounted)"
elif [ -f "$SDK_DIR/zkemkeeper.dll" ]; then
  echo "[entrypoint] SDK found at $SDK_DIR (bundled)"
else
  echo "ERROR: zkemkeeper.dll not found. Expected at $SDK_DIR (bundled) or $SDK_OVERRIDE (mounted override)" >&2
  exit 1
fi

# 2. Start Xvfb in background
export DISPLAY=:99
Xvfb :99 -screen 0 1024x768x24 > /tmp/xvfb.log 2>&1 &
XVFB_PID=$!
echo "[entrypoint] Xvfb started (PID $XVFB_PID)"

# 3. Initialize Wine prefix
export WINEPREFIX="$WINE_PREFIX"
export WINEARCH=win64
export WINEDEBUG=-all

echo "[entrypoint] Initializing Wine prefix at $WINEPREFIX"
wine64 wineboot -i > /tmp/wineboot.log 2>&1

# 4. Stage a writable copy of SDK into /opt/sdk (or use mounted tmpfs)
if [ ! -d "$OPT_SDK_DIR" ]; then
  mkdir -p "$OPT_SDK_DIR"
fi

echo "[entrypoint] Staging SDK from $SDK_DIR to $OPT_SDK_DIR"
cp -f "$SDK_DIR"/*.dll "$OPT_SDK_DIR/" 2>/dev/null || true
cp -f "$SDK_DIR"/*.exe "$OPT_SDK_DIR/" 2>/dev/null || true

# 5. Install the proxy DLL, keep the original as ZKEMCrypto_real.dll
if [ -f "$OPT_SDK_DIR/ZKEMCrypto.dll" ]; then
  mv "$OPT_SDK_DIR/ZKEMCrypto.dll" "$OPT_SDK_DIR/ZKEMCrypto_real.dll"
  echo "[entrypoint] Renamed ZKEMCrypto.dll -> ZKEMCrypto_real.dll"
fi

cp -f "$PROXY_PATH" "$OPT_SDK_DIR/ZKEMCrypto.dll"
echo "[entrypoint] Installed proxy as $OPT_SDK_DIR/ZKEMCrypto.dll"

# 6. Copy zkworker.exe next to the SDK
cp -f "$ZKWORKER_PATH" "$OPT_SDK_DIR/"
echo "[entrypoint] Copied zkworker.exe to $OPT_SDK_DIR"

# 7. Register the COM server
echo "[entrypoint] Registering zkemkeeper.dll COM server"
if ! wine64 regsvr32 "$OPT_SDK_DIR/zkemkeeper.dll" > /tmp/regsvr32.log 2>&1; then
  echo "ERROR: could not register zkemkeeper.dll under Wine:" >&2
  cat /tmp/regsvr32.log >&2
  exit 1
fi

# 8. Set up worker command if not already set
if [ -z "$ZKB_WORKER_CMD" ]; then
  export ZKB_WORKER_CMD="wine64 $OPT_SDK_DIR/zkworker.exe"
  echo "[entrypoint] Using default worker command: $ZKB_WORKER_CMD"
fi

# 9. Set ZKB_CONFIG to /config/bridge.yaml if not already set
if [ -z "$ZKB_CONFIG" ]; then
  export ZKB_CONFIG=/config/bridge.yaml
  echo "[entrypoint] Using ZKB_CONFIG=$ZKB_CONFIG"
fi

# 10. Run the Node server
echo "[entrypoint] Starting server..."
exec node /app/dist/index.js
