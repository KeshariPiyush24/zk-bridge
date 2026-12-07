#Requires -Version 5.1
<#
.SYNOPSIS
  Installs ZK Bridge in place and registers one Scheduled Task. Fully reversible with uninstall.ps1.
.DESCRIPTION
  Writes a single config file (config\bridge.yaml). The bridge serves REST only; it does not push
  attendance anywhere (CoreOne reads punches from ePushServer). Pass -TunnelToken to also install
  cloudflared as an auto-start Windows service so CoreOne (Railway, a VPS, anywhere) can reach this bridge.
.PARAMETER SdkSource
  Folder holding the vendor SDK DLLs (zkemkeeper.dll, ZKEMCrypto.dll, ...). Defaults to the sdk/ folder
  inside the bundle. Only *.dll files are copied.
.PARAMETER InstallDir
  Defaults to the folder this bundle was unzipped to. Must not contain spaces.
.PARAMETER Force
  Take over the zkemkeeper COM registration even if it already points elsewhere (the old path is saved
  to config\previous-com-registration.txt and restored by uninstall.ps1).
.PARAMETER Port
  Bridge listen port (loopback only). Defaults to 8080.
.PARAMETER DeviceId
  Device label used in API paths, url-safe (e.g. "1" or "front-door").
.PARAMETER DeviceHost
  Device IP address on the LAN.
.PARAMETER DevicePort
  Device TCP port. Defaults to 4370.
.PARAMETER DeviceCommKey
  Device communication key (a string, e.g. "000000"). Pass ${NAME} to reference an env var instead,
  read from the optional secrets file config\zk-bridge.env.
.PARAMETER DeviceTag
  Human-readable label.
.PARAMETER DeviceTimezone
  IANA timezone for device wall-clock conversion. Defaults to Asia/Kolkata.
.PARAMETER AllowDestructive
  Leave destructive routes (factory reset, firmware, wipe attendance, delete user) enabled.
  Off by default.
.PARAMETER TunnelToken
  Cloudflare Tunnel token (Zero Trust > Networks > Tunnels > your tunnel > the eyJ... string). Installs
  cloudflared if missing, registers it as an auto-start service and checks it is running. The public
  hostname -> http://127.0.0.1:<Port> route is set in the Cloudflare dashboard, not here. Skipped if a
  cloudflared service already exists (to change the token run: cloudflared service uninstall).
#>
[CmdletBinding()]
param(
    [string]$SdkSource,
    [string]$InstallDir,
    [switch]$Force,
    [int]$Port = 8080,
    [string]$DeviceId,
    [string]$DeviceHost,
    [int]$DevicePort = 4370,
    [string]$DeviceCommKey,
    [string]$DeviceTag,
    [string]$DeviceTimezone = 'Asia/Kolkata',
    [switch]$AllowDestructive,
    [string]$TunnelToken
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

function Fail([string]$Message) { Write-Host "ERROR: $Message" -ForegroundColor Red; exit 1 }
function Step([string]$Message) { Write-Host "-> $Message" -ForegroundColor Cyan }
function Ok([string]$Message) { Write-Host "   $Message" -ForegroundColor Green }

Write-Host "ZK Bridge installer" -ForegroundColor Cyan

# --- preconditions -----------------------------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Fail "Run this from an elevated PowerShell (Run as administrator)."
}
if (-not [Environment]::Is64BitProcess) { Fail "Run the 64-bit PowerShell (not the x86 one); regsvr32 must be the 64-bit one." }

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($InstallDir -match '\s') { Fail "Install dir '$InstallDir' contains a space. Move the folder to e.g. C:\zk-bridge." }

$required = @('app\dist\index.js', 'runtime\node.exe', 'bin\zkworker.exe', 'bin\ZKEMCrypto.proxy.dll',
              'config\bridge.example.yaml', 'scripts\run.ps1', 'sdk\zkemkeeper.dll')
foreach ($rel in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $InstallDir $rel))) { Fail "Bundle is incomplete: missing $rel under $InstallDir" }
}

if (-not $DeviceId -or -not $DeviceHost -or -not $DeviceCommKey) {
    Fail "Give the device: -DeviceId <label> -DeviceHost <ip> -DeviceCommKey <key> (e.g. -DeviceId 1 -DeviceHost 192.168.1.46 -DeviceCommKey 000000). You can edit config\bridge.yaml later."
}

if (-not $SdkSource) {
    $SdkSource = Join-Path $InstallDir 'sdk'
    Write-Host "   SdkSource defaulting to bundled: $SdkSource" -ForegroundColor Gray
}
if (-not (Test-Path -LiteralPath $SdkSource -PathType Container)) { Fail "SdkSource '$SdkSource' is not a folder." }
$SdkSource = [System.IO.Path]::GetFullPath($SdkSource).TrimEnd('\')
$sdkDir = Join-Path $InstallDir 'sdk'
$reuseInstalledSdk = ($SdkSource -ieq $sdkDir)
foreach ($f in @('zkemkeeper.dll', 'ZKEMCrypto.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $SdkSource $f))) { Fail "SdkSource has no $f" }
}
# Only zkemkeeper.dll MUST be 64-bit; the bundle has mixed-arch DLLs (some are 32-bit helpers).
if (-not (Test-Pe64 (Join-Path $SdkSource 'zkemkeeper.dll'))) {
    Fail "zkemkeeper.dll in '$SdkSource' is not 64-bit. ZK Bridge's worker is x64; it cannot load 32-bit DLLs."
}
Ok "bundle and SDK look right ($InstallDir)"

$configDir = Join-Path $InstallDir 'config'
$dataDir = Join-Path $InstallDir 'data'
$logsDir = Join-Path $InstallDir 'logs'
foreach ($d in @($sdkDir, $configDir, $dataDir, $logsDir)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

# --- stop a running copy first (files are locked while it runs) --------------------------------
$taskName = 'ZK Bridge'
Step "Stopping any running ZK Bridge"
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue }
foreach ($p in (Get-BridgeProcesses -InstallDir $InstallDir)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2

# --- stage the SDK -----------------------------------------------------------------------------
Step "Staging SDK into $sdkDir"
$proxySrc = Join-Path $InstallDir 'bin\ZKEMCrypto.proxy.dll'
$sdkCrypto = Join-Path $sdkDir 'ZKEMCrypto.dll'
$realCrypto = Join-Path $sdkDir 'ZKEMCrypto_real.dll'
if (-not $reuseInstalledSdk) {
    Get-ChildItem -LiteralPath $SdkSource -Filter '*.dll' -File | Copy-Item -Destination $sdkDir -Force
}
$proxyHash = (Get-FileHash -LiteralPath $proxySrc -Algorithm SHA256).Hash
# the vendor ZKEMCrypto.dll is kept as ZKEMCrypto_real.dll; our proxy takes its place (it applies the string comm key)
if ((Get-FileHash -LiteralPath $sdkCrypto -Algorithm SHA256).Hash -eq $proxyHash) {
    if (-not (Test-Path -LiteralPath $realCrypto)) {
        Fail "sdk\ZKEMCrypto.dll is our proxy but sdk\ZKEMCrypto_real.dll is gone; re-unzip the bundle or pass -SdkSource <vendor DLL folder>."
    }
} else {
    Move-Item -LiteralPath $sdkCrypto -Destination $realCrypto -Force
}
Copy-Item -LiteralPath $proxySrc -Destination $sdkCrypto -Force
Copy-Item -LiteralPath (Join-Path $InstallDir 'bin\zkworker.exe') -Destination (Join-Path $sdkDir 'zkworker.exe') -Force
if ($proxyHash -ne (Get-FileHash -LiteralPath $sdkCrypto -Algorithm SHA256).Hash) { Fail "proxy DLL was not installed correctly (hash mismatch)." }
Ok "proxy installed as ZKEMCrypto.dll (vendor original kept as ZKEMCrypto_real.dll)"

# --- COM registration --------------------------------------------------------------------------
Step "Registering the zkemkeeper COM server"
$ourDll = Join-Path $sdkDir 'zkemkeeper.dll'
$existing = Get-ZkComServerPath
$previousFile = Join-Path $configDir 'previous-com-registration.txt'
if ($existing -and ($existing -ine $ourDll)) {
    if (-not $Force) {
        Fail ("zkemkeeper.ZKEM is already registered to '$existing' (another program uses it). " +
              "Re-run with -Force to take it over; uninstall.ps1 will restore it.")
    }
    if (-not (Test-Path -LiteralPath $previousFile)) {
        Write-Utf8NoBom -Path $previousFile -Content $existing
        Ok "saved previous registration ($existing) to $previousFile"
    }
}
$regsvr = Join-Path $env:WINDIR 'System32\regsvr32.exe'
$proc = Start-Process -FilePath $regsvr -ArgumentList @('/s', $ourDll) -Wait -PassThru -WindowStyle Hidden
if ($proc.ExitCode -ne 0) { Fail "regsvr32 failed with exit code $($proc.ExitCode) for $ourDll" }
$now = Get-ZkComServerPath
if ($now -ine $ourDll) { Fail "COM registration verification failed: expected '$ourDll', registry says '$now'." }
Ok "zkemkeeper.ZKEM -> $ourDll"

# --- configuration (never overwrites) ----------------------------------------------------------
Step "Configuration"
$yamlConfigFile = Join-Path $configDir 'bridge.yaml'
if (Test-Path -LiteralPath $yamlConfigFile) {
    Ok "$yamlConfigFile already exists (kept)"
} else {
    $apiKey = New-ApiKey
    $commKeyLine = "    commKey: `"$DeviceCommKey`""
    if ($DeviceCommKey -match '^\$\{(.+)\}$') { $commKeyLine = "    commKeyEnv: `"$($Matches[1])`"" }
    $tagLine = ''
    if ($DeviceTag) { $tagLine = "`n    tag: `"$DeviceTag`"" }
    $destructive = 'false'
    if ($AllowDestructive) { $destructive = 'true' }
    $yaml = @"
# ZK Bridge configuration - generated by install.ps1 on $(Get-Date -Format 'yyyy-MM-dd HH:mm').
# Every option is documented in config\bridge.example.yaml.
#
# This file holds a secret (the API key) and is readable by SYSTEM and Administrators only.
# The bridge serves REST only. CoreOne reads punches from ePushServer, not from here.

server:
  host: "127.0.0.1"
  port: $Port
  logLevel: "info"
  allowDestructive: $destructive
  apiKeys:
    - name: "coreone"
      key: "$apiKey"
      scopes: [read, write, admin]

defaults:
  port: 4370
  timezone: "$DeviceTimezone"

devices:
  - id: "$DeviceId"
    host: "$DeviceHost"
    port: $DevicePort
$commKeyLine$tagLine
"@
    Write-Utf8NoBom -Path $yamlConfigFile -Content $yaml
    Ok "created $yamlConfigFile (API key generated, shown by status.ps1)"
}
# Restrict to SYSTEM and Administrators (contains secrets)
& icacls.exe $yamlConfigFile /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "could not restrict permissions on $yamlConfigFile (icacls exit $LASTEXITCODE)" }
Ok "config file readable by SYSTEM and Administrators only"

$devices = @(Get-YamlDevices -YamlPath $yamlConfigFile -DefaultPort 4370)
if ($devices.Count -eq 0) { Fail "no devices found in $yamlConfigFile" }
foreach ($d in $devices) {
    if (Test-TcpReachable -HostName $d.Host -Port $d.Port) { Ok ("device '{0}' reachable at {1}:{2}" -f $d.Id, $d.Host, $d.Port) }
    else { Write-Host ("   WARNING: device '{0}' NOT reachable at {1}:{2} from this machine (wrong IP? different VLAN? device off?)" -f $d.Id, $d.Host, $d.Port) -ForegroundColor Yellow }
}

# --- scheduled task ----------------------------------------------------------------------------
Step "Registering the Scheduled Task '$taskName'"
$psExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$runScript = Join-Path $InstallDir 'scripts\run.ps1'
$action = New-ScheduledTaskAction -Execute $psExe -Argument ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $runScript) -WorkingDirectory $InstallDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval ([TimeSpan]::FromMinutes(1)) -StartWhenAvailable
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $taskPrincipal -Force | Out-Null
Ok "task registered (starts at boot, restarts on failure)"

# --- start and verify --------------------------------------------------------------------------
Step "Starting"
Start-ScheduledTask -TaskName $taskName
$port = [int](Get-YamlSectionScalar -Path $yamlConfigFile -Section 'server' -Key 'port')
if ($port -le 0) { $port = 8080 }

$healthy = $false
for ($i = 0; $i -lt 60 -and -not $healthy; $i++) {
    try { $healthy = ((Invoke-WebRequest -Uri "http://127.0.0.1:$port/healthz" -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200) }
    catch { Start-Sleep -Seconds 1 }
}
if (-not $healthy) {
    Write-Host "ERROR: the service did not answer on 127.0.0.1:$port within 60 s. Last log lines:" -ForegroundColor Red
    foreach ($f in @('supervisor.log', 'zk-bridge.log')) {
        $lp = Join-Path $logsDir $f
        if (Test-Path -LiteralPath $lp) { Write-Host "--- $f"; Get-Content -LiteralPath $lp -Tail 15 }
    }
    exit 1
}
Ok "service healthy on 127.0.0.1:$port (loopback only)"

$apiKey = Get-YamlFirstApiKey -Path $yamlConfigFile
if ($apiKey -and $devices.Count -gt 0) {
    try {
        $first = $devices[0].Id
        $st = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/devices/$first/status" -Headers @{ Authorization = "Bearer $apiKey" } -TimeoutSec 60
        Ok ("device '{0}': {1} users, {2} attendance records, serial check via /info" -f $first, $st.usersCount, $st.attendanceCount)
    } catch {
        Write-Host "   WARNING: the service is up but the device check failed: $($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host "   (a wrong comm key shows up here; see WINDOWS.md > Troubleshooting)" -ForegroundColor Yellow
    }
}

# --- cloudflared tunnel (optional) -------------------------------------------------------------
if ($TunnelToken) {
    Step "Cloudflare Tunnel"
    $cfExe = Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'
    if (-not (Test-Path -LiteralPath $cfExe)) {
        $msi = Join-Path $env:TEMP 'cloudflared-windows-amd64.msi'
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.msi' -OutFile $msi -UseBasicParsing
        $sig = Get-AuthenticodeSignature -LiteralPath $msi
        if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Cloudflare') {
            Remove-Item -LiteralPath $msi -Force
            Fail "cloudflared installer signature is not a valid Cloudflare signature ($($sig.Status)); not installing."
        }
        $msiProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$msi`"", '/qn') -Wait -PassThru
        Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
        if ($msiProc.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $cfExe)) { Fail "cloudflared MSI install failed (exit $($msiProc.ExitCode))." }
        Ok "cloudflared installed ($cfExe)"
    }
    if (Get-Service -Name 'cloudflared' -ErrorAction SilentlyContinue) {
        Ok "cloudflared service already exists (kept; token not changed)"
    } else {
        & $cfExe service install $TunnelToken
        if ($LASTEXITCODE -ne 0) { Fail "cloudflared service install failed (exit $LASTEXITCODE). Check the token." }
    }
    Set-Service -Name 'cloudflared' -StartupType Automatic
    Start-Service -Name 'cloudflared' -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
    if ((Get-Service -Name 'cloudflared').Status -ne 'Running') { Fail "cloudflared service is not running. See Get-WinEvent -LogName Application -ProviderName cloudflared." }
    Ok "cloudflared service running, starts at boot"
}

# --- report ------------------------------------------------------------------------------------
Write-Host ""
Write-Host "=== INSTALLED. CHANGES MADE TO THIS MACHINE ===" -ForegroundColor Green
Write-Host "FILES     everything is under $InstallDir (app, runtime, bin, sdk, config, data, logs, scripts)"
Write-Host "REGISTRY  COM class for ProgID zkemkeeper.ZKEM (HKLM\SOFTWARE\Classes) -> $ourDll"
Write-Host "TASK      one Scheduled Task '$taskName' (SYSTEM, at startup, restarts on failure)"
if ($TunnelToken) { Write-Host "SERVICE   cloudflared (Cloudflare Tunnel, automatic start). Remove: cloudflared service uninstall" }
Write-Host "NOT TOUCHED  firewall rules, network adapters/DNS/hosts, PATH, port forwarding, other software$(if (-not $TunnelToken) { ', Windows services' })"
Write-Host "LISTENS   127.0.0.1:$port only (no inbound exposure). Outbound: the device (TCP 4370)."
Write-Host ""
if (-not $TunnelToken) { Write-Host "NEXT: to reach this bridge from CoreOne, re-run with -TunnelToken <token> (WINDOWS.md > Connecting CoreOne)." }
Write-Host "Check any time:  powershell -File `"$InstallDir\scripts\status.ps1`""
Write-Host "Undo everything: powershell -File `"$InstallDir\scripts\uninstall.ps1`""
