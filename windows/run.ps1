#Requires -Version 5.1
# ZK Bridge supervisor. Run by the Scheduled Task: loads the single-file config, starts node,
# restarts it if it exits.
#
# Config: config\bridge.yaml, pointed at by ZKB_CONFIG (the server reads ZKB_CONFIG, NOT ZKB_CONFIG_FILE).
# Optional secrets file: config\zk-bridge.env, loaded into the process environment if present, so a
# bridge.yaml can reference ${VAR} (e.g. commKeyEnv) without the secret living in the YAML.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$InstallDir = Split-Path -Parent $PSScriptRoot
if ($InstallDir -match '\s') { throw "Install dir '$InstallDir' contains a space" }
$nodeExe = Join-PathParts $InstallDir @('runtime', 'node.exe')
$serverJs = Join-PathParts $InstallDir @('app', 'dist', 'index.js')
$sdkDir = Join-Path $InstallDir 'sdk'
$logsDir = Join-Path $InstallDir 'logs'
$dataDir = Join-Path $InstallDir 'data'
$configDir = Join-Path $InstallDir 'config'
$nodeLog = Join-Path $logsDir 'zk-bridge.log'
$supLog = Join-Path $logsDir 'supervisor.log'
New-Item -ItemType Directory -Force -Path $logsDir, $dataDir | Out-Null

function Write-SupLog([string]$Message) {
    Invoke-LogRotation -Path $supLog -MaxMB 2 -Keep 3 | Out-Null
    ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) | Out-File -FilePath $supLog -Append -Encoding ascii
}

foreach ($f in @($nodeExe, $serverJs)) { if (-not (Test-Path -LiteralPath $f)) { Write-SupLog "FATAL missing $f"; exit 1 } }

$yamlConfigFile = Join-PathParts $configDir @('bridge.yaml')
$envFile = Join-PathParts $configDir @('zk-bridge.env')

# The server reads ZKB_CONFIG (an absolute path), falling back to ./bridge.yaml relative to the
# working directory. Set it explicitly so the config is found whatever the working directory is.
if (-not [Environment]::GetEnvironmentVariable('ZKB_CONFIG', 'Process')) {
    [Environment]::SetEnvironmentVariable('ZKB_CONFIG', $yamlConfigFile, 'Process')
}

# Optional secrets file: lets bridge.yaml use ${VAR} / commKeyEnv without embedding the secret.
if (Test-Path -LiteralPath $envFile) {
    $cfg = Read-EnvFile -Path $envFile
    foreach ($k in $cfg.Keys) { [Environment]::SetEnvironmentVariable($k, [string]$cfg[$k], 'Process') }
    Write-SupLog "loaded $envFile ($($cfg.Keys.Count) keys)"
}

# Defaults: loopback only, the native Windows worker (no Wine), state under data\.
$defaults = [ordered]@{
    ZKB_HOST            = '127.0.0.1'
    ZKB_PORT            = '8080'
    ZKB_LOG_LEVEL       = 'info'
    ZKB_WORKER_CMD      = (Join-Path $sdkDir 'zkworker.exe')
    ZKB_SDK_DIR         = $sdkDir
    ZKB_PUSH_STATE_FILE = (Join-Path $dataDir 'push-state.json')
}
foreach ($k in $defaults.Keys) {
    if (-not [Environment]::GetEnvironmentVariable($k, 'Process')) { [Environment]::SetEnvironmentVariable($k, [string]$defaults[$k], 'Process') }
}

if (-not (Test-Path -LiteralPath $yamlConfigFile)) {
    Write-SupLog "FATAL $yamlConfigFile not found. Run scripts\install.ps1, or copy config\bridge.example.yaml to config\bridge.yaml and edit it."
    exit 1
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
