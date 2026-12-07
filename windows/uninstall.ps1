# ZK Bridge Windows Uninstaller
# Usage: .\uninstall.ps1 [-RemoveData]

param(
    [switch]$RemoveData
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

Write-Host "ZK Bridge Windows Uninstaller" -ForegroundColor Cyan

# 1. Check admin privileges
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole] 'Administrator')
if (-not $isAdmin) {
    Write-Host "ERROR: This script requires administrator privileges" -ForegroundColor Red
    exit 1
}

# 2. Determine InstallDir
$InstallDir = Split-Path -Parent $PSScriptRoot

Write-Host "Install directory: $InstallDir" -ForegroundColor Green

# 3. Stop and unregister scheduled task
Write-Host "Stopping ZK Bridge service..." -ForegroundColor Cyan

$taskName = 'ZK Bridge'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

if ($task) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "Scheduled task unregistered: $taskName" -ForegroundColor Green
} else {
    Write-Host "No scheduled task found (already removed or never created)" -ForegroundColor Green
}

# 4. Kill any leftover node.exe and zkworker.exe processes
Write-Host "Cleaning up processes..." -ForegroundColor Cyan

foreach ($proc in (Get-BridgeProcesses -InstallDir $InstallDir)) {
    Write-Host "Killing process: $($proc.Name) (PID $($proc.Id))" -ForegroundColor Green
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
}

# 5. Unregister COM server
Write-Host "Unregistering COM server..." -ForegroundColor Cyan

$sdkDir = Join-Path $InstallDir 'sdk'
$dllToUnregister = Join-Path $sdkDir 'zkemkeeper.dll'

if (Test-Path $dllToUnregister) {
    $regsvr32 = "$env:WINDIR\System32\regsvr32.exe"
    $regsvr32Args = @('/u', '/s', $dllToUnregister)

    $process = Start-Process -FilePath $regsvr32 -ArgumentList $regsvr32Args -Wait -NoNewWindow -PassThru
    if ($process.ExitCode -eq 0) {
        Write-Host "COM server unregistered: $dllToUnregister" -ForegroundColor Green
    } else {
        Write-Host "WARNING: regsvr32 unregister failed with exit code $($process.ExitCode)" -ForegroundColor Yellow
    }
} else {
    Write-Host "DLL not found (may have already been removed): $dllToUnregister" -ForegroundColor Green
}

# 6. Restore previous COM registration if it exists
$configDir = Join-Path $InstallDir 'config'
$previousRegistration = Join-Path $configDir 'previous-com-registration.txt'

if (Test-Path $previousRegistration) {
    Write-Host "Restoring previous COM registration..." -ForegroundColor Cyan

    $previousDll = Get-Content $previousRegistration -Raw | ForEach-Object { $_.Trim() }

    if (Test-Path $previousDll) {
        $regsvr32 = "$env:WINDIR\System32\regsvr32.exe"
        $regsvr32Args = @('/s', $previousDll)

        $process = Start-Process -FilePath $regsvr32 -ArgumentList $regsvr32Args -Wait -NoNewWindow -PassThru
        if ($process.ExitCode -eq 0) {
            Write-Host "Previous COM server restored: $previousDll" -ForegroundColor Green
            Remove-Item $previousRegistration -Force
        } else {
            Write-Host "WARNING: Could not restore previous COM registration" -ForegroundColor Yellow
            Write-Host "  Tried to register: $previousDll" -ForegroundColor Yellow
        }
    } else {
        Write-Host "Previous DLL path no longer exists: $previousDll" -ForegroundColor Yellow
        Write-Host "Removing previous-com-registration.txt" -ForegroundColor Green
        Remove-Item $previousRegistration -Force
    }
}

# 7. Remove install directory (optionally)
if ($RemoveData) {
    Write-Host ""
    Write-Host "WARNING: -RemoveData flag detected" -ForegroundColor Yellow
    Write-Host "This will delete:" -ForegroundColor Yellow
    Write-Host "  - $InstallDir\data\" -ForegroundColor Yellow
    Write-Host "  - $InstallDir\logs\" -ForegroundColor Yellow
    Write-Host "  - $InstallDir\config\" -ForegroundColor Yellow
    Write-Host ""

    $confirmation = Read-Host "Type 'yes' to confirm deletion"

    if ($confirmation -eq 'yes') {
        Write-Host "Removing data, logs, and config..." -ForegroundColor Cyan

        $dataDir = Join-Path $InstallDir 'data'
        $logsDir = Join-Path $InstallDir 'logs'

        if (Test-Path $dataDir) {
            Remove-Item $dataDir -Recurse -Force
            Write-Host "Deleted: $dataDir" -ForegroundColor Green
        }

        if (Test-Path $logsDir) {
            Remove-Item $logsDir -Recurse -Force
            Write-Host "Deleted: $logsDir" -ForegroundColor Green
        }

        if (Test-Path $configDir) {
            Remove-Item $configDir -Recurse -Force
            Write-Host "Deleted: $configDir" -ForegroundColor Green
        }
    } else {
        Write-Host "Deletion cancelled" -ForegroundColor Green
    }
} else {
    Write-Host "Data preserved (use -RemoveData to delete data/logs/config)" -ForegroundColor Green
}

# 8. Final report
Write-Host ""
Write-Host "=== UNINSTALLATION COMPLETE ===" -ForegroundColor Green
Write-Host ""
Write-Host "REMOVED:" -ForegroundColor Green
Write-Host "  + Scheduled task 'ZK Bridge'" -ForegroundColor Gray
Write-Host "  + Running processes (node.exe, zkworker.exe)" -ForegroundColor Gray
Write-Host "  + COM registration (zkemkeeper.ZKEM)" -ForegroundColor Gray
if ($RemoveData) {
    Write-Host "  + Data directory (data/)" -ForegroundColor Gray
    Write-Host "  + Logs directory (logs/)" -ForegroundColor Gray
    Write-Host "  + Config directory (config/, including bridge.yaml)" -ForegroundColor Gray
    Write-Host "  + Push/sync state under data/" -ForegroundColor Gray
}
Write-Host ""
Write-Host "PRESERVED:" -ForegroundColor Green
Write-Host "  + Installation directory ($InstallDir)" -ForegroundColor Gray
if (-not $RemoveData) {
    Write-Host "  + Configuration and logs (use -RemoveData to remove)" -ForegroundColor Gray
}
Write-Host ""
if (Get-Service -Name 'cloudflared' -ErrorAction SilentlyContinue) {
    Write-Host "  + cloudflared service (remove it yourself: cloudflared service uninstall)" -ForegroundColor Gray
}
Write-Host ""
Write-Host "NEVER CHANGED:" -ForegroundColor Green
Write-Host "  + Firewall rules" -ForegroundColor Gray
Write-Host "  + Network settings" -ForegroundColor Gray
Write-Host "  + System PATH" -ForegroundColor Gray
Write-Host ""
Write-Host "To reinstall: .\scripts\install.ps1   (add -SdkSource <path> only for a custom SDK copy)" -ForegroundColor Gray
Write-Host ""
