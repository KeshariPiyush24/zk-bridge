#Requires -Version 5.1
# Applies a config change: stops ZK Bridge (task + any leftover node/zkworker of THIS install) and starts it again.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')
$InstallDir = Split-Path -Parent $PSScriptRoot
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Host "ERROR: run from an elevated PowerShell" -ForegroundColor Red; exit 1 }
if (-not (Get-ScheduledTask -TaskName 'ZK Bridge' -ErrorAction SilentlyContinue)) { Write-Host "ERROR: task 'ZK Bridge' is not installed (run install.ps1)" -ForegroundColor Red; exit 1 }
Stop-ScheduledTask -TaskName 'ZK Bridge' -ErrorAction SilentlyContinue
foreach ($p in (Get-BridgeProcesses -InstallDir $InstallDir)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName 'ZK Bridge'
Write-Host "restarted. Check with: powershell -File `"$InstallDir\scripts\status.ps1`""
