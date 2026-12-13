$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'app'
$workbench = Join-Path $root '.workbench'
$launcher = Join-Path $root 'Tweakloom.exe'
$pending = Join-Path $workbench 'publication.pending.json'
$buildTools = Join-Path $workbench 'build-tools'

function Test-PlainFile($file) {
    $item = Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    return $null -ne $item -and !$item.PSIsContainer -and $item.Length -gt 0 -and
        !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
}

function Test-ReadyBuild {
    if (Test-Path -LiteralPath $pending) { return $false }
    $required = @(
        'Tweakloom.exe', 'app/Tweakloom Workbench.exe', 'app/resources/app.asar',
        'app/portable-location.json', 'app/portable-manifest.json',
        'app/maintenance/node.exe', 'app/maintenance/runtime.json',
        'app/maintenance/python/python.exe', 'app/maintenance/python/python315.dll',
        'app/maintenance/python/python315.zip', 'app/maintenance/python/python315._pth',
        'app/native/x64/receipt.json', 'app/native/x64/tweakloom-trainerlib-host-x64.exe',
        'app/native/x64/tweakloom-trainerlib-bootstrap-x64.dll',
        'app/native/x86/receipt.json', 'app/native/x86/tweakloom-trainerlib-host-x86.exe',
        'app/native/x86/tweakloom-trainerlib-bootstrap-x86.dll',
        'app/native/input/receipt.json', 'app/native/input/trainer-input-x64.exe'
    )
    foreach ($relative in $required) {
        if (!(Test-PlainFile (Join-Path $root $relative))) { return $false }
    }
    try {
        $file = Get-Item -LiteralPath (Join-Path $app 'portable-manifest.json')
        if ($file.Length -gt 256KB) { return $false }
        $manifest = [IO.File]::ReadAllText($file.FullName) | ConvertFrom-Json
        if ($manifest.schema_version -ne 1 -or $manifest.kind -cne 'unsigned-developer-viewer-portable' -or
            !$manifest.files -or $manifest.files.Count -gt 512) { return $false }
        foreach ($entry in $manifest.files) {
            if ($entry.path -isnot [string] -or $entry.path -notmatch '\A[A-Za-z0-9_./ -]+\z' -or
                $entry.path -match '(?:^|/)\.{0,2}(?:/|$)' -or $entry.path.StartsWith('/')) { return $false }
            $local = Join-Path $app $entry.path
            if (!(Test-PlainFile $local) -or (Get-Item -LiteralPath $local).Length -ne $entry.size) { return $false }
        }
    } catch { return $false }
    return $true
}

# Build progress for the person watching the console: one line when a phase
# starts, one when it ends, and a per-phase summary after any build attempt.
$buildClock = [Diagnostics.Stopwatch]::StartNew()
$buildPhases = [Collections.Generic.List[object]]::new()

function Invoke-Phase($name, [scriptblock]$work) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    Write-Host ('[{0:HH:mm:ss}] {1}...' -f (Get-Date), $name)
    $state = 'failed'
    try {
        $result = & $work
        $state = 'done'
        return $result
    } finally {
        $watch.Stop()
        $buildPhases.Add([pscustomobject]@{ Name = $name; Seconds = $watch.Elapsed.TotalSeconds; State = $state })
        Write-Host ('[{0:HH:mm:ss}] {1} {2} in {3:N1}s' -f (Get-Date), $name, $state, $watch.Elapsed.TotalSeconds)
    }
}

function Write-PhaseSummary {
    if ($buildPhases.Count -eq 0) { return }
    Write-Host 'Build phases:'
    foreach ($phase in $buildPhases) {
        Write-Host ('  {0,8:N1}s  {1}{2}' -f $phase.Seconds, $phase.Name, $(if ($phase.State -ne 'done') { " ($($phase.State))" } else { '' }))
    }
    Write-Host ('  {0,8:N1}s  total' -f $buildClock.Elapsed.TotalSeconds)
}

function Invoke-Checked($program, [string[]]$arguments, $failure) {
    & $program @arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw $failure }
}

function Get-BuildNode {
    # Same Windows x64 Node pin used by prepare_maintenance.py.
    $pin = '86FC4785327DB5F5C7558DC6156C543B433C313E813A222E088086222AB4AFA6'
    $cached = Join-Path $buildTools 'node.exe'
    $bundled = Join-Path $app 'maintenance/node.exe'
    $system = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
    foreach ($file in (@($cached) + @($system.Source) + @($bundled))) {
        if (!$file -or !(Test-PlainFile $file) -or (Get-FileHash -LiteralPath $file).Hash -cne $pin) { continue }
        if ($file -ieq $bundled) {
            # The packager replaces app/. Keep its interpreter outside that directory.
            $stage = Join-Path $buildTools ('node-' + [guid]::NewGuid() + '.exe')
            [IO.File]::Copy($bundled, $stage)
            if ((Get-FileHash -LiteralPath $stage).Hash -cne $pin) { throw 'The bundled Node.js image changed during copy.' }
            if (Test-Path -LiteralPath $cached) { throw 'Remove the invalid Node.js cache in .workbench/build-tools and retry.' }
            [IO.File]::Move($stage, $cached)
            return $cached
        }
        return $file
    }
    throw 'Install official Node.js 24.22.3 x64 with npm, then retry.'
}

function Get-BuildPython {
    $environment = Join-Path $buildTools 'python'
    $python = Join-Path $environment 'Scripts/python.exe'
    if (!(Test-PlainFile $python)) {
        $local = Join-Path $root '.venv/Scripts/python.exe'
        $system = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue
        $probe = "import platform,sys,sysconfig; sys.exit(0 if sys.version_info[:2] == (3,15) and platform.machine().upper() == 'AMD64' and not sysconfig.get_config_var('Py_GIL_DISABLED') else 1)"
        $hostPython = $null
        foreach ($candidate in (@($local) + @($system.Source))) {
            if (!$candidate -or !(Test-PlainFile $candidate)) { continue }
            & $candidate -I -S -c $probe | Out-Host
            if ($LASTEXITCODE -eq 0) {
                $hostPython = $candidate
                break
            }
        }
        if (!$hostPython) { throw 'Install Windows x64 CPython 3.15 with the GIL, then retry.' }
        Invoke-Checked $hostPython @('-I', '-m', 'venv', $environment) 'Could not create the separate build environment.'
    }
    $requirements = Join-Path $root 'tools/maintenance-requirements.txt'
    $requirementsHash = (Get-FileHash -LiteralPath $requirements).Hash
    $stamp = Join-Path $environment 'maintenance-requirements.sha256'
    if (!(Test-Path -LiteralPath $stamp -PathType Leaf) -or [IO.File]::ReadAllText($stamp) -cne $requirementsHash) {
        Invoke-Checked $python @('-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
            '-r', $requirements) 'Could not install the pinned build dependencies.'
        [IO.File]::WriteAllText($stamp, $requirementsHash)
    }
    return $python
}

function Invoke-WorkbenchBuild($rebuild) {
    Invoke-Phase 'Checking Tweakloom is closed' {
        # Reading a process image path is slow, so read it only for processes
        # named like the launcher or an executable under app/. A failed listing
        # falls back to checking every process.
        $names = $null
        try {
            $names = @{ 'Tweakloom' = $true; 'Tweakloom Workbench' = $true; 'node' = $true; 'python' = $true; 'pythonw' = $true }
            if (Test-Path -LiteralPath $app -PathType Container) {
                foreach ($image in [IO.Directory]::EnumerateFiles($app, '*.exe', [IO.SearchOption]::AllDirectories)) {
                    $names[[IO.Path]::GetFileNameWithoutExtension($image)] = $true
                }
            }
        } catch { $names = $null }
        $candidates = if ($names) { Get-Process -ErrorAction SilentlyContinue | Where-Object { $names.ContainsKey($_.ProcessName) } }
            else { Get-Process -ErrorAction SilentlyContinue }
        if ($candidates | Where-Object { $_.Path -and
            ($_.Path -ieq $launcher -or $_.Path.StartsWith($app + '\', [StringComparison]::OrdinalIgnoreCase)) }) {
            throw 'Close Tweakloom and let any library sync finish before building.'
        }
    }
    $node = Invoke-Phase 'Checking build Node.js' { Get-BuildNode }
    $python = Invoke-Phase 'Checking build Python' { Get-BuildPython }
    $env:PATH = (Split-Path -Parent $node) + ';' + (Split-Path -Parent $python) + ';' + $env:PATH
    $project = Join-Path $root 'apps/workbench'
    if (!$rebuild -and (Test-Path -LiteralPath (Join-Path $workbench 'workbench-build/latest.json') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $workbench 'workbench-build/current') -PathType Container)) {
        Write-Host 'Preparing the existing desktop package.'
        Invoke-Phase 'Preparing portable app' {
            Invoke-Checked $node @((Join-Path $project 'scripts/prepare-portable.mjs')) 'Portable preparation failed. Run build.cmd to replace the cached desktop package.'
        }
        return
    }

    # Check the installed lock and package paths before deciding whether npm ci is needed.
    # npm's lock has an empty key for the project, which Windows PowerShell cannot parse.
    $dependencyProbe = @'
const fs = require('node:fs');
const path = require('node:path');
const project = process.argv[1];
try {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(project, file), 'utf8'));
  const locked = read('package-lock.json').packages;
  const installed = read('node_modules/.package-lock.json').packages;
  const ready = Object.entries(locked).every(([name, entry]) => {
    if (!name) return true;
    const actual = installed[name];
    if (!actual) return entry.optional === true;
    return actual.version === entry.version && actual.integrity === entry.integrity &&
      fs.existsSync(path.join(project, name, 'package.json'));
  });
  process.exitCode = ready ? 0 : 1;
} catch {
  process.exitCode = 1;
}
'@
    Invoke-Phase 'Checking desktop dependencies' {
        & $node --eval $dependencyProbe $project
        if ($LASTEXITCODE -ne 0) {
            $npm = (Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
            if (!$npm) { throw 'Install npm with Node.js, then retry.' }
            $cli = Join-Path (Split-Path -Parent $npm) 'node_modules/npm/bin/npm-cli.js'
            Invoke-Checked $node @($cli, '--prefix', $project, 'ci', '--no-audit', '--no-fund') 'Could not install the locked desktop dependencies.'
        }
    }
    Write-Host 'Building Tweakloom.'
    Invoke-Phase 'Packaging and preparing app' {
        Invoke-Checked $node @((Join-Path $project 'scripts/package-windows.mjs')) 'Tweakloom build failed. Check the output above.'
    }
}

try {
    $mode = $args[0]
    $view = $null
    $rebuild = $false
    if ($mode -cnotin @('run', 'build')) { throw 'Use build.cmd to prepare the app.' }
    foreach ($argument in ($args | Select-Object -Skip 1)) {
        if ($argument -ceq '--rebuild' -and !$rebuild) { $rebuild = $true }
        elseif ($mode -eq 'run' -and !$view -and $argument -cmatch '^--view=(catalog|my-games|maps|my-maps|dashboard)$') { $view = $argument }
        else { throw "Unknown argument: $argument" }
    }
    Set-Location -LiteralPath $root
    foreach ($directory in @($root, $app, $workbench, $buildTools)) {
        $item = Get-Item -LiteralPath $directory -Force -ErrorAction SilentlyContinue
        if ($item -and (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
            throw 'Use ordinary Tweakloom application and build folders.'
        }
    }
    if ($mode -eq 'run' -and !$rebuild -and (Test-Path -LiteralPath $pending)) {
        throw 'Build publication is pending. Let it finish or run build.cmd to recover.'
    }
    if (!$rebuild -and (Test-ReadyBuild)) {
        Write-Host 'Using the existing build.'
    } else {
        [void][IO.Directory]::CreateDirectory($buildTools)
        try { $lock = [IO.File]::Open((Join-Path $buildTools 'build.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
        catch { throw 'A Tweakloom build is already running. Retry after it finishes.' }
        try {
            if ($rebuild -or !(Test-ReadyBuild)) { Invoke-WorkbenchBuild $rebuild }
            $ready = Invoke-Phase 'Verifying portable app' { Test-ReadyBuild }
            if (!$ready) { throw 'Build did not produce a complete portable app.' }
        } finally {
            $lock.Dispose()
            Write-PhaseSummary
        }
    }
    if ($mode -eq 'run') {
        [void][IO.Directory]::CreateDirectory($workbench)
        $launch = @{ FilePath = $launcher; WorkingDirectory = $root }
        if ($view) { $launch.ArgumentList = $view }
        Start-Process @launch
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
