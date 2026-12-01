#Requires -Version 5.1
<#
.SYNOPSIS
  Installs ZK Bridge in place and registers one Scheduled Task. Fully reversible with uninstall.ps1.
.PARAMETER SdkSource
  Folder holding the vendor SDK DLLs (zkemkeeper.dll, ZKEMCrypto.dll, ...). Defaults to the sdk/ folder inside
  the bundle. If explicitly provided, points at a custom copy (e.g. a newer SDK). Only *.dll files are copied,
  so pointing this at an eTimeTrackLite folder does NOT copy its database or executables.
.PARAMETER InstallDir
  Defaults to the folder this bundle was unzipped to. Must not contain spaces.
.PARAMETER Force
  Take over the zkemkeeper COM registration even if it already points elsewhere (the old path is saved
  to config\previous-com-registration.txt and restored by uninstall.ps1).
.PARAMETER CoreOneUrl
  Optional: URL for CoreOne push (non-interactive install). Defaults to https://api.coreone.app
.PARAMETER NodeId
  Optional: CoreOne nodeId for this bridge (non-interactive). If omitted with other params, template is generated.
.PARAMETER BridgeSecret
  Optional: Secret for CoreOne (non-interactive). If omitted, template references ${ZKB_BRIDGE_SECRET}.
.PARAMETER DeviceId
  Optional: Device ID (non-interactive). Can be numeric or string. If omitted, template is generated.
.PARAMETER DeviceHost
  Optional: Device IP address (non-interactive).
.PARAMETER DevicePort
  Optional: Device port (non-interactive). Defaults to 4370.
.PARAMETER DeviceCommKey
  Optional: Device communication key (non-interactive). Recommended to use ${ENV_VAR} reference.
.PARAMETER DeviceTag
  Optional: Human-readable device tag (non-interactive).
#>
[CmdletBinding()]
param(
    [string]$SdkSource,
    [string]$InstallDir,
    [switch]$Force,
    [string]$CoreOneUrl,
    [string]$NodeId,
    [string]$BridgeSecret,
    [string]$DeviceId,
    [string]$DeviceHost,
    [int]$DevicePort = 4370,
    [string]$DeviceCommKey,
    [string]$DeviceTag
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
              'config\zk-bridge.env.example', 'config\devices.example.yaml', 'config\zk-bridge.example.yaml', 'scripts\run.ps1', 'sdk\zkemkeeper.dll')
foreach ($rel in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $InstallDir $rel))) { Fail "Bundle is incomplete: missing $rel under $InstallDir" }
}

# Default SdkSource to the bundled sdk/ folder if not provided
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
# Our worker loads only zkemkeeper.dll; the x64 process cannot directly load x86 DLLs.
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
    # already our proxy (re-install over an installed copy): the vendor original must still be next to it
    if (-not (Test-Path -LiteralPath $realCrypto)) {
        Fail "sdk\ZKEMCrypto.dll is our proxy but sdk\ZKEMCrypto_real.dll is gone; re-unzip the bundle or pass -SdkSource <vendor DLL folder>."
    }
} else {
    Move-Item -LiteralPath $sdkCrypto -Destination $realCrypto -Force
}
Copy-Item -LiteralPath $proxySrc -Destination $sdkCrypto -Force
Copy-Item -LiteralPath (Join-Path $InstallDir 'bin\zkworker.exe') -Destination (Join-Path $sdkDir 'zkworker.exe') -Force
$h2 = (Get-FileHash -LiteralPath $sdkCrypto -Algorithm SHA256).Hash
if ($proxyHash -ne $h2) { Fail "proxy DLL was not installed correctly (hash mismatch)." }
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
        [System.IO.File]::WriteAllText($previousFile, $existing, (New-Object System.Text.UTF8Encoding($false)))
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

# Check for legacy two-file config (devices.yaml or zk-bridge.env already exist)
$oldEnvFile = Join-Path $configDir 'zk-bridge.env'
$oldDevicesFile = Join-Path $configDir 'devices.yaml'
$legacyMode = ($false)
if ((Test-Path -LiteralPath $oldEnvFile) -or (Test-Path -LiteralPath $oldDevicesFile)) {
    $legacyMode = $true
    if (Test-Path -LiteralPath $oldEnvFile) { Ok "legacy config found: $oldEnvFile (keeping)" }
    if (Test-Path -LiteralPath $oldDevicesFile) { Ok "legacy config found: $oldDevicesFile (keeping)" }
    Write-Host ""
    Write-Host "RUNNING IN LEGACY TWO-FILE MODE" -ForegroundColor Yellow
    Write-Host "The old config/zk-bridge.env and config/devices.yaml are still in use." -ForegroundColor Yellow
    Write-Host "To migrate to the single-file config/zk-bridge.yaml:" -ForegroundColor Yellow
    Write-Host "  1. Copy config/zk-bridge.example.yaml to config/zk-bridge.yaml" -ForegroundColor Yellow
    Write-Host "  2. Edit it with your devices, secrets, and CoreOne settings" -ForegroundColor Yellow
    Write-Host "  3. Run: powershell -File scripts/restart.ps1" -ForegroundColor Yellow
    Write-Host "  4. After verifying it works, delete config/zk-bridge.env and config/devices.yaml" -ForegroundColor Yellow
    Write-Host ""
}

# Only generate new YAML config if legacy files don't exist
$yamlConfigFile = Join-Path $configDir 'zk-bridge.yaml'
if (-not $legacyMode) {
    if (-not (Test-Path -LiteralPath $yamlConfigFile)) {
        # Determine if we have all parameters for a full config or should generate a template
        $hasAllParams = $CoreOneUrl -and $NodeId -and $BridgeSecret -and $DeviceId -and $DeviceHost -and $DeviceCommKey
        
        if ($hasAllParams) {
            # Generate full config from parameters
            $portValue = $DevicePort
            if ($DevicePort -le 0) { $portValue = 4370 }
            
            $tagLine = ''
            if ($DeviceTag) { $tagLine = "`n    tag: $DeviceTag" }
            
            $commKeyLine = ''
            if ($DeviceCommKey -match '^\$') {
                # It's an env var reference like ${ZKB_KEY_DEVICE}
                $commKeyLine = "`n    commKeyEnv: $($DeviceCommKey.Trim('${}'))"
            } else {
                # It's a literal key
                $commKeyLine = "`n    commKey: `"$DeviceCommKey`""
            }
            
            $yaml = @"
# zk-bridge.yaml - Single unified configuration (generated by install)
coreone:
  url: $CoreOneUrl
  nodeId: $NodeId
  secret: $BridgeSecret
  syncEvery: 60s
  fullReconcileEvery: 15m

server:
  host: 127.0.0.1
  port: 8080
  logLevel: info
  allowDestructive: false
  apiKeys:
    - { name: local, key: "$(New-ApiKey)", scopes: [read, write] }

defaults:
  port: $portValue
  timezone: Asia/Kolkata
  onConflict: coreone-wins

devices:
  - id: $DeviceId
    host: $DeviceHost
    port: $portValue$commKeyLine$tagLine
"@
            [System.IO.File]::WriteAllText($yamlConfigFile, $yaml, (New-Object System.Text.UTF8Encoding($false)))
            Ok "created $yamlConfigFile with provided parameters"
        } else {
            # Generate commented template for operator to fill in
            $template = Get-Content -LiteralPath (Join-Path $configDir 'zk-bridge.example.yaml') -Raw
            [System.IO.File]::WriteAllText($yamlConfigFile, $template, (New-Object System.Text.UTF8Encoding($false)))
            Ok "created commented template at $yamlConfigFile - EDIT BEFORE STARTING"
        }
    } else {
        Ok "$yamlConfigFile already exists (kept)"
    }
    
    # Restrict YAML file to SYSTEM and Administrators (contains secrets)
    & icacls.exe $yamlConfigFile /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "could not restrict permissions on $yamlConfigFile (icacls exit $LASTEXITCODE)" }
    Ok "config file readable by SYSTEM and Administrators only"
    
    $devices = @(Get-DeviceSummaries -YamlPath $yamlConfigFile)
    if ($devices.Count -eq 0) { Fail "no devices found in $yamlConfigFile" }
} else {
    # Legacy mode: still use devices.yaml and env file
    $devicesFile = Join-Path $configDir 'devices.yaml'
    if (-not (Test-Path -LiteralPath $devicesFile)) {
        Copy-Item -LiteralPath (Join-Path $configDir 'devices.example.yaml') -Destination $devicesFile
        Ok "created $devicesFile from the example - CHECK the device IP/timezone"
    }
    $devices = @(Get-DeviceSummaries -YamlPath $devicesFile)
    if ($devices.Count -eq 0) { Fail "no devices found in $devicesFile" }
    
    # Create env file if it doesn't exist
    if (-not (Test-Path -LiteralPath $oldEnvFile)) {
        $apiKey = New-ApiKey
        $exampleEnv = Get-Content -LiteralPath (Join-Path $configDir 'zk-bridge.env.example') -Raw
        $json = New-ApiKeysJson -Key $apiKey
        $content = [regex]::Replace($exampleEnv, '(?m)^ZKB_API_KEYS=[^\r\n]*', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) "ZKB_API_KEYS=$json" })
        if ($content -notmatch [regex]::Escape($apiKey)) { Fail "could not write the generated API key into the env file template." }
        [System.IO.File]::WriteAllText($oldEnvFile, $content, (New-Object System.Text.UTF8Encoding($false)))
        Ok "created $oldEnvFile"
    }
    & icacls.exe $oldEnvFile /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "could not restrict permissions on $oldEnvFile (icacls exit $LASTEXITCODE)" }
}

# Test device reachability (use whichever config is active)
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

Step "Starting"
Start-ScheduledTask -TaskName $taskName
$port = 8080
# Try to read port from YAML or env file
if (-not $legacyMode) {
    # For YAML, we'd need a parser; for now, extract via regex
    if (Test-Path -LiteralPath $yamlConfigFile) {
        foreach ($line in (Get-Content -LiteralPath $yamlConfigFile)) {
            if ($line -match '^\s*port:\s*(\d+)') { $port = [int]$Matches[1]; break }
        }
    }
} else {
    $envMap = Read-EnvFile -Path $oldEnvFile
    if ($envMap.Contains('ZKB_PORT') -and $envMap['ZKB_PORT'] -match '^\d+$') { $port = [int]$envMap['ZKB_PORT'] }
}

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

# end-to-end: ask the bridge for the first device's status (needs the device to answer)
$apiKeys = $null
if (-not $legacyMode) {
    # For single-file YAML, extract apiKeys via regex
    foreach ($line in (Get-Content -LiteralPath $yamlConfigFile)) {
        if ($line -match 'key:\s*"([^"]+)"') {
            $apiKeys = @($Matches[1])
            break
        }
    }
} else {
    $envMap = Read-EnvFile -Path $oldEnvFile
    if ($envMap.Contains('ZKB_API_KEYS')) {
        $apiKeys = $envMap['ZKB_API_KEYS'] | ConvertFrom-Json | ForEach-Object { $_.key }
    }
}

if ($apiKeys -and $devices.Count -gt 0) {
    try {
        $first = $devices[0].Id
        $st = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/devices/$first/status" -Headers @{ Authorization = "Bearer $($apiKeys[0])" } -TimeoutSec 60
        Ok ("device '{0}': {1} users, {2} attendance records" -f $first, $st.usersCount, $st.attendanceCount)
    } catch {
        Write-Host "   WARNING: the service is up but the device check failed: $($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host "   (a wrong comm key shows up here; see docs/WINDOWS.md > Troubleshooting)" -ForegroundColor Yellow
    }
}

# --- report ------------------------------------------------------------------------------------
Write-Host ""
Write-Host "=== INSTALLED. CHANGES MADE TO THIS MACHINE ===" -ForegroundColor Green
Write-Host "FILES     everything is under $InstallDir (app, runtime, bin, sdk, config, data, logs, scripts)"
Write-Host "REGISTRY  COM class for ProgID zkemkeeper.ZKEM (HKLM\SOFTWARE\Classes) -> $ourDll"
Write-Host "TASK      one Scheduled Task '$taskName' (SYSTEM, at startup, restarts on failure)"
Write-Host "NOT TOUCHED  firewall rules, network adapters/DNS/hosts, PATH, Windows services, port forwarding, other software"
Write-Host "LISTENS   127.0.0.1:$port only (no inbound exposure). Outbound only: the device (TCP 4370) and your push URL (HTTPS)."

if ($legacyMode) {
    Write-Host ""
    Write-Host "CONFIGURATION MODE: Legacy two-file (zk-bridge.env + devices.yaml)" -ForegroundColor Yellow
} else {
    if ($hasAllParams) {
        Write-Host ""
        Write-Host "CONFIGURATION MODE: Single-file (config/zk-bridge.yaml - generated from parameters)" -ForegroundColor Green
    } else {
        Write-Host ""
        Write-Host "CONFIGURATION MODE: Single-file (config/zk-bridge.yaml - commented template)" -ForegroundColor Yellow
        Write-Host "  BEFORE STARTING: Edit $yamlConfigFile with your CoreOne URL, nodeId, devices, etc." -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "Check any time:  powershell -File `"$InstallDir\scripts\status.ps1`""
Write-Host "Undo everything: powershell -File `"$InstallDir\scripts\uninstall.ps1`""
