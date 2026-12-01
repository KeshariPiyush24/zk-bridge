#Requires -Version 5.1
# ZK Bridge supervisor. Run by the Scheduled Task: loads config (YAML preferred, then env file),
# starts node, restarts it if it exits.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$InstallDir = Split-Path -Parent $PSScriptRoot
if ($InstallDir -match '\s') { throw "Install dir '$InstallDir' contains a space" }
$nodeExe = Join-PathParts $InstallDir @('runtime', 'node.exe')
$serverJs = Join-PathParts $InstallDir @('app', 'dist', 'index.js')
$sdkDir = Join-Path $InstallDir 'sdk'
$logsDir = Join-Path $InstallDir 'logs'
$dataDir = Join-Path $InstallDir 'data'
$nodeLog = Join-Path $logsDir 'zk-bridge.log'
$supLog = Join-Path $logsDir 'supervisor.log'
New-Item -ItemType Directory -Force -Path $logsDir, $dataDir | Out-Null

function Write-SupLog([string]$Message) {
    Invoke-LogRotation -Path $supLog -MaxMB 2 -Keep 3 | Out-Null
    ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) | Out-File -FilePath $supLog -Append -Encoding ascii
}

foreach ($f in @($nodeExe, $serverJs)) { if (-not (Test-Path -LiteralPath $f)) { Write-SupLog "FATAL missing $f"; exit 1 } }

# Prefer single-file YAML config; fall back to env file for legacy setups.
# ZKB_CONFIG_FILE env var can override the config file path.
$configDir = Join-PathParts $InstallDir @('config')
$yamlConfigFile = Join-PathParts $configDir @('zk-bridge.yaml')
$envFile = Join-PathParts $configDir @('zk-bridge.env')

# Set ZKB_CONFIG_FILE if the YAML exists and no override is set
if (-not [Environment]::GetEnvironmentVariable('ZKB_CONFIG_FILE', 'Process')) {
    if (Test-Path -LiteralPath $yamlConfigFile) {
        [Environment]::SetEnvironmentVariable('ZKB_CONFIG_FILE', $yamlConfigFile, 'Process')
        Write-SupLog "Using single-file config: $yamlConfigFile"
    }
}

# Load legacy env file if present (for backward compatibility and defaults)
# Note: if ZKB_CONFIG_FILE is set via env var, the YAML takes precedence there.
$cfg = Read-EnvFile -Path $envFile
foreach ($k in $cfg.Keys) { [Environment]::SetEnvironmentVariable($k, [string]$cfg[$k], 'Process') }

$defaults = [ordered]@{
    ZKB_HOST            = '127.0.0.1'
    ZKB_PORT            = '8080'
    ZKB_LOG_LEVEL       = 'info'
    ZKB_WORKER_CMD      = (Join-Path $sdkDir 'zkworker.exe')
    ZKB_SDK_DIR         = $sdkDir
    ZKB_PUSH_STATE_FILE = (Join-Path $dataDir 'push-state.json')
}

# Legacy: set devices file only if still in two-file mode (YAML not set)
if (-not [Environment]::GetEnvironmentVariable('ZKB_CONFIG_FILE', 'Process')) {
    $defaults['ZKB_DEVICES_FILE'] = (Join-PathParts $configDir @('devices.yaml'))
}

foreach ($k in $defaults.Keys) {
    if (-not [Environment]::GetEnvironmentVariable($k, 'Process')) { [Environment]::SetEnvironmentVariable($k, [string]$defaults[$k], 'Process') }
}

Write-SupLog "supervisor started (install dir $InstallDir)"
$quickExits = 0
while ($true) {
    # a crashed node can leave a worker holding the device session: clear strays from OUR install dir only
    foreach ($p in (Get-BridgeProcesses -InstallDir $InstallDir)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    Invoke-LogRotation -Path $nodeLog -MaxMB 10 -Keep 5 | Out-Null

    $started = Get-Date
    # cmd does the append-redirect so stdout and stderr land in one file the supervisor never has to hold open
    $cmd = Join-Path $env:WINDIR 'System32\cmd.exe'
    $child = Start-Process -FilePath $cmd -ArgumentList @('/c', "$nodeExe $serverJs >> $nodeLog 2>&1") -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru
    $null = $child.Handle   # keep the handle so ExitCode is readable after exit
    Write-SupLog "started node (cmd pid $($child.Id))"

    while (-not $child.WaitForExit(30000)) {
        try { Invoke-LogRotation -Path $nodeLog -MaxMB 10 -Keep 5 | Out-Null } catch { Write-SupLog "log rotation skipped: $($_.Exception.Message)" }
    }
    $uptime = ((Get-Date) - $started).TotalSeconds
    Write-SupLog ("node exited (code {0}) after {1:N0}s" -f $child.ExitCode, $uptime)

    if ($uptime -lt 10) { $quickExits++ } else { $quickExits = 0 }
    $wait = 5
    if ($quickExits -ge 3) { $wait = 60 }
    Write-SupLog "restarting in ${wait}s"
    Start-Sleep -Seconds $wait
}
