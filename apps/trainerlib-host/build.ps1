param(
    [ValidateSet('x64', 'x86', 'all')][string]$Architecture = 'all',
    [string]$OutputRoot,
    [switch]$Fixtures
)
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
if (-not $OutputRoot) { $OutputRoot = Join-Path $repoRoot '.workbench/native-adapter-2026-11-17/trainerlib-host-internal' }
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
$vc = @('Community', 'Enterprise') | ForEach-Object { Join-Path $env:ProgramFiles "Microsoft Visual Studio/2022/$_/VC" } |
    Where-Object { Test-Path -LiteralPath (Join-Path $_ 'Tools/MSVC/14.37.32822') -PathType Container } |
    Select-Object -First 1
if (!$vc) { throw 'Installed Visual Studio 2022 MSVC 14.37.32822 is required.' }
$vsRoot = Join-Path $vc 'Auxiliary/Build'
$architectures = if ($Architecture -eq 'all') { @('x64', 'x86') } else { @($Architecture) }
foreach ($arch in $architectures) {
    $buildDir = Join-Path $OutputRoot $arch
    New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
    $vcvars = Join-Path $vsRoot $(if ($arch -eq 'x64') { 'vcvars64.bat' } else { 'vcvarsamd64_x86.bat' })
    if (-not (Test-Path -LiteralPath $vcvars)) { throw "Missing installed MSVC setup: $vcvars" }
    $hostExe = Join-Path $buildDir "tweakloom-trainerlib-host-$arch.exe"
    $source = Join-Path $PSScriptRoot 'host.cpp'
    $guardian = Join-Path $PSScriptRoot 'guardian.cpp'
    $injector = Join-Path $PSScriptRoot 'injector.cpp'
    $bootstrap = Join-Path $PSScriptRoot 'bootstrap.cpp'
    $bootstrapDll = Join-Path $buildDir "tweakloom-trainerlib-bootstrap-$arch.dll"
    # Paths are concrete local files, quoted for cmd. No user-supplied shell text.
    foreach ($literal in @($vcvars, $hostExe, $source, $guardian, $injector, $bootstrap, $bootstrapDll, $buildDir)) {
        if ($literal -match '["%\r\n&|<>^!]') { throw 'Build paths contain unsupported shell metacharacters.' }
    }
    $commands = @(
        "@call `"$vcvars`" -vcvars_ver=14.37 >nul",
        'if errorlevel 1 exit /b 1',
        'if not "%VCToolsVersion%"=="14.37.32822" exit /b 1',
        "cl /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc /DUNICODE /D_UNICODE /guard:cf `"$source`" `"$guardian`" `"$injector`" /Fe:`"$hostExe`" /Fo:`"$buildDir/`" /link /DYNAMICBASE /NXCOMPAT /GUARD:CF",
        'if errorlevel 1 exit /b 1',
        "cl /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc /LD /DUNICODE /D_UNICODE /guard:cf `"$bootstrap`" /Fe:`"$bootstrapDll`" /Fo:`"$buildDir/bootstrap.obj`" /link /DYNAMICBASE /NXCOMPAT /GUARD:CF",
        'if errorlevel 1 exit /b 1'
    )
    if ($Fixtures) {
        $commands += "cl /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc /LD /DUNICODE /D_UNICODE /DHANG_BOOT_ATTACH `"$bootstrap`" /Fe:`"$buildDir/hang-bootstrap.dll`" /Fo:`"$buildDir/hang-bootstrap.obj`" /link /DYNAMICBASE /NXCOMPAT"
        $commands += 'if errorlevel 1 exit /b 1'
        $readerFixture = Join-Path $PSScriptRoot 'tests/loader_reader.cpp'
        $commands += "cl /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc /DUNICODE /D_UNICODE `"$readerFixture`" /Fe:`"$buildDir/loader-reader-tests.exe`" /Fo:`"$buildDir/loader-reader-tests.obj`" /link /DYNAMICBASE /NXCOMPAT"
        $commands += 'if errorlevel 1 exit /b 1'
        $fixture = Join-Path $PSScriptRoot 'tests/fixture.cpp'
        if ($fixture -match '["%\r\n&|<>^!]') { throw 'Unsafe fixture source path.' }
        $commands += "cl /nologo /W4 /WX /O2 /MT /LD `"$fixture`" /Fe:`"$buildDir/tophat_service_$arch.dll`" /Fo:`"$buildDir/fixture.obj`" /link /DYNAMICBASE /NXCOMPAT"
        $commands += 'if errorlevel 1 exit /b 1'
        foreach ($mode in @(@('HANG_ATTACH','hang-attach'), @('HANG_DETACH','hang-detach'), @('DENY_CHILD','deny-child'), @('OUTPUT_FLOOD','output-flood'), @('DELAYED_READ','delayed-read'))) {
            $extraDefinition = if ($mode[0] -eq 'OUTPUT_FLOOD') { '/DHANG_DETACH' } else { '' }
            $commands += "cl /nologo /W4 /WX /O2 /MT /LD /D$($mode[0]) $extraDefinition `"$fixture`" /Fe:`"$buildDir/$($mode[1]).dll`" /Fo:`"$buildDir/$($mode[1]).obj`" /link /DYNAMICBASE /NXCOMPAT"
            $commands += 'if errorlevel 1 exit /b 1'
        }
        $dependencyFixture = Join-Path $PSScriptRoot 'tests/dependency.cpp'
        $commands += "cl /nologo /W4 /WX /O2 /MT /LD `"$dependencyFixture`" /Fe:`"$buildDir/delayed-dependency.dll`" /Fo:`"$buildDir/dependency.obj`" /link /DYNAMICBASE /NXCOMPAT"
        $commands += 'if errorlevel 1 exit /b 1'
        foreach ($helper in @('child','job_limit_launcher','target')) {
            $helperSource = Join-Path $PSScriptRoot "tests/$helper.cpp"
            $helperExe = if ($helper -eq 'child') { 'fixture-child.exe' } elseif ($helper -eq 'target') { 'fixture-target.exe' } else { 'job-limit-launcher.exe' }
            $commands += "cl /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc `"$helperSource`" /Fe:`"$buildDir/$helperExe`" /Fo:`"$buildDir/$helper.obj`" /link /DYNAMICBASE /NXCOMPAT"
            $commands += 'if errorlevel 1 exit /b 1'
        }
        $commands += "cl /nologo /W4 /WX /O2 /MT /LD /DMISSING_EXPORT `"$fixture`" /Fe:`"$buildDir/missing-export.dll`" /Fo:`"$buildDir/missing.obj`" /link /DYNAMICBASE /NXCOMPAT"
        $commands += 'if errorlevel 1 exit /b 1'
        $commands += "cl /nologo /W4 /WX /O2 /MT /LD /DREFUSE_LOAD `"$fixture`" /Fe:`"$buildDir/refuse-load.dll`" /Fo:`"$buildDir/refuse.obj`" /link /DYNAMICBASE /NXCOMPAT"
        $commands += 'if errorlevel 1 exit /b 1'
    }
    $batch = Join-Path $buildDir 'compile.cmd'
    [IO.File]::WriteAllLines($batch, $commands, [Text.Encoding]::ASCII)
    & $env:ComSpec /d /c "`"$batch`""
    if ($LASTEXITCODE -ne 0) { throw "MSVC $arch build failed ($LASTEXITCODE)." }
    $receipt = [ordered]@{
        schema = 2; architecture = $arch; filename = [IO.Path]::GetFileName($hostExe)
        sha256 = (Get-FileHash -LiteralPath $hostExe -Algorithm SHA256).Hash.ToLowerInvariant()
        source_sha256 = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
        compiler = 'MSVC 14.37.32822'; bootstrap_abi = 'DWORD WINAPI(void*)'
        original_native_execution = $false
        sources = [ordered]@{}
        guardian = [ordered]@{ kill_on_job_close = $true; active_process_limit = 1; child_creation_restricted = $true; output_cap_bytes = 65536; stdin_cap_bytes = 32768; eof_grace_ms = 2000; retirement_wait_ms = 2000 }
        dependency_pins = [ordered]@{ maximum_count = 8; retained_until_exit = $true; verified_before_service_load = $true; same_architecture_dlls = $true }
        target_identity = [ordered]@{ optional = $true; held_handle = $true; creation_filetime_uint64 = $true; rights = 'PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE'; retained_until_exit = $true; verified_before_service_load = $true; requires_active_nonsignaled_process = $true }
        in_process = [ordered]@{ supported = $true; bootstrap_filename = [IO.Path]::GetFileName($bootstrapDll); bootstrap_sha256 = (Get-FileHash -LiteralPath $bootstrapDll -Algorithm SHA256).Hash.ToLowerInvariant(); bootstrap_bytes = (Get-Item -LiteralPath $bootstrapDll).Length; bootstrap_max_bytes = 1048576; bootstrap_export = 'TweakloomStartService'; bootstrap_abi = 'DWORD WINAPI(void*)'; target_resident_until_game_exit = $true; reinjection_rejected = $true; remote_arguments_retained = $true; artifact_pins_retained_in_target = $true; target_never_job_member = $true; target_never_terminated = $true; remote_wait_ms = 3000; target_rights = 'PROCESS_CREATE_THREAD|PROCESS_DUP_HANDLE|PROCESS_QUERY_INFORMATION|PROCESS_QUERY_LIMITED_INFORMATION|PROCESS_VM_OPERATION|PROCESS_VM_WRITE|PROCESS_VM_READ|SYNCHRONIZE' }
    }
    foreach ($inputSource in @('host.cpp','guardian.cpp','guardian.h','injector.cpp','injector.h','internal.h','bootstrap.cpp','build.ps1')) {
        $receipt.sources[$inputSource] = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $inputSource) -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $buildDir 'receipt.json') -Encoding UTF8
    Write-Output "Built $hostExe"
}
