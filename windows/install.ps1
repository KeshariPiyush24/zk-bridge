#Requires -Version 5.1
<#
.SYNOPSIS
  Installs ZK Bridge in place and registers one Scheduled Task. Fully reversible with uninstall.ps1.
.PARAMETER SdkSource
  Folder holding the vendor SDK DLLs (zkemkeeper.dll, ZKEMCrypto.dll, ...). Only *.dll files are copied,
  so pointing this at an eTimeTrackLite folder does NOT copy its database or executables.
.PARAMETER InstallDir
  Defaults to the folder this bundle was unzipped to. Must not contain spaces.
.PARAMETER Force
  Take over the zkemkeeper COM registration even if it already points elsewhere (the old path is saved
  to config\previous-com-registration.txt and restored by uninstall.ps1).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SdkSource,
    [string]$InstallDir,
    [switch]$Force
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
              'config\zk-bridge.env.example', 'config\devices.example.yaml', 'scripts\run.ps1')
foreach ($rel in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $InstallDir $rel))) { Fail "Bundle is incomplete: missing $rel under $InstallDir" }
}

if (-not (Test-Path -LiteralPath $SdkSource -PathType Container)) { Fail "SdkSource '$SdkSource' is not a folder." }
$SdkSource = [System.IO.Path]::GetFullPath($SdkSource).TrimEnd('\')
$sdkDir = Join-Path $InstallDir 'sdk'
$reuseInstalledSdk = ($SdkSource -ieq $sdkDir)
foreach ($f in @('zkemkeeper.dll', 'ZKEMCrypto.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $SdkSource $f))) { Fail "SdkSource has no $f" }
}
if ($reuseInstalledSdk -and -not (Test-Path -LiteralPath (Join-Path $sdkDir 'ZKEMCrypto_real.dll'))) {
    Fail "sdk\ZKEMCrypto_real.dll is missing; point -SdkSource at the original vendor DLL folder."
}
if (-not (Test-Pe64 (Join-Path $SdkSource 'zkemkeeper.dll'))) {
    Fail "zkemkeeper.dll in '$SdkSource' is not 64-bit. ZK Bridge's worker is x64; use the 64-bit SDK files."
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
if (-not $reuseInstalledSdk) {
    Get-ChildItem -LiteralPath $SdkSource -Filter '*.dll' -File | Copy-Item -Destination $sdkDir -Force
    # the vendor ZKEMCrypto.dll is kept as ZKEMCrypto_real.dll; our proxy takes its place (it applies the string comm key)
    Move-Item -LiteralPath (Join-Path $sdkDir 'ZKEMCrypto.dll') -Destination (Join-Path $sdkDir 'ZKEMCrypto_real.dll') -Force
}
Copy-Item -LiteralPath (Join-Path $InstallDir 'bin\ZKEMCrypto.proxy.dll') -Destination (Join-Path $sdkDir 'ZKEMCrypto.dll') -Force
Copy-Item -LiteralPath (Join-Path $InstallDir 'bin\zkworker.exe') -Destination (Join-Path $sdkDir 'zkworker.exe') -Force
$h1 = (Get-FileHash -LiteralPath (Join-Path $InstallDir 'bin\ZKEMCrypto.proxy.dll') -Algorithm SHA256).Hash
$h2 = (Get-FileHash -LiteralPath (Join-Path $sdkDir 'ZKEMCrypto.dll') -Algorithm SHA256).Hash
if ($h1 -ne $h2) { Fail "proxy DLL was not installed correctly (hash mismatch)." }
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
$envFile = Join-Path $configDir 'zk-bridge.env'
$apiKey = $null
if (-not (Test-Path -LiteralPath $envFile)) {
    $apiKey = New-ApiKey
    $template = Get-Content -LiteralPath (Join-Path $configDir 'zk-bridge.env.example') -Raw
    $json = New-ApiKeysJson -Key $apiKey
    $content = [regex]::Replace($template, '(?m)^ZKB_API_KEYS=[^\r\n]*', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) "ZKB_API_KEYS=$json" })
    if ($content -notmatch [regex]::Escape($apiKey)) { Fail "could not write the generated API key into the env file template." }
    [System.IO.File]::WriteAllText($envFile, $content, (New-Object System.Text.UTF8Encoding($false)))
    Ok "created $envFile"
} else {
    Ok "$envFile already exists (kept)"
}
# the env file holds the API key and device comm keys: SYSTEM + Administrators only
& icacls.exe $envFile /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "could not restrict permissions on $envFile (icacls exit $LASTEXITCODE)" }
Ok "env file readable by SYSTEM and Administrators only"

$devicesFile = Join-Path $configDir 'devices.yaml'
if (-not (Test-Path -LiteralPath $devicesFile)) {
    Copy-Item -LiteralPath (Join-Path $configDir 'devices.example.yaml') -Destination $devicesFile
    Ok "created $devicesFile from the example - CHECK the device IP/timezone"
}
$devices = @(Get-DeviceSummaries -YamlPath $devicesFile)
if ($devices.Count -eq 0) { Fail "no devices found in $devicesFile" }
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
$envMap = Read-EnvFile -Path $envFile
$port = 8080
if ($envMap.Contains('ZKB_PORT') -and $envMap['ZKB_PORT'] -match '^\d+$') { $port = [int]$envMap['ZKB_PORT'] }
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
try {
    $keys = $envMap['ZKB_API_KEYS'] | ConvertFrom-Json
    $first = $devices[0].Id
    $st = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/devices/$first/status" -Headers @{ Authorization = "Bearer $($keys[0].key)" } -TimeoutSec 60
    Ok ("device '{0}': {1} users, {2} attendance records" -f $first, $st.usersCount, $st.attendanceCount)
} catch {
    Write-Host "   WARNING: the service is up but the device check failed: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "   (a wrong comm key shows up here; see docs/WINDOWS.md > Troubleshooting)" -ForegroundColor Yellow
}

# --- report ------------------------------------------------------------------------------------
Write-Host ""
Write-Host "=== INSTALLED. CHANGES MADE TO THIS MACHINE ===" -ForegroundColor Green
Write-Host "FILES     everything is under $InstallDir (app, runtime, bin, sdk, config, data, logs, scripts)"
Write-Host "REGISTRY  COM class for ProgID zkemkeeper.ZKEM (HKLM\SOFTWARE\Classes) -> $ourDll"
Write-Host "TASK      one Scheduled Task '$taskName' (SYSTEM, at startup, restarts on failure)"
Write-Host "NOT TOUCHED  firewall rules, network adapters/DNS/hosts, PATH, Windows services, port forwarding, other software"
Write-Host "LISTENS   127.0.0.1:$port only (no inbound exposure). Outbound only: the device (TCP 4370) and your push URL (HTTPS)."
if ($apiKey) {
    Write-Host ""
    Write-Host "LOCAL API KEY (shown once; also stored in $envFile):" -ForegroundColor Yellow
    Write-Host "  $apiKey" -ForegroundColor Yellow
}
Write-Host ""
Write-Host "Check any time:  powershell -File `"$InstallDir\scripts\status.ps1`""
Write-Host "Undo everything: powershell -File `"$InstallDir\scripts\uninstall.ps1`""
