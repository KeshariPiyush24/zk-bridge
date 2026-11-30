ZK Bridge for Windows
=====================

Full guide: WINDOWS.md (in this folder).  Push settings: PUSH.md.

1. Unzip so this folder is C:\zk-bridge  (the path must not contain spaces).
2. Copy the vendor SDK DLLs (the 64-bit zkemkeeper.dll set) to any folder, e.g. C:\zk-sdk.
   Only *.dll files are used; nothing else is copied.
3. Open PowerShell AS ADMINISTRATOR:

     cd C:\zk-bridge\scripts
     powershell -ExecutionPolicy Bypass -File .\install.ps1 -SdkSource C:\zk-sdk

4. Edit C:\zk-bridge\config\devices.yaml (device IP, timezone) and
   C:\zk-bridge\config\zk-bridge.env (comm key, push URL + secret), then:

     powershell -ExecutionPolicy Bypass -File .\restart.ps1

5. Check:      powershell -ExecutionPolicy Bypass -File .\status.ps1
   Undo all:   powershell -ExecutionPolicy Bypass -File .\uninstall.ps1

What it changes on the server: files under C:\zk-bridge, one COM registration
(zkemkeeper.ZKEM), one Scheduled Task "ZK Bridge". Nothing else: no firewall, network,
PATH, services or other software. It listens on 127.0.0.1 only.
