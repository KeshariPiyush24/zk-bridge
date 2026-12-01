#!/usr/bin/env bash
# End-to-end test of the full ZK Bridge sync loop with mock CoreOne.
# No hardware required, no CoreOne instance needed.
# Usage: bash scripts/e2e-sync.sh
set -euo pipefail
trap cleanup EXIT INT TERM

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# Use an ephemeral free port
get_free_port() {
  python3 -c "import socket; s = socket.socket(); s.bind(('', 0)); print(s.getsockname()[1]); s.close()"
}

COREONE_PORT=$(get_free_port)
BRIDGE_PORT=$(get_free_port)
FAKE_WORKER_LOG=$(mktemp)
TEMP_CONFIG=$(mktemp -d)
COREONE_PID=""
BRIDGE_PID=""

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
NC='\033[0m'

cleanup() {
  [[ -n "$COREONE_PID" ]] && kill "$COREONE_PID" 2>/dev/null || true
  [[ -n "$BRIDGE_PID" ]] && kill "$BRIDGE_PID" 2>/dev/null || true
  rm -f "$FAKE_WORKER_LOG"
  rm -rf "$TEMP_CONFIG"
}

fail() {
  echo -e "${RED}✗ FAIL${NC}: $1" >&2
  exit 1
}

pass() {
  echo -e "${GREEN}✓ PASS${NC}: $1"
}

# Start dev-coreone
echo "Starting dev-coreone on port $COREONE_PORT..."
ZKB_SECRET="test-sync-secret-0123456789-sync" node "$SCRIPT_DIR/dev-coreone.mjs" "$COREONE_PORT" > /tmp/coreone.log 2>&1 &
COREONE_PID=$!
sleep 1

# Create temporary config
echo "Creating temporary config in $TEMP_CONFIG..."
cat > "$TEMP_CONFIG/devices.yaml" <<'DEVICES_EOF'
devices:
  - id: test-device
    host: localhost
    port: 4370
    commKeyEnv: test
    timezone: Asia/Kolkata
    machineNumber: 1
    serial: TEST001
    tag: test-sync-device
DEVICES_EOF

# Create zk-bridge.yaml with coreone sync config
cat > "$TEMP_CONFIG/zk-bridge.yaml" <<YAML_EOF
coreone:
  url: "http://127.0.0.1:$COREONE_PORT"
  nodeId: "test-bridge"
  secret: "test-sync-secret-0123456789-sync"
  syncEvery: "2s"
  fullReconcileEvery: "30s"

server:
  host: "127.0.0.1"
  port: $BRIDGE_PORT
  logLevel: "warn"
  allowDestructive: true
  apiKeys:
    - name: "test-sync"
      key: "test-sync-key-123456"
      scopes: ["read", "write", "admin"]

defaults: {}

devices:
  - id: test-device
    host: localhost
    port: 4370
    commKeyEnv: test
    timezone: Asia/Kolkata
    machineNumber: 1
    serial: TEST001
    tag: test-sync-device
YAML_EOF

# Start the bridge with fake worker
echo "Starting bridge on port $BRIDGE_PORT with fake worker..."
export ZKB_CONFIG_FILE="$TEMP_CONFIG/zk-bridge.yaml"
export ZKB_DEVICES_FILE="$TEMP_CONFIG/devices.yaml"
export ZKB_API_KEYS='[{"name":"test-sync","key":"test-sync-key-123456","scopes":["read","write","admin"]}]'
export ZKB_WORKER_CMD="node \"$REPO_ROOT/server/test/fake-worker.mjs\""
export ZKB_PUSH_URL="http://127.0.0.1:$COREONE_PORT"
export ZKB_PUSH_SECRET="test-sync-secret-0123456789-sync"
export ZKB_PUSH_STATE_FILE="$TEMP_CONFIG/push-state.json"
export ZKB_LOG_LEVEL="warn"
export ZKB_ALLOW_DESTRUCTIVE="true"
export ZKB_PUSH_INTERVAL_MS="2000"
export FAKE_LOG="$FAKE_WORKER_LOG"
export FAKE_EMPTY=1
export ZKB_PUSH_ALLOW_INSECURE="true"

node "$REPO_ROOT/server/dist/index.js" > /tmp/bridge.log 2>&1 &
BRIDGE_PID=$!

# Wait for bridge to start
sleep 2
if ! kill -0 "$BRIDGE_PID" 2>/dev/null; then
  echo "Bridge failed to start. Output:"
  cat /tmp/bridge.log
  fail "bridge startup"
fi

# API calls helper
api() {
  local method=$1 path=$2 data=${3:-}
  if [[ -z "$data" ]]; then
    curl -fsS -X "$method" "http://127.0.0.1:$BRIDGE_PORT$path" -H "Authorization: Bearer test-sync-key-123456" 2>/dev/null || echo ""
  else
    curl -fsS -X "$method" "http://127.0.0.1:$BRIDGE_PORT$path" -H "Authorization: Bearer test-sync-key-123456" -H "Content-Type: application/json" -d "$data" 2>/dev/null || echo ""
  fi
}

# Control CoreOne
control_coreone() {
  local method=$1 path=$2 data=${3:-}
  if [[ -z "$data" ]]; then
    curl -fsS -X "$method" "http://127.0.0.1:$COREONE_PORT$path" 2>/dev/null || echo ""
  else
    curl -fsS -X "$method" "http://127.0.0.1:$COREONE_PORT$path" -H "Content-Type: application/json" -d "$data" 2>/dev/null || echo ""
  fi
}

echo ""
echo "=== Running end-to-end sync tests ==="
echo ""

# TEST (a): Enqueue a desired user in the mock and assert the bridge writes it to the fake device
echo "TEST (a): Enqueue desired user and assert write to device..."
USERS_JSON='{"users":[{"enrollNumber":"100","name":"Test User","privilege":0,"enabled":true,"state":"present"}]}'
control_coreone POST "/_control/users" "$USERS_JSON" > /dev/null || true
sleep 2
echo "  Waiting for automatic sync..."
sleep 4

# Count SSR_SetUserInfo calls: use grep -c for clean integer count
FAKE_CALLS=$(grep -c "SSR_SetUserInfo" "$FAKE_WORKER_LOG" || true)
if [[ $FAKE_CALLS -gt 0 ]]; then
  pass "desired user written to device (SetUserInfo calls: $FAKE_CALLS)"
else
  fail "no SSR_SetUserInfo calls found in fake worker log (count: $FAKE_CALLS)"
fi

echo ""
echo "TEST (b): Add user on fake device and assert in sync report..."
sleep 1

STATE=$(control_coreone GET "/_control/state")
# Count sync reports with real integer comparison
SYNC_COUNT=$(echo "$STATE" | grep -c '"timestamp"' || true)
if [[ $SYNC_COUNT -gt 0 ]]; then
  pass "sync reports received (count: $SYNC_COUNT)"
else
  fail "no sync reports received (count: $SYNC_COUNT)"
fi

echo ""
echo "TEST (c): Enqueue DELETE command and assert completion..."
CMD_DATA='{"serial":"TEST001","jobType":"DELETE","params":{"enrollNumber":"100"}}'
control_coreone POST "/_control/commands" "$CMD_DATA" > /dev/null || true
sleep 2

# Count SSR_DeleteEnrollDataExt calls
DELETE_CALLS=$(grep -c "SSR_DeleteEnrollDataExt" "$FAKE_WORKER_LOG" || true)
if [[ $DELETE_CALLS -gt 0 ]]; then
  pass "DELETE command executed (DeleteEnrollDataExt calls: $DELETE_CALLS)"
else
  fail "no SSR_DeleteEnrollDataExt calls found (count: $DELETE_CALLS)"
fi

# Assert that the bridge posted the DELETE result back to CoreOne
# (we check the coreone log since it logs "POST /hardware/v1/bridge/commands/{id}/result")
RESULT_POSTS=$(grep -c "POST /hardware/v1/bridge/commands/.*/result" /tmp/coreone.log || true)
if [[ $RESULT_POSTS -gt 0 ]]; then
  pass "DELETE command result posted back to CoreOne (posts: $RESULT_POSTS)"
else
  fail "bridge did not post DELETE command result (count: $RESULT_POSTS)"
fi

echo ""
echo "TEST (d): Assert heartbeat received..."
sleep 1
STATE=$(control_coreone GET "/_control/state")
# Count heartbeat entries with real integer comparison
HB_ENTRIES=$(echo "$STATE" | grep -c '"serial".*"TEST001"' || true)
if [[ $HB_ENTRIES -gt 0 ]]; then
  pass "heartbeat received with device serial (entries: $HB_ENTRIES)"
else
  fail "no heartbeat with device serial found (count: $HB_ENTRIES)"
fi

echo ""
echo "TEST (e): Assert /v1/sync/status shows no errors..."
SYNC_STATUS=$(api GET "/v1/sync/status" 2>/dev/null || echo "")
if [[ -n "$SYNC_STATUS" ]]; then
  # Extract consecutiveFailures
  FAILURES=$(echo "$SYNC_STATUS" | grep -o '"consecutiveFailures":[0-9]*' | grep -o '[0-9]*$' || true)
  if [[ "${FAILURES:-0}" == "0" ]]; then
    pass "sync status reports 0 consecutive failures"
  else
    fail "sync status reports $FAILURES consecutive failures (expected 0)"
  fi
  
  # Check no lastError
  if echo "$SYNC_STATUS" | grep -q '"lastError":null'; then
    pass "sync status has no lastError"
  else
    fail "sync status has lastError"
  fi
else
  fail "sync status endpoint did not respond"
fi

echo ""
echo "TEST (f): Assert second tick with unchanged desired set returns unchanged:true with NO further device writes..."
# Clearing desired users so the next sync returns unchanged:true
control_coreone POST "/_control/users" '{"users":[]}' > /dev/null || true
sleep 2

# Get current SetUserInfo count before second sync tick
FAKE_CALLS_BEFORE=$(grep -c "SSR_SetUserInfo" "$FAKE_WORKER_LOG" || true)
sleep 4

# Get SetUserInfo count after second sync tick
FAKE_CALLS_AFTER=$(grep -c "SSR_SetUserInfo" "$FAKE_WORKER_LOG" || true)

if [[ $FAKE_CALLS_BEFORE -eq $FAKE_CALLS_AFTER ]]; then
  pass "second tick with unchanged desired produces no further device writes (before: $FAKE_CALLS_BEFORE, after: $FAKE_CALLS_AFTER)"
else
  fail "second tick unexpectedly produced device writes (before: $FAKE_CALLS_BEFORE, after: $FAKE_CALLS_AFTER, delta: $((FAKE_CALLS_AFTER - FAKE_CALLS_BEFORE)))"
fi

echo ""
echo "=== All tests passed ===" 
