#!/bin/bash
# Real-device READ-ONLY proof: worker/spike.sh [host] [port]   (needs ZKPWD env, e.g. ZKPWD=000000)
set -e
cd "$(dirname "$0")"
HOST=${1:-192.168.1.51}; PORT=${2:-4370}
if [ -n "$REQ" ]; then cp "$REQ" /tmp/zk-spike-req.jsonl; else python3 - "$HOST" "$PORT" > /tmp/zk-spike-req.jsonl <<'P'
import json,sys
h,p=sys.argv[1],int(sys.argv[2])
out=[{"id":"1","op":"call","method":"Connect_Net","args":[{"in":h},{"in":p}]},
 {"id":"2","op":"call","method":"GetSerialNumber","args":[{"in":1},{"out":"bstr"}]},
 {"id":"3","op":"call","method":"ReadGeneralLogData","args":[{"in":1}]}]
for i in range(40):
    out.append({"id":"g%d"%i,"op":"call","method":"SSR_GetGeneralLogData","args":[{"in":1},{"out":"bstr"}]+[{"out":"i32"}]*9})
out.append({"id":"x","op":"call","method":"Disconnect","args":[]})
out.append({"id":"q","op":"shutdown"})
print("\n".join(json.dumps(o) for o in out))
P
fi
cp /tmp/zk-spike-req.jsonl ./spike-req.jsonl
docker run --rm -e ZKPWD="${ZKPWD:?set ZKPWD}" -v "$PWD/../sdk:/sdk:ro" -v "$PWD:/w" winebox bash -c '
export DISPLAY=:99 WINE=/usr/lib/wine/wine64 WINEDEBUG=-all
Xvfb :99 -screen 0 800x600x16 >/dev/null 2>&1 & sleep 1; $WINE wineboot -i >/dev/null 2>&1; sleep 3
mkdir -p /opt/sdk && cp /sdk/*.dll /opt/sdk/ && cd /opt/sdk
x86_64-w64-mingw32-gcc -shared -o /tmp/p.dll /w/proxy.c -O1 && mv ZKEMCrypto.dll ZKEMCrypto_real.dll && cp /tmp/p.dll ZKEMCrypto.dll
$WINE regsvr32 /opt/sdk/zkemkeeper.dll >/dev/null 2>&1
cp /w/zkworker.exe . ; $WINE zkworker.exe < /w/spike-req.jsonl 2>/tmp/err.log; echo "--- stderr:"; head -5 /tmp/err.log'
