#Requires -Version 5.1
# Read-only health report for ZK Bridge. Changes nothing.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'lib.ps1')

$InstallDir = Split-Path -Parent $PSScriptRoot
$configDir = Join-PathParts $InstallDir @('config')
$yamlConfigFile = Join-PathParts $configDir @('zk-bridge.yaml')
$envFile = Join-PathParts $configDir @('zk-bridge.env')

# Determine which config mode is active
$configMode = 'unknown'
if (Test-Path -LiteralPath $yamlConfigFile) {
    $configMode = 'single-file (zk-bridge.yaml)'
} elseif (Test-Path -LiteralPath $envFile) {
    $configMode = 'legacy (zk-bridge.env + devices.yaml)'
}

Write-Host "== Configuration"
Write-Host "   mode: $configMode"

# Read port from config (try YAML first, then env file)
$port = 8080
if (Test-Path -LiteralPath $yamlConfigFile) {
    foreach ($line in (Get-Content -LiteralPath $yamlConfigFile)) {
        if ($line -match '^\s*port:\s*(\d+)') { $port = [int]$Matches[1]; break }
    }
} else {
    $envMap = Read-EnvFile -Path $envFile
    if ($envMap.Contains('ZKB_PORT') -and $envMap['ZKB_PORT'] -match '^\d+$') { $port = [int]$envMap['ZKB_PORT'] }
}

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

# Try to get API key for authenticated requests
$headers = @{}
if (Test-Path -LiteralPath $yamlConfigFile) {
    # For YAML, extract the first API key via regex (simple approach)
    foreach ($line in (Get-Content -LiteralPath $yamlConfigFile)) {
        if ($line -match 'key:\s*"([^"]+)"') {
            $headers = @{ Authorization = "Bearer $($Matches[1])" }
            break
        }
    }
} else {
    $envMap = Read-EnvFile -Path $envFile
    if ($envMap.Contains('ZKB_API_KEYS')) {
        try { $headers = @{ Authorization = "Bearer $((($envMap['ZKB_API_KEYS'] | ConvertFrom-Json)[0]).key)" } } catch { }
    }
}

# Push status (from env file)
if (-not $headers -or -not $headers['Authorization']) {
    Write-Host "   (cannot read an API key from the config)" -ForegroundColor Yellow
} else {
    try {
        $push = Invoke-RestMethod -Uri "$base/v1/push/status" -Headers $headers -TimeoutSec 5 -ErrorAction Stop
        Write-Host ""
        Write-Host "== Push to CoreOne"
        if (-not $push.enabled) { Write-Host "   disabled (push not configured)" }
        else {
            Write-Host "   target: $($push.target)"
            foreach ($d in $push.devices) {
                $color = 'Green'
                if ($d.consecutiveFailures -gt 0) { $color = 'Red' }
                Write-Host ("   {0}: pushed {1}  last ok {2}  failures {3}  watermark {4}" -f $d.deviceId, $d.recordsPushed, $d.lastSuccessAt, $d.consecutiveFailures, $d.watermark) -ForegroundColor $color
                if ($d.lastError) { Write-Host ("      last error: {0}" -f $d.lastError) -ForegroundColor Red }
            }
        }
    } catch {
        Write-Host ""
        Write-Host "== Push status unavailable: $($_.Exception.Message)" -ForegroundColor Yellow
    }

    # Sync status (from single-file YAML)
    try {
        $sync = Invoke-RestMethod -Uri "$base/v1/sync/status" -Headers $headers -TimeoutSec 5 -ErrorAction Stop
        Write-Host ""
        Write-Host "== Sync (single-file config mode)"
        foreach ($d in $sync.devices) {
            $color = 'Green'
            if ($d.lastError) { $color = 'Red' }
            if ($d.consecutiveFailures -gt 0) { $color = 'Red' }
            Write-Host ("   device {0}: last sync {1}  failures {2}  pending {3}" -f $d.deviceId, $d.lastSyncAt, $d.consecutiveFailures, $d.pendingConflicts) -ForegroundColor $color
            if ($d.lastError) { Write-Host ("      error: {0}" -f $d.lastError) -ForegroundColor Red }
        }
    } catch {
        # Degrade gracefully if endpoint not available (older server or legacy mode)
        if ($_.Exception.Response.StatusCode -eq 404) {
            # 404 is expected for older servers or legacy mode; don't report as error
        } else {
            Write-Host ""
            Write-Host "== Sync status unavailable (endpoint may not be available on this server version)" -ForegroundColor Yellow
        }
    }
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
