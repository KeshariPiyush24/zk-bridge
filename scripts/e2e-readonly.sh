#!/usr/bin/env bash
# Read-only end-to-end check of a running ZK Bridge against a real device.
# Usage: scripts/e2e-readonly.sh <base-url> <api-key> <device-id>   e.g. http://localhost:8080 KEY front-door
set -euo pipefail
BASE=${1:?base url}; KEY=${2:?api key}; ID=${3:?device id}
get() { echo "--- GET $1"; curl -fsS -H "Authorization: Bearer $KEY" "$BASE/v1/devices/$ID/$1" | python3 -m json.tool | head -${2:-25}; }
curl -fsS "$BASE/healthz" >/dev/null && echo "healthz ok"
get status
get info
get time
get users
get "attendance?limit=3" 30
get "operation-logs?limit=2" 20
