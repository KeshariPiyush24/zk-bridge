# Shared helpers for the ZK Bridge Windows scripts. Dot-sourced by install/run/status.
# Written for Windows PowerShell 5.1: no 3-argument Join-Path, no ternary, no `&&`.

function Join-PathParts {
    param([Parameter(Mandatory = $true)][string]$Base, [Parameter(Mandatory = $true)][string[]]$Parts)
    $p = $Base
    foreach ($x in $Parts) { $p = Join-Path $p $x }
    return $p
}

# KEY=VALUE per line. '#' starts a comment line. Split on the FIRST '=' only; the value is kept verbatim
# (JSON with quotes and '=' is fine), only surrounding whitespace is trimmed. No expansion.
function Read-EnvFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    $result = [ordered]@{}
    if (-not (Test-Path -LiteralPath $Path)) { return $result }
    foreach ($line in (Get-Content -LiteralPath $Path)) {
        if ($line -match '^\s*#' -or $line -match '^\s*$') { continue }
        $i = $line.IndexOf('=')
        if ($i -le 0) { continue }
        $result[$line.Substring(0, $i).Trim()] = $line.Substring($i + 1).Trim()
    }
    return $result
}

# Copy-truncate rotation: safe while another process holds the file open for appending
# (cmd's `>>` handle keeps appending at the new end of file after the truncate).
function Invoke-LogRotation {
    param([Parameter(Mandatory = $true)][string]$Path, [int]$MaxMB = 10, [int]$Keep = 5)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    if ((Get-Item -LiteralPath $Path).Length -le ($MaxMB * 1MB)) { return $false }
    for ($i = $Keep - 1; $i -ge 1; $i--) {
        $src = "$Path.$i"
        if (Test-Path -LiteralPath $src) { Move-Item -LiteralPath $src -Destination ("$Path." + ($i + 1)) -Force }
    }
    Copy-Item -LiteralPath $Path -Destination "$Path.1" -Force
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    try { $fs.SetLength(0) } finally { $fs.Dispose() }
    return $true
}

# True when the file is a 64-bit (x64) PE image. Our worker is x64, so an x86 SDK cannot be loaded by it.
function Test-Pe64 {
    param([Parameter(Mandatory = $true)][string]$Path)
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
        if ($fs.Length -lt 0x40) { return $false }
        $br = New-Object System.IO.BinaryReader($fs)
        if ($br.ReadUInt16() -ne 0x5A4D) { return $false }          # "MZ"
        $fs.Seek(0x3C, [System.IO.SeekOrigin]::Begin) | Out-Null
        $peOffset = $br.ReadInt32()
        if ($peOffset -lt 0 -or ($peOffset + 6) -gt $fs.Length) { return $false }
        $fs.Seek($peOffset, [System.IO.SeekOrigin]::Begin) | Out-Null
        if ($br.ReadUInt32() -ne 0x00004550) { return $false }      # "PE\0\0"
        return ($br.ReadUInt16() -eq 0x8664)                         # IMAGE_FILE_MACHINE_AMD64
    } finally { $fs.Dispose() }
}

# 32 url-safe chars from the OS CSPRNG (Get-Random is not cryptographically secure).
# 24 bytes -> exactly 32 base64 chars, no padding; the server requires >= 32.
function New-ApiKey {
    $bytes = New-Object byte[] 24
    $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_')
}

# UTF-8 without a BOM (PS 5.1's Out-File -Encoding utf8 writes a BOM; a BOM breaks the YAML parser's first key).
function Write-Utf8NoBom {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$Content)
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
}

# node.exe / zkworker.exe processes that live under the install dir (never touches anyone else's node).
function Get-BridgeProcesses {
    param([Parameter(Mandatory = $true)][string]$InstallDir)
    $prefix = $InstallDir.TrimEnd('\') + '\'
    return @(Get-Process -Name 'node', 'zkworker' -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and $_.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
    })
}

# Path of the DLL that COM ProgID zkemkeeper.ZKEM currently resolves to (64-bit view first), or $null.
function Get-ZkComServerPath {
    foreach ($view in @('Registry64', 'Registry32')) {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey('ClassesRoot', $view)
        try {
            $k = $base.OpenSubKey('zkemkeeper.ZKEM\CLSID')
            if (-not $k) { continue }
            $clsid = [string]$k.GetValue('')
            $s = $base.OpenSubKey("CLSID\$clsid\InprocServer32")
            if ($s) { return [string]$s.GetValue('') }
        } finally { $base.Dispose() }
    }
    return $null
}

# --- bridge.yaml readers -------------------------------------------------------------------------
# Windows PowerShell 5.1 has no YAML parser. These are deliberately NARROW regex reads of the few
# keys the scripts need (never a general parser): a top-level section header is an unindented
# "name:" line, so a key is only read while we are inside the named section. That is what keeps
# `port:` under server: from being confused with defaults.port or devices[].port.

function Unquote-YamlValue {
    param([string]$Value)
    if ($null -eq $Value) { return $null }
    $v = $Value.Trim()
    if ($v.Length -ge 2) {
        $first = $v.Substring(0, 1)
        $last = $v.Substring($v.Length - 1, 1)
        if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
            return $v.Substring(1, $v.Length - 2)
        }
    }
    return $v
}

# Value of "<Key>:" found inside the top-level "<Section>:" block, unquoted. $null when absent.
function Get-YamlSectionScalar {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Section,
        [Parameter(Mandatory = $true)][string]$Key
    )
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $inSection = $false
    foreach ($line in (Get-Content -LiteralPath $Path)) {
        if ($line -match '^([A-Za-z_][A-Za-z0-9_]*):\s*$') {
            $inSection = ($Matches[1] -ieq $Section)
            continue
        }
        if (-not $inSection) { continue }
        if ($line -match ('^\s+' + [regex]::Escape($Key) + ':\s*(.+?)\s*$')) {
            return (Unquote-YamlValue $Matches[1])
        }
    }
    return $null
}

# The bearer key the server will accept: the first "key:" under server: (i.e. server.apiKeys[0].key).
function Get-YamlFirstApiKey {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Get-YamlSectionScalar -Path $Path -Section 'server' -Key 'key')
}

# Devices from the "devices:" block: [{ Id, Host, Port }]. Block style only (what install.ps1 writes).
function Get-YamlDevices {
    param([Parameter(Mandatory = $true)][string]$YamlPath, [int]$DefaultPort = 4370)
    $out = @()
    if (-not (Test-Path -LiteralPath $YamlPath)) { return $out }
    $inDevices = $false
    $cur = $null
    foreach ($line in (Get-Content -LiteralPath $YamlPath)) {
        if ($line -match '^([A-Za-z_][A-Za-z0-9_]*):\s*$') {
            $inDevices = ($Matches[1] -ieq 'devices')
            continue
        }
        if (-not $inDevices) { continue }
        if ($line -match '^\s*-\s*id:\s*(.+?)\s*$') {
            if ($cur) { $out += $cur }
            $cur = [pscustomobject]@{ Id = (Unquote-YamlValue $Matches[1]); Host = ''; Port = $DefaultPort }
            continue
        }
        if (-not $cur) { continue }
        if ($line -match '^\s+host:\s*(.+?)\s*$') { $cur.Host = (Unquote-YamlValue $Matches[1]) }
        elseif ($line -match '^\s+port:\s*(\d+)') { $cur.Port = [int]$Matches[1] }
    }
    if ($cur) { $out += $cur }
    return $out
}

function Test-TcpReachable {
    param([string]$HostName, [int]$Port, [int]$TimeoutMs = 3000)
    $c = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $c.BeginConnect($HostName, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $c.EndConnect($iar)
        return $true
    } catch { return $false } finally { $c.Close() }
}
