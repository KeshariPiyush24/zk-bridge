#Requires -Version 5.1
# Read-only health report for ZK Bridge. Changes nothing.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'lib.ps1')

$InstallDir = Split-Path -Parent $PSScriptRoot
$envMap = Read-EnvFile -Path (Join-PathParts $InstallDir @('config', 'zk-bridge.env'))
$port = 8080
if ($envMap.Contains('ZKB_PORT') -and $envMap['ZKB_PORT'] -match '^\d+$') { $port = [int]$envMap['ZKB_PORT'] }
$base = "http://127.0.0.1:$port"

Write-Host "== Scheduled task"
$task = Get-ScheduledTask -TaskName 'ZK Bridge' -ErrorAction SilentlyContinue
if ($task) {
    $info = Get-ScheduledTaskInfo -TaskName 'ZK Bridge'
    Write-Host ("   state: {0}   last run: {1}   last result: {2}" -f $task.State, $info.LastRunTime, $info.LastTaskResult)
} else { Write-Host "   NOT INSTALLED" -ForegroundColor Yellow }

Write-Host "== Processes (this install only)"
$procs = @(Get-BridgeProcesses -InstallDir $InstallDir)
if ($procs.Count -eq 0) { Write-Host "   none running" -ForegroundColor Yellow }
foreach ($p in $procs) {
    Write-Host ("   {0,-10} pid {1,-6} up {2}   {3:N0} MB" -f $p.Name, $p.Id, (New-TimeSpan -Start $p.StartTime).ToString('d\.hh\:mm\:ss'), ($p.WorkingSet64 / 1MB))
}

Write-Host "== HTTP"
try { Write-Host ("   /healthz -> " + (Invoke-RestMethod -Uri "$base/healthz" -TimeoutSec 3).status) }
catch { Write-Host "   /healthz FAILED: $($_.Exception.Message)" -ForegroundColor Red }

$headers = @{}
try { $headers = @{ Authorization = "Bearer $((($envMap['ZKB_API_KEYS'] | ConvertFrom-Json)[0]).key)" } } catch { Write-Host "   (cannot read an API key from the env file)" -ForegroundColor Yellow }
try {
    $push = Invoke-RestMethod -Uri "$base/v1/push/status" -Headers $headers -TimeoutSec 5
    Write-Host "== Push to CoreOne"
    if (-not $push.enabled) { Write-Host "   disabled (ZKB_PUSH_URL not set)" }
    else {
        Write-Host "   target: $($push.target)"
        foreach ($d in $push.devices) {
            $color = 'Green'; if ($d.consecutiveFailures -gt 0) { $color = 'Red' }
            Write-Host ("   {0}: pushed {1}  last ok {2}  failures {3}  watermark {4}" -f $d.deviceId, $d.recordsPushed, $d.lastSuccessAt, $d.consecutiveFailures, $d.watermark) -ForegroundColor $color
            if ($d.lastError) { Write-Host "      last error: $($d.lastError)" -ForegroundColor Red }
        }
    }
} catch { Write-Host "== Push status unavailable: $($_.Exception.Message)" -ForegroundColor Yellow }

Write-Host "== COM registration"
Write-Host ("   zkemkeeper.ZKEM -> " + (Get-ZkComServerPath))

foreach ($f in @('supervisor.log', 'zk-bridge.log')) {
    $lp = Join-PathParts $InstallDir @('logs', $f)
    Write-Host "== last 15 lines of $f"
    if (Test-Path -LiteralPath $lp) { Get-Content -LiteralPath $lp -Tail 15 } else { Write-Host "   (none yet)" }
}
