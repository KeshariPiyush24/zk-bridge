ZK Bridge for Windows
=====================

Full guide: WINDOWS.md (in this folder).  Push settings: PUSH.md.

QUICK START (Single-File Config Mode)
=====================================

1. Unzip so this folder is C:\zk-bridge  (the path must not contain spaces).

2. The vendor SDK DLLs are BUNDLED (sdk/ folder included). No external setup needed.
   - If you need a newer SDK or want to use a custom one, unzip it to e.g. C:\zk-sdk.

3. Open PowerShell AS ADMINISTRATOR:

     cd C:\zk-bridge\scripts
     powershell -ExecutionPolicy Bypass -File .\install.ps1

   For custom SDK:
     powershell -ExecutionPolicy Bypass -File .\install.ps1 -SdkSource C:\zk-sdk

4. The installer will create config\zk-bridge.yaml (a template comment file on fresh install).
   Edit it with:
   - CoreOne API URL and nodeId
   - Your devices (IP, comm keys, timezone)
   - Any per-device overrides

   Then run:
     powershell -ExecutionPolicy Bypass -File .\restart.ps1

5. Check health:  powershell -ExecutionPolicy Bypass -File .\status.ps1
   Undo all:      powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData


LEGACY MODE (Two-File Config)
=============================

If you have an existing install with:
  - config\zk-bridge.env  (secrets and API keys)
  - config\devices.yaml   (device list)

The installer will KEEP those files and run in legacy mode. No migration is automatic.

To migrate to single-file mode when ready:
  1. Copy config\zk-bridge.example.yaml to config\zk-bridge.yaml
  2. Edit it to match your devices and settings from the .env and devices.yaml files
  3. Run: powershell -ExecutionPolicy Bypass -File .\restart.ps1
  4. Verify with: powershell -ExecutionPolicy Bypass -File .\status.ps1
  5. After confirming it works, delete config\zk-bridge.env and config\devices.yaml


OPTIONAL PARAMETERS (Non-Interactive Install)
==============================================

For automated/scripted installs, provide:

  -CoreOneUrl     URL for CoreOne API (default: https://api.coreone.app)
  -NodeId         Bridge node ID in CoreOne (e.g., "shop-12-bridge")
  -BridgeSecret   Bridge secret for CoreOne (use ${ZKB_BRIDGE_SECRET} for env var reference)
  -DeviceId       Device ID (e.g., "1" or "front-door")
  -DeviceHost     Device IP address (e.g., "192.168.1.51")
  -DevicePort     Device port (optional, default 4370)
  -DeviceCommKey  Device comm key (e.g., "000000" or ${ZKB_KEY_DEVICE} for env var)
  -DeviceTag      Human label (optional, e.g., "front-door")

Example:
  powershell -ExecutionPolicy Bypass -File .\install.ps1 `
    -CoreOneUrl https://api.coreone.app `
    -NodeId shop-12-bridge `
    -BridgeSecret 'my-bridge-secret' `
    -DeviceId 1 `
    -DeviceHost 192.168.1.51 `
    -DeviceCommKey '000000' `
    -DeviceTag front-door

If parameters are missing, a commented template is generated instead (operator must edit before restart).


FILES AND PERMISSIONS
=====================

What it installs:
  - everything under C:\zk-bridge (app, runtime, bin, sdk, config, data, logs)
  - one COM registration: zkemkeeper.ZKEM (HKLM\SOFTWARE\Classes) -> <sdkDir>\zkemkeeper.dll
  - one Scheduled Task: "ZK Bridge" (runs as SYSTEM, starts at boot, auto-restarts on crash)

What it listens on:
  - 127.0.0.1:8080 (loopback only, no inbound internet exposure)

What it doesn't touch:
  - firewall rules
  - network adapters, DNS, hosts file
  - PATH environment variable
  - Windows services
  - port forwarding
  - other software

Permissions:
  - config\zk-bridge.yaml: readable by SYSTEM and Administrators only (contains secrets)
  - Scheduled Task: runs as SYSTEM (required for COM access and admin-level device communication)


TROUBLESHOOTING
===============

Check status:
  powershell -ExecutionPolicy Bypass -File .\status.ps1

View recent logs:
  - Supervisor log: logs\supervisor.log (shows startup and restart events)
  - Bridge log:     logs\zk-bridge.log (node.js output and errors)

Common issues:
  - Device NOT reachable: Check device IP, VLAN, firewall, device power
  - Comm key mismatch: Device status shows "wrong comm key"; verify config\zk-bridge.yaml
  - Service won't start: Check logs\supervisor.log for errors; device TCP reachability
  - COM registration fails: Ensure running as admin; check if zkemkeeper.dll is 64-bit

For more help: See WINDOWS.md in this folder.
