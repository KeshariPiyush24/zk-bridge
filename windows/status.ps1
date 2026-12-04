#Requires -Version 5.1
# Read-only health report for ZK Bridge. Changes nothing.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'lib.ps1')

$InstallDir = Split-Path -Parent $PSScriptRoot
$configDir = Join-PathParts $InstallDir @('config')
$yamlConfigFile = Join-PathParts $configDir @('bridge.yaml')
$envFile = Join-PathParts $configDir @('zk-bridge.env')

Write-Host "== Configuration"
if (Test-Path -LiteralPath $yamlConfigFile) {
    Write-Host "   file: $yamlConfigFile"
} else {
    Write-Host "   $yamlConfigFile MISSING - run install.ps1" -ForegroundColor Red
}
if (Test-Path -LiteralPath $envFile) { Write-Host "   secrets: $envFile (loaded by run.ps1)" }

$port = [int](Get-YamlSectionScalar -Path $yamlConfigFile -Section 'server' -Key 'port')
if ($port -le 0) { $port = 8080 }
$base = "http://127.0.0.1:$port"

Write-Host ""
Write-Host "== Scheduled task"
$task = Get-ScheduledTask -TaskName 'ZK Bridge' -ErrorAction SilentlyContinue
if ($task) {
    $info = Get-ScheduledTaskInfo -TaskName 'ZK Bridge'
    Write-Host ("   state: {0}   last run: {1}   last result: {2}" -f $task.State, $info.LastRunTime, $info.LastTaskResult)
} else { Write-Host "   NOT INSTALLED" -ForegroundColor Yellow }

Write-Host ""
Write-Host "== Processes (this install only)"
$procs = @(Get-BridgeProcesses -InstallDir $InstallDir)
if ($procs.Count -eq 0) { Write-Host "   none running" -ForegroundColor Yellow }
foreach ($p in $procs) {
    Write-Host ("   {0,-10} pid {1,-6} up {2}   {3:N0} MB" -f $p.Name, $p.Id, (New-TimeSpan -Start $p.StartTime).ToString('d\.hh\:mm\:ss'), ($p.WorkingSet64 / 1MB))
}

Write-Host ""
Write-Host "== HTTP"
try { Write-Host ("   /healthz -> " + (Invoke-RestMethod -Uri "$base/healthz" -TimeoutSec 3).status) }
catch { Write-Host "   /healthz FAILED: $($_.Exception.Message)" -ForegroundColor Red }

$apiKey = Get-YamlFirstApiKey -Path $yamlConfigFile
$headers = @{}
if ($apiKey) { $headers = @{ Authorization = "Bearer $apiKey" } }
else { Write-Host "   (cannot read an API key from $yamlConfigFile)" -ForegroundColor Yellow }

if ($headers['Authorization']) {
    Write-Host ""
    Write-Host "== Devices"
    $devices = @(Get-YamlDevices -YamlPath $yamlConfigFile)
    if ($devices.Count -eq 0) { Write-Host "   none configured" -ForegroundColor Yellow }
    foreach ($d in $devices) {
        try {
            $st = Invoke-RestMethod -Uri "$base/v1/devices/$($d.Id)/status" -Headers $headers -TimeoutSec 60
            Write-Host ("   {0} ({1}:{2}): {3} users, {4} attendance, {5} fingerprints" -f $d.Id, $d.Host, $d.Port, $st.usersCount, $st.attendanceCount, $st.fingerprintsCount) -ForegroundColor Green
        } catch {
            Write-Host ("   {0} ({1}:{2}) FAILED: {3}" -f $d.Id, $d.Host, $d.Port, $_.Exception.Message) -ForegroundColor Red
        }
    }

    # Push / sync are optional features; both are off unless their config sections exist.
    try {
        $push = Invoke-RestMethod -Uri "$base/v1/push/status" -Headers $headers -TimeoutSec 5
        if ($push.enabled) { Write-Host ""; Write-Host "== Push to CoreOne: $($push.target)" }
    } catch { }
    try {
        $sync = Invoke-RestMethod -Uri "$base/v1/sync/status" -Headers $headers -TimeoutSec 5
        if ($sync.enabled) { Write-Host ""; Write-Host "== Sync with CoreOne: enabled" }
    } catch { }
}

Write-Host ""
Write-Host "== COM registration"
Write-Host ("   zkemkeeper.ZKEM -> " + (Get-ZkComServerPath))

Write-Host ""
foreach ($f in @('supervisor.log', 'zk-bridge.log')) {
    $lp = Join-PathParts $InstallDir @('logs', $f)
    Write-Host "== last 15 lines of $f"
    if (Test-Path -LiteralPath $lp) { Get-Content -LiteralPath $lp -Tail 15 } else { Write-Host "   (none yet)" }
}
