# ZK Bridge on Windows Server

Runs natively on Windows (no Docker, no Wine): the vendor SDK is a Windows COM library, so on Windows it just works in place. One service-less install under one folder, one Scheduled Task, one COM registration. It pushes punches to CoreOne over **outbound HTTPS only** (see [PUSH.md](PUSH.md)) and listens on `127.0.0.1` only, so no firewall rule, tunnel or port forwarding is needed.

```
 eSSL device  <--TCP 4370 (LAN)-->  [ Dell / Windows Server: ZK Bridge ]  --HTTPS POST (outbound)-->  CoreOne on Railway
```

## What changes on the server (and what never does)

| Changes | Never touched |
|---|---|
| Files under one folder, e.g. `C:\zk-bridge` | Firewall rules |
| COM registration of ProgID `zkemkeeper.ZKEM` (HKLM\SOFTWARE\Classes) | Network adapters, IP, DNS, DHCP, hosts, routes |
| One Scheduled Task named `ZK Bridge` (SYSTEM, at startup) | PATH / system environment variables |
| | Windows services, IIS, SQL, POS or billing software |
| | Any port: the bridge listens on `127.0.0.1` only |

`uninstall.ps1` reverses all three changes. If another program already registered `zkemkeeper.ZKEM`, the installer refuses unless you pass `-Force`, and then remembers the old path and restores it on uninstall.

## Before you start

1. **Static addressing.** Give the Dell a static IP or a DHCP reservation on the router, and do the same for the device. The bridge finds the device by IP; if the device's address changes, it stops working.
2. **Network paths.** The Dell must reach the device on TCP 4370 and CoreOne on HTTPS 443 (normal outbound internet).
3. **You need:** the device's comm key (the string, e.g. `000000`), and, for push, CoreOne's receiver URL and shared secret (see [COREONE-RECEIVER.md](COREONE-RECEIVER.md)). The 64-bit vendor SDK DLLs are bundled; point `-SdkSource` at a custom copy if you have a newer version.
4. **PowerShell 5.1+** (built into Windows Server 2016+) and an administrator account. Nothing to install: Node.js ships inside the bundle.

## Install

On your build machine: `bash scripts/build-windows-bundle.sh` produces `dist-windows/zk-bridge-windows-x64.zip` (includes the bundled SDK). Copy the zip to the server (USB or file share). If the zip was downloaded, run `Unblock-File` on it first.

In an **elevated** PowerShell on the server:

```powershell
Expand-Archive .\zk-bridge-windows-x64.zip -DestinationPath C:\          # creates C:\zk-bridge (no spaces in the path)
cd C:\zk-bridge\scripts
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Or to use a custom/newer SDK folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -SdkSource C:\custom-sdk
```

The installer checks the bundle, verifies that zkemkeeper.dll is 64-bit, stops any old copy, stages the SDK, registers COM (and verifies the registry), creates `config\zk-bridge.env` with a random local API key (shown once), restricts that file to SYSTEM and Administrators, tests TCP reachability of each device, registers and starts the task, waits for `/healthz`, asks the bridge for the first device's status, and prints a report of every change. Re-running it is safe: it never overwrites your config.

## Configure

- `config/zk-bridge.yaml`: unified config file holding `coreone:` (optional sync), `server:`, `defaults:`, and `devices:` sections.
- Each device: `id`, `host` (device IP), `port` (default 4370), `commKeyEnv` (name of the env var holding the comm key), `timezone` (IANA name, e.g. `Asia/Kolkata`), plus optional `tag`, `serial`, `syncEvery` (per-device override), and sync policy fields (`onConflict`, `onDeviceDelete`).
- Comm keys: stored in env vars only, referenced by name in the YAML.

```yaml
# config/zk-bridge.yaml
coreone:
  url: https://your-coreone/hardware/v1/bridge
  nodeId: your-node-id
  secret: ${ZKB_BRIDGE_SECRET}
  syncEvery: 60s
  fullReconcileEvery: 15m

devices:
  - id: 1
    host: 192.168.1.51
    port: 4370
    commKeyEnv: ZKB_KEY_DEVICE_1
    timezone: Asia/Kolkata
    tag: front-door
```

Env vars for secrets:
```
ZKB_KEY_DEVICE_1=000000
ZKB_BRIDGE_SECRET=your-shared-secret-with-coreone
ZKB_PUSH_SECRET=your-push-secret (if using legacy push-only mode)
```

Also update `config/zk-bridge.env` with server and push settings if needed.

## Check, update, remove

| Task | Command |
|---|---|
| Health report (task, processes, device, push progress, last log lines) | `status.ps1` |
| Restart after a config change | `restart.ps1` |
| Update | `Stop-ScheduledTask 'ZK Bridge'`, replace `app\`, `bin\` and `scripts\` from the new zip, run `install.ps1 -SdkSource C:\zk-bridge\sdk`, which reuses the already-staged SDK |
| Logs | `C:\zk-bridge\logs\zk-bridge.log` (server) and `supervisor.log` (restarts). Rotated at 10 MB, 5 kept |
| Remove | `uninstall.ps1` (add `-RemoveData` to also delete config, data and logs) |

The task starts at boot, and the supervisor restarts node within 5 s if it exits (60 s back-off after repeated crashes). Push progress survives reboots: it lives in `data\push-state.json`, and anything not yet delivered is still on the device.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| installer: "already registered to ..." | Other software uses `zkemkeeper.ZKEM`. Use `-Force` only if you accept replacing it (restored on uninstall) |
| installer: "not 64-bit" | Wrong SDK folder; the worker is x64 |
| installer warns device not reachable | Wrong IP, different subnet/VLAN, device off, or a firewall between them: test `Test-NetConnection <ip> -Port 4370` |
| status shows 502 / `device-unreachable`, device pingable | Wrong comm key (must be the string, e.g. `000000`) or another program holds the device's single connection (close eTimeTrackLite) |
| push `lastError` = `401` | `ZKB_PUSH_SECRET` differs from CoreOne's, or the server clock is off by more than 5 minutes |
| push `lastError` = fetch/ENOTFOUND/timeout | No outbound HTTPS to CoreOne from that server (proxy, DNS) |
| Task shows running but no `/healthz` | Read `logs\zk-bridge.log`; port 8080 in use: set `ZKB_PORT` |
| Antivirus removes `zkworker.exe` or the proxy DLL | Add an exclusion for `C:\zk-bridge`; both are unsigned |

## Not yet verified on real Windows

Everything below runs on a normal Windows Server in theory but has **not** been run on one yet. The scripts were parsed and their logic tested with PowerShell 7 on macOS, and checked against the Windows PowerShell 5.1 command set with PSScriptAnalyzer; the same server and worker were verified against the real device through Docker.

- COM/SDK behaviour when run by the `SYSTEM` account in session 0 (if it misbehaves, change the task's user to a local administrator account in Task Scheduler).
- `regsvr32` of `zkemkeeper.dll` on the server's exact OS build.
- That Task Scheduler's "stop" terminates node's child processes (the supervisor also kills strays at each start and the worker exits when its pipe closes).
- Running alongside your POS/billing software: nothing here is shared with it except the COM ProgID `zkemkeeper.ZKEM`; check no other program on the server uses that ProgID.
