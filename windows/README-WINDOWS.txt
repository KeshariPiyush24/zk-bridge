ZK Bridge for Windows
=====================

REST control plane for eSSL/ZKTeco devices. Runs natively on Windows (vendor COM SDK, no Docker,
no Wine). Full guide: WINDOWS.md. Every config option: config\bridge.example.yaml.

QUICK START
===========

1. Unzip so this folder is C:\zk-bridge  (the path must not contain spaces).

2. The vendor SDK DLLs are BUNDLED (sdk\ folder). No external setup needed.

3. Open PowerShell AS ADMINISTRATOR:

     cd C:\zk-bridge\scripts
     powershell -ExecutionPolicy Bypass -File .\install.ps1 `
       -DeviceId 1 -DeviceHost 192.168.1.46 -DeviceCommKey 000000

   The installer writes config\bridge.yaml (generating a random API key), stages the SDK,
   registers the COM server, registers one Scheduled Task, starts it, and reports the device status.

4. Check health:  powershell -ExecutionPolicy Bypass -File .\status.ps1
   Undo all:      powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData

5. To reach this bridge from CoreOne (Railway, a VPS, anywhere), create a Cloudflare Tunnel and add
   -TunnelToken <token> to the install command above. It installs cloudflared as an auto-start service.
   See WINDOWS.md > "Connecting CoreOne to this bridge".


WHAT IT IS AND IS NOT
=====================

The bridge is a control plane: read device status/info/time, add or update users, enable/disable.
It does NOT carry attendance. CoreOne reads punches from ePushServer's database, not from here.

The bridge listens on 127.0.0.1 only. Nothing on the LAN or the internet can reach it directly;
that is why a tunnel (cloudflared) is needed to let CoreOne call it.


FILES AND PERMISSIONS
=====================

What it installs:
  - everything under C:\zk-bridge (app, runtime, bin, sdk, config, data, logs, scripts)
  - one COM registration: zkemkeeper.ZKEM (HKLM\SOFTWARE\Classes) -> sdk\zkemkeeper.dll
  - one Scheduled Task: "ZK Bridge" (runs as SYSTEM, starts at boot, auto-restarts on crash)

What it listens on:
  - 127.0.0.1:8080 (loopback only, no inbound exposure)

What it doesn't touch:
  - firewall rules
  - network adapters, DNS, hosts file
  - PATH environment variable
  - Windows services
  - port forwarding
  - other software

Permissions:
  - config\bridge.yaml: readable by SYSTEM and Administrators only (it holds the API key)

OPTIONAL SECRETS FILE
=====================

config\zk-bridge.env (KEY=VALUE per line) is loaded into the process environment if present.
Use it when you would rather not put a device comm key in bridge.yaml:

  config\zk-bridge.env:   ZKB_KEY_FRONT_DOOR=000000
  config\bridge.yaml:     commKeyEnv: "ZKB_KEY_FRONT_DOOR"


TROUBLESHOOTING
===============

Check status:
  powershell -ExecutionPolicy Bypass -File .\status.ps1

View recent logs:
  - Supervisor log: logs\supervisor.log (startup and restart events)
  - Bridge log:     logs\zk-bridge.log (node.js output and errors)

Common issues:
  - Device NOT reachable: check device IP, VLAN, firewall, device power
  - Device status FAILED with a comm-key error: fix commKey in config\bridge.yaml
  - Service won't start: check logs\supervisor.log
  - COM registration fails: run as admin; ensure zkemkeeper.dll is 64-bit
  - CoreOne cannot reach it: cloudflared is not running, or the tunnel route is wrong

For more help: WINDOWS.md in this folder.
