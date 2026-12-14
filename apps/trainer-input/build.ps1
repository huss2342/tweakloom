param([switch]$Fixtures, [switch]$UnitsOnly, [string]$OutputRoot)
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
if (-not $OutputRoot) { $OutputRoot = Join-Path $repoRoot '.workbench/native-adapter-2026-11-17/trainer-input-build' }
if ($OutputRoot -notmatch '^[A-Za-z]:[\\/]' -or $OutputRoot -match '^\\\\') { throw 'OutputRoot must be an absolute ordinary drive path.' }
$buildRoot = [IO.Path]::GetFullPath($OutputRoot)
if ($buildRoot.TrimEnd('\','/') -eq [IO.Path]::GetPathRoot($buildRoot).TrimEnd('\','/')) { throw 'Drive-root build output is refused.' }
$fixtureRoot = Join-Path $buildRoot 'fixtures'
$directories = @($buildRoot)
if ($Fixtures -or $UnitsOnly) { $directories += $fixtureRoot }
foreach ($directory in $directories) {
    $ancestor = $directory
    while ($ancestor) {
        if (Test-Path -LiteralPath $ancestor) {
            $item = Get-Item -LiteralPath $ancestor -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Redirected build path refused.' }
        }
        $ancestor = [IO.Path]::GetDirectoryName($ancestor)
    }
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
}
$vc = @('Community', 'Enterprise') | ForEach-Object { Join-Path $env:ProgramFiles "Microsoft Visual Studio/2022/$_/VC" } |
    Where-Object { Test-Path -LiteralPath (Join-Path $_ 'Tools/MSVC/14.37.32822') -PathType Container } |
    Select-Object -First 1
if (!$vc) { throw 'Installed Visual Studio 2022 MSVC 14.37.32822 is required.' }
$vcvars = Join-Path $vc 'Auxiliary/Build/vcvars64.bat'
if (-not (Test-Path -LiteralPath $vcvars)) { throw 'Installed pinned MSVC 14.37 is required; no installation is performed.' }
$sources = @()
if ($Fixtures -or $UnitsOnly) { $sources += Join-Path $PSScriptRoot 'tests/unit.cpp'; $sources += Join-Path $PSScriptRoot 'tests/io.cpp' }
if (-not $UnitsOnly) { $sources += Join-Path $PSScriptRoot 'input.cpp' }
if ($Fixtures) { $sources += Join-Path $PSScriptRoot 'tests/window.cpp' }
foreach ($literal in @($vcvars, $buildRoot, $fixtureRoot) + $sources) {
    if ($literal -match '["%\r\n&|<>^!]') { throw 'Unsupported shell metacharacter in concrete build path.' }
}
$commands = @("@call `"$vcvars`" -vcvars_ver=14.37 >nul", 'if errorlevel 1 exit /b 1',
    'if not "%VCToolsVersion%"=="14.37.32822" exit /b 1')
$flags = '/nologo /std:c++17 /W4 /WX /O2 /MT /EHsc /DUNICODE /D_UNICODE /guard:cf'
if ($Fixtures -or $UnitsOnly) {
    $commands += "cl $flags `"$PSScriptRoot/tests/unit.cpp`" /Fe:`"$fixtureRoot/decision-tests.exe`" /Fo:`"$fixtureRoot/unit.obj`" /link /DYNAMICBASE /NXCOMPAT /GUARD:CF"
    $commands += 'if errorlevel 1 exit /b 1'
    $commands += "cl $flags `"$PSScriptRoot/tests/io.cpp`" /Fe:`"$fixtureRoot/io-tests.exe`" /Fo:`"$fixtureRoot/io.obj`" /link /DYNAMICBASE /NXCOMPAT /GUARD:CF"
    $commands += 'if errorlevel 1 exit /b 1'
}
if (-not $UnitsOnly) {
    $commands += "cl $flags `"$PSScriptRoot/input.cpp`" /Fe:`"$buildRoot/trainer-input-x64.exe`" /Fo:`"$buildRoot/input.obj`" /link /DYNAMICBASE /NXCOMPAT /GUARD:CF user32.lib"
    $commands += 'if errorlevel 1 exit /b 1'
}
if ($Fixtures) {
    $commands += "cl $flags `"$PSScriptRoot/tests/window.cpp`" /Fe:`"$fixtureRoot/owned-window.exe`" /Fo:`"$fixtureRoot/window.obj`" /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup /DYNAMICBASE /NXCOMPAT /GUARD:CF user32.lib"
    $commands += 'if errorlevel 1 exit /b 1'
}
$batch = Join-Path $buildRoot 'compile.cmd'
[IO.File]::WriteAllLines($batch, $commands, [Text.Encoding]::ASCII)
& $env:ComSpec /d /c "`"$batch`""
if ($LASTEXITCODE -ne 0) { throw "Pinned MSVC input build failed: $LASTEXITCODE" }
if (-not $UnitsOnly) {
    $receipt = [ordered]@{
        schema = 1; architecture = 'x64'; filename = 'trainer-input-x64.exe'
        sha256 = (Get-FileHash -LiteralPath (Join-Path $buildRoot 'trainer-input-x64.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
        compiler = 'MSVC 14.37.32822'; source_owned = $true; original_native_execution = $false
        protocol = 'tweakloom-foreground-shortcuts-v1'; output_cap_bytes = 2097152
        foreground_only = $true; process_birth_pinned = $true; injected_events_accepted = $false
        sources = [ordered]@{}
    }
    foreach ($name in @('input.cpp','input_core.h','input_io.h','build.ps1')) {
        $receipt.sources[$name] = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    [IO.File]::WriteAllText((Join-Path $buildRoot 'receipt.json'), ($receipt | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
}
