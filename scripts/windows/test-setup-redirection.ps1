param(
    [string]$InnoCompiler
)

$ErrorActionPreference = 'Stop'
$windowsDir = $PSScriptRoot
if (-not $InnoCompiler) {
    $InnoCompiler = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
    if (-not $InnoCompiler) { $InnoCompiler = Join-Path (Split-Path -Parent $windowsDir) 'dist\tools\inno-7\ISCC.exe' }
}
$InnoCompiler = (Resolve-Path -LiteralPath $InnoCompiler).Path

function ConvertTo-InnoText([string]$Value) {
    return $Value.Replace('{', '{{')
}

$root = Join-Path $env:TEMP ('cooper-rg-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root -Force | Out-Null

$probePath = Join-Path $root 'probe.ps1'
@'
param([string]$OutFile)
$src = @"
using System;
using System.Runtime.InteropServices;
public static class CooperMitigationProbe {
  [DllImport("kernel32.dll")]
  public static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool GetProcessMitigationPolicy(IntPtr process, int policy, IntPtr buffer, IntPtr size);
}
"@
Add-Type -TypeDefinition $src
$buf = [Runtime.InteropServices.Marshal]::AllocHGlobal(4)
$queried = [CooperMitigationProbe]::GetProcessMitigationPolicy([CooperMitigationProbe]::GetCurrentProcess(), 16, $buf, [IntPtr]4)
$flags = [Runtime.InteropServices.Marshal]::ReadInt32($buf)
$dir = Split-Path -Parent $OutFile
$realDir = Join-Path $dir 'real-target'
$linkDir = Join-Path $dir 'link-entry'
New-Item -ItemType Directory -Path $realDir -Force | Out-Null
Set-Content -LiteralPath (Join-Path $realDir 'marker.txt') -Value 'ok' -Encoding utf8
New-Item -ItemType Junction -Path $linkDir -Target $realDir | Out-Null
$traversed = $false
try {
    $content = Get-Content -LiteralPath (Join-Path $linkDir 'marker.txt') -ErrorAction Stop
    $traversed = ($content -eq 'ok')
} catch {}
@{ queried = $queried; enforce = ($flags -band 1); traversed = $traversed } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $OutFile -Encoding utf8
'@ | Set-Content -LiteralPath $probePath -Encoding utf8

try {
    foreach ($scriptName in @('cooper-desktop-setup.iss', 'cooper-setup.iss')) {
        $sourcePath = Join-Path $windowsDir $scriptName
        $privilegesRequired = 'lowest'
        $redirectionGuard = $null
        $inSetup = $false
        foreach ($line in Get-Content -LiteralPath $sourcePath) {
            $trimmed = $line.Trim()
            if ($trimmed -match '^\[(.+)\]$') {
                $inSetup = ($Matches[1] -ieq 'Setup')
                continue
            }
            if ($inSetup -and $trimmed -match '^([A-Za-z]+)\s*=\s*(.+)$') {
                if ($Matches[1] -ieq 'PrivilegesRequired') { $privilegesRequired = $Matches[2].Trim() }
                if ($Matches[1] -ieq 'RedirectionGuard') { $redirectionGuard = $Matches[2].Trim() }
            }
        }

        $caseDir = Join-Path $root ($scriptName -replace '\.iss$', '')
        New-Item -ItemType Directory -Path $caseDir -Force | Out-Null
        $resultPath = Join-Path $caseDir 'result.json'
        $issDir = ConvertTo-InnoText $caseDir
        $rgDirective = if ($null -ne $redirectionGuard) { "RedirectionGuard=$redirectionGuard`n" } else { '' }
        $iss = @"
[Setup]
AppId=CooperRedirectionProbe-$scriptName
AppName=Cooper Redirection Probe
AppVersion=1.0.0
DefaultDirName=$issDir\app
OutputDir=$issDir
OutputBaseFilename=setup
PrivilegesRequired=$privilegesRequired
${rgDirective}
[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""$probePath"" -OutFile ""$resultPath"""; Flags: nowait postinstall
"@
        $issPath = Join-Path $caseDir 'probe-setup.iss'
        Set-Content -LiteralPath $issPath -Value $iss -Encoding utf8

        & $InnoCompiler /Q $issPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed to compile the probe installer for $scriptName." }

        Start-Process -FilePath (Join-Path $caseDir 'setup.exe') `
            -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -Wait

        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        while (-not (Test-Path -LiteralPath $resultPath) -and [DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 250
        }
        if (-not (Test-Path -LiteralPath $resultPath)) {
            throw "The postinstall probe did not produce a result for $scriptName."
        }
        $result = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
        if (-not $result.queried -or $result.enforce -ne 0 -or -not $result.traversed) {
            throw "$scriptName postinstall child inherited RedirectionGuard or failed junction traversal: $($result | ConvertTo-Json -Compress)"
        }

        $uninstall = Join-Path $caseDir 'app\unins000.exe'
        if (Test-Path -LiteralPath $uninstall) {
            Start-Process -FilePath $uninstall `
                -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -Wait
        }
        Write-Output "PASS $scriptName`: postinstall child EnforceRedirectionTrust=0 and junction traversal succeeds."
    }
} finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}
