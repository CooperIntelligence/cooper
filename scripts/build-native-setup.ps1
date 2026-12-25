param(
    [string]$Version,
    [string]$InnoCompiler,
    [string]$InternalBuild,
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'windows/setup-build-identity.ps1')
$packageVersion = (Get-Content -LiteralPath (Join-Path $repo 'apps/cli/package.json') -Raw | ConvertFrom-Json).version
$Version = Assert-CooperSetupSourceVersion -Version $Version -PackageVersion $packageVersion
$identity = Get-CooperSetupIdentity -Version $Version -InternalBuild $InternalBuild
$Version = $identity.Version
if (-not $InnoCompiler) {
    $InnoCompiler = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
    if (-not $InnoCompiler) { $InnoCompiler = Join-Path $repo 'dist/tools/inno-7/ISCC.exe' }
}
$InnoCompiler = (Resolve-Path -LiteralPath $InnoCompiler).Path
$cargo = (Get-Command cargo.exe -ErrorAction SilentlyContinue).Source
if (-not $cargo) { $cargo = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cargo/bin/cargo.exe' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$launcher = Join-Path $repo 'apps/cli/launcher/target/release/cooper.exe'
$payload = Join-Path $repo 'dist/cooper.exe'
$output = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $repo 'dist/native-setup' }
$outputFile = Join-Path $output "CooperSetup-$Version-windows-x64.exe"
$savedBuildVersion = $env:COOPER_BUILD_VERSION
$savedLauncherVersion = $env:COOPER_LAUNCHER_BUILD_VERSION
$savedLauncherChannel = $env:COOPER_LAUNCHER_BUILD_CHANNEL
$savedBuildChannel = $env:COOPER_BUILD_CHANNEL
$savedRustFlags = $env:RUSTFLAGS

function Assert-CooperNoLocalPaths([string]$File, [string[]]$Needles) {
    $text = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($File))
    foreach ($needle in $Needles) {
        if ($needle -and $text.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            throw 'A build artifact contains a local filesystem path; path remapping failed.'
        }
    }
}

$buildLock = Open-CooperSetupBuildLock -Repo $repo -Product 'native-setup'
Push-Location -LiteralPath $repo
try {
    if (Test-Path -LiteralPath $outputFile) { throw "Build already exists: $outputFile. Choose a different -OutputDirectory or remove the old file first." }
    if (-not $InternalBuild) { Assert-CooperCleanSourceWorktree -Repo $repo }
    # Rustc keeps source locations in panic/debug strings even after stripping.
    # Remap the user profile and checkout prefixes so the launcher cannot carry
    # the builder's home directory into an installer.
    $env:RUSTFLAGS = (@(
        $savedRustFlags
        "--remap-path-prefix=$env:USERPROFILE=home"
        "--remap-path-prefix=$repo=repo"
    ) | Where-Object { $_ }) -join ' '
    $env:COOPER_LAUNCHER_BUILD_VERSION = $Version
    $env:COOPER_LAUNCHER_BUILD_CHANNEL = $identity.Channel
    & $cargo build --manifest-path 'apps/cli/launcher/Cargo.toml' --locked --release
    if ($LASTEXITCODE -ne 0) { throw 'The Rust launcher build failed.' }
    $env:COOPER_BUILD_VERSION = $Version
    $env:COOPER_BUILD_CHANNEL = $identity.Channel
    & $node scripts/package.mjs
    if ($LASTEXITCODE -ne 0) { throw 'The SEA build failed.' }
    $launcherVersion = & $launcher --launcher-version
    if ($LASTEXITCODE -ne 0 -or $launcherVersion -cne $Version) { throw 'Built launcher version does not match Setup.' }
    $payloadVersion = & $payload --version
    if ($LASTEXITCODE -ne 0 -or $payloadVersion -cne $Version) { throw 'Built SEA version does not match Setup.' }

    $localPaths = @($env:USERPROFILE, $repo) | Where-Object { $_ }
    Assert-CooperNoLocalPaths -File $launcher -Needles $localPaths
    Assert-CooperNoLocalPaths -File $payload -Needles $localPaths

    $pathScript = (Get-Content -LiteralPath 'scripts/native-cli-user-path.ps1' -Raw) + "`n" + @'
$ErrorActionPreference = 'Stop'
Set-CooperUserPath -Action $env:COOPER_SETUP_PATH_ACTION -Bin $env:COOPER_SETUP_BIN
'@
    $encodedPathScript = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($pathScript))
    New-Item -ItemType Directory -Path $output -Force | Out-Null
    & $InnoCompiler /Qp "/DCooperVersion=$Version" "/DCooperInternal=$($identity.InnoInternal)" "/DLauncherPath=$launcher" "/DPayloadPath=$payload" `
        "/DSetupOutputDir=$output" "/DPathScript=$encodedPathScript" 'scripts/windows/cooper-setup.iss' | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Inno Setup could not create CooperSetup.' }
    Get-Item -LiteralPath $outputFile
} finally {
    $env:COOPER_BUILD_VERSION = $savedBuildVersion
    $env:COOPER_LAUNCHER_BUILD_VERSION = $savedLauncherVersion
    $env:COOPER_LAUNCHER_BUILD_CHANNEL = $savedLauncherChannel
    $env:COOPER_BUILD_CHANNEL = $savedBuildChannel
    if ($null -eq $savedRustFlags) {
        Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
    } else {
        $env:RUSTFLAGS = $savedRustFlags
    }
    Pop-Location
    $buildLock.Dispose()
}
