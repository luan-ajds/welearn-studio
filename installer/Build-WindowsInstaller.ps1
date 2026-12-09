[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $SourceRepository,
    [Parameter(Mandatory)] [string] $NsisCompiler,
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $GitRef = 'v0.1.0',
    [string] $ElectronArchive,
    [switch] $KeepBuild
)

$ErrorActionPreference = 'Stop'
if (![System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([System.Runtime.InteropServices.OSPlatform]::Windows) -or
    [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'Build this Windows x64 installer on a Windows x64 machine.'
}

$repository = (Resolve-Path -LiteralPath $SourceRepository).Path
$compiler = (Resolve-Path -LiteralPath $NsisCompiler).Path
$output = [IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($OutputDirectory)).FullName
$build = Join-Path $output ('build-' + [Guid]::NewGuid().ToString('N'))
$source = Join-Path $build 'source'
$payload = Join-Path $build 'program'
$appRoot = Join-Path $payload 'resources/app'

function Invoke-BuildCommand {
    param([string] $Program, [string[]] $Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE." }
}

try {
    [IO.Directory]::CreateDirectory($build) | Out-Null
    $commit = Invoke-BuildCommand 'git' @('-C', $repository, 'rev-parse', '--verify', '--end-of-options', "$GitRef^{commit}")
    $sourceZip = Join-Path $build 'repository.zip'
    Invoke-BuildCommand 'git' @('-C', $repository, 'archive', '--format=zip', "--output=$sourceZip", $commit)
    Expand-Archive -LiteralPath $sourceZip -DestinationPath $source
    Invoke-BuildCommand 'git' @('-C', $source, 'apply', (Join-Path $PSScriptRoot 'use-windows-browser.patch'))

    $manifest = Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json
    $version = $manifest.version
    $electronVersion = $manifest.devDependencies.electron
    if ($version -notmatch '^\d+\.\d+\.\d+$' -or $electronVersion -notmatch '^\d+\.\d+\.\d+$') {
        throw 'Expected numeric, pinned app and Electron versions in package.json.'
    }
    $electronFilename = "electron-v$electronVersion-win32-x64.zip"
    $electronBaseUrl = "https://github.com/electron/electron/releases/download/v$electronVersion"
    $checksums = Join-Path $build 'electron-sha256.txt'
    Invoke-WebRequest -UseBasicParsing -Uri "$electronBaseUrl/SHASUMS256.txt" -OutFile $checksums
    $checksumPattern = '^([a-fA-F0-9]{64})\s+\*?' + [regex]::Escape($electronFilename) + '$'
    $expected = @(Select-String -LiteralPath $checksums -Pattern $checksumPattern)
    if ($expected.Count -ne 1) { throw 'Expected one upstream checksum for the Electron archive.' }
    if (!$ElectronArchive) {
        $ElectronArchive = Join-Path $build $electronFilename
        Invoke-WebRequest -UseBasicParsing -Uri "$electronBaseUrl/$electronFilename" -OutFile $ElectronArchive
    }
    if ((Get-FileHash -LiteralPath $ElectronArchive -Algorithm SHA256).Hash -ine $expected[0].Matches[0].Groups[1].Value) {
        throw 'The Electron archive does not match the upstream SHA-256.'
    }
    Expand-Archive -LiteralPath $ElectronArchive -DestinationPath $payload
    Rename-Item -LiteralPath (Join-Path $payload 'electron.exe') -NewName 'WeLearn Studio.exe'
    Remove-Item -LiteralPath (Join-Path $payload 'resources/default_app.asar')

    Push-Location $source
    try {
        Invoke-BuildCommand 'npm.cmd' @('ci', '--ignore-scripts', '--no-audit', '--no-fund')
        Invoke-BuildCommand 'npm.cmd' @('test')
        Invoke-BuildCommand 'npm.cmd' @('run', 'build:renderer')
        Invoke-BuildCommand 'npm.cmd' @('prune', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
    } finally { Pop-Location }

    [IO.Directory]::CreateDirectory($appRoot) | Out-Null
    $appPaths = @(
        'LICENSE', 'engine', 'src/main', 'src/preload', 'src/shared', 'src/renderer/dist',
        'resources/verified-activity-types.json', 'node_modules/playwright', 'node_modules/playwright-core'
    )
    foreach ($path in $appPaths) {
        $destination = Join-Path $appRoot $path
        [IO.Directory]::CreateDirectory((Split-Path -Parent $destination)) | Out-Null
        Copy-Item -LiteralPath (Join-Path $source $path) -Destination $destination -Recurse
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'bootstrap.mjs') -Destination $appRoot
    $appManifest = [ordered]@{
        name = $manifest.name; productName = 'WeLearn Studio'; version = $version
        private = $true; type = 'module'; main = 'bootstrap.mjs'
    }
    [IO.File]::WriteAllText((Join-Path $appRoot 'package.json'), ($appManifest | ConvertTo-Json))

    # Remove only installed paths on uninstall. Local data and user-added files stay intact.
    $uninstallFile = Join-Path $build 'uninstall-files.nsh'
    $uninstallLines = @(
        Get-ChildItem -LiteralPath $payload -File -Recurse -Force | ForEach-Object {
            'Delete "$INSTDIR\program\{0}"' -f $_.FullName.Substring($payload.Length + 1)
        }
        Get-ChildItem -LiteralPath $payload -Directory -Recurse -Force | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object {
            'RMDir "$INSTDIR\program\{0}"' -f $_.FullName.Substring($payload.Length + 1)
        }
        'RMDir "$INSTDIR\program"'
    )
    [IO.File]::WriteAllLines($uninstallFile, $uninstallLines)
    $setupName = "WeLearn-Studio-v$version-win-x64-setup.exe"
    $builtSetup = Join-Path $build $setupName
    Invoke-BuildCommand $compiler @('/INPUTCHARSET', 'UTF8', '/V2', "/DSETUP_FILE=$builtSetup", "/DAPP_VERSION=$version", "/DPAYLOAD=$payload", "/DUNINSTALL_FILES=$uninstallFile", (Join-Path $PSScriptRoot 'setup.nsi'))

    $installerSource = Join-Path $build 'installer-source'
    [IO.Directory]::CreateDirectory($installerSource) | Out-Null
    foreach ($file in @('bootstrap.mjs', 'setup.nsi', 'Build-WindowsInstaller.ps1', 'use-windows-browser.patch', 'README.md')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $installerSource
    }
    Copy-Item -LiteralPath (Join-Path $source 'LICENSE') -Destination $installerSource
    [IO.File]::WriteAllText((Join-Path $installerSource 'APPLICATION-COMMIT.txt'), "$commit`n")
    $sourceName = "WeLearn-Studio-v$version-installer-source.zip"
    $builtSource = Join-Path $build $sourceName
    Compress-Archive -Path (Join-Path $installerSource '*') -DestinationPath $builtSource
    Move-Item -LiteralPath $builtSetup -Destination (Join-Path $output $setupName)
    Move-Item -LiteralPath $builtSource -Destination (Join-Path $output $sourceName)
    Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $output $setupName), (Join-Path $output $sourceName)
} finally {
    if (!$KeepBuild -and (Test-Path -LiteralPath $build -PathType Container)) {
        $target = Get-Item -LiteralPath $build -Force
        if ($target.Parent.FullName -ne $output -or $target.Name -notmatch '^build-[a-f0-9]{32}$' -or ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected installer build directory.'
        }
        Remove-Item -LiteralPath $target.FullName -Recurse -Force
    }
}
