<#
.SYNOPSIS
Exercise the exact embedded compiler runner using silent authored Windows children.
.DESCRIPTION
No Cargo, game, vendor helper, SDK or installed application is executed. The C#
fixture is compiled with the installed .NET compiler under the runner's owned
Job. Each actual case has a ten-second outer deadline and owns a rescue Job.
Legacy instrumentation only inserts the same private compile-time observation
and denied-inspection seams used by the fixed source; it never changes decisions.
Evidence must be a fresh ordinary directory below this checkout's .workbench.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$EvidenceDirectory,
    [string]$UtilityPath,
    [switch]$Legacy,
    [string[]]$Cases = @('birth', 'denied', 'helpers', 'unknown', 'membership', 'new-member', 'stdio', 'timeout', 'create-failure', 'file-failure')
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows is required.' }
if (!$UtilityPath) { $UtilityPath=Join-Path $PSScriptRoot '../scripts/prepare-rain-world-fixtures.ps1' }
# Windows GetFullPath removes some trailing dots/spaces. Reject the raw input
# before that normalization can hide an alias from the component guard.
foreach ($part in ($EvidenceDirectory -split '[\\/]')) {
    if ($part.EndsWith('.') -or $part.EndsWith(' ')) { throw 'Canonical evidence path components are required.' }
}
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$EvidenceDirectory = [IO.Path]::GetFullPath($EvidenceDirectory).TrimEnd([IO.Path]::DirectorySeparatorChar)
$privateRoot = [IO.Path]::GetFullPath((Join-Path $repo '.workbench'))
if (!$EvidenceDirectory.StartsWith($privateRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
    $EvidenceDirectory.StartsWith('\\') -or $EvidenceDirectory.Substring(2).Contains(':') -or
    (Test-Path -LiteralPath $EvidenceDirectory)) { throw 'Evidence must be a fresh local child of repository .workbench.' }
# Refuse redirected ancestors and Windows path aliases before creating output.
foreach ($part in $EvidenceDirectory.Substring(3).Split([IO.Path]::DirectorySeparatorChar)) {
    if ($part.EndsWith('.') -or $part.EndsWith(' ')) { throw 'Canonical evidence path components are required.' }
}
$ancestor = $EvidenceDirectory
while ($ancestor) {
    if (Test-Path -LiteralPath $ancestor) {
        $item = Get-Item -Force -LiteralPath $ancestor
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Evidence ancestors must be ordinary directories.'
        }
    }
    $ancestor = [IO.Path]::GetDirectoryName($ancestor)
}
New-Item -ItemType Directory -Path $EvidenceDirectory -ErrorAction Stop | Out-Null
$utf8 = [Text.UTF8Encoding]::new($false)
function Write-New([string]$Path, [string]$Value) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try { $bytes=$utf8.GetBytes($Value); $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) }
    finally { $stream.Dispose() }
}
function Hash([string]$Path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant() }
$text = [IO.File]::ReadAllText([IO.Path]::GetFullPath($UtilityPath))
$blocks = [regex]::Matches($text, "Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@")
if ($blocks.Count -ne 1) { throw 'Expected the exact single producer extraction block.' }
$native = $blocks[0].Groups[1].Value
$fixturePath = Join-Path $PSScriptRoot 'fixture-preparation-safety.cs'
Write-New (Join-Path $EvidenceDirectory 'utility.ps1') $text
Write-New (Join-Path $EvidenceDirectory 'native-original.cs') $native
Write-New (Join-Path $EvidenceDirectory 'fixture.cs') ([IO.File]::ReadAllText($fixturePath))

# Bootstrap compiles the runner in memory without test seams. csc and every
# case then run hidden through that exact owned runner, with bounded deadlines.
$bootstrap = $native.Replace('Tweakloom.OwnedPeerPreparation', 'Tweakloom.FixtureSafetyBootstrap')
if (!('Tweakloom.FixtureSafetyBootstrap.Native' -as [type])) { Add-Type -TypeDefinition $bootstrap }
if ($Legacy) {
    function Replace-One([string]$Old, [string]$New) {
        if (($script:native.Split(@($Old), [StringSplitOptions]::None)).Count -ne 2) { throw "Legacy seam anchor is not unique: $Old" }
        $script:native = $script:native.Replace($Old,$New)
    }
    Replace-One 'Check(AssignProcessToJobObject(job,process.Process)); assigned=true;' @'
FixturePreparationHooks.AtBirth(job,process.Process,process.Pid);
                    Check(AssignProcessToJobObject(job,process.Process)); assigned=true;
'@
    Replace-One 'IntPtr process=OpenProcess(0x1000|0x00100000,false,checked((uint)id));' @'
IntPtr process=FixturePreparationHooks.DenyInspection(checked((uint)id)) ? IntPtr.Zero : OpenProcess(0x1000|0x00100000,false,checked((uint)id));
'@
    Replace-One 'if(!member) continue;' 'if(FixturePreparationHooks.DenyMembership(checked((uint)id))) member=false; if(!member) continue;'
    Replace-One 'return images.ToArray();' 'FixturePreparationHooks.AfterInspection(job); return images.ToArray();'
    Replace-One 'Check(TerminateJobObject(job,2)); Drain(job); retired=images;' 'FixturePreparationHooks.LegacyWholeJobSuccess(); Check(TerminateJobObject(job,2)); Drain(job); retired=images;'
}
Write-New (Join-Path $EvidenceDirectory 'native-tested.cs') $native
$combined = Join-Path $EvidenceDirectory 'combined.cs'
Write-New $combined ($native + "`r`n" + [IO.File]::ReadAllText($fixturePath))
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$executable = Join-Path $EvidenceDirectory 'fixture-preparation-safety.exe'
$compile = [Tweakloom.FixtureSafetyBootstrap.Native]::Run($compiler,
    @('/nologo','/target:winexe','/define:FIXTURE_PREPARATION_TESTS',('/out:'+$executable),$combined),
    $repo,(Join-Path $EvidenceDirectory 'compile.stdout.log'),(Join-Path $EvidenceDirectory 'compile.stderr.log'),10000)
if ($compile.ExitCode -ne 0) { throw 'Fixture compilation failed; retained compiler logs.' }
foreach ($name in @('vctip.exe','mspdbsrv.exe','unknown.exe')) {
    [IO.File]::Copy($executable,(Join-Path $EvidenceDirectory $name),$false)
}
$results = @()
foreach ($case in $Cases) {
    if ($case -notin @('birth','denied','helpers','unknown','membership','new-member','stdio','timeout','create-failure','file-failure')) { throw 'Unknown case.' }
    $directory = Join-Path $EvidenceDirectory $case
    [IO.Directory]::CreateDirectory($directory) | Out-Null
    $watch=[Diagnostics.Stopwatch]::StartNew()
    try {
        $result=[Tweakloom.FixtureSafetyBootstrap.Native]::Run($executable,@('case',$case,$directory),$EvidenceDirectory,
            (Join-Path $directory 'controller.stdout.log'),(Join-Path $directory 'controller.stderr.log'),10000)
        $results += [ordered]@{ case=$case; exit_code=$result.ExitCode; elapsed_ms=$watch.ElapsedMilliseconds; proof=(Join-Path $directory 'proof.txt') }
    } catch {
        $results += [ordered]@{ case=$case; exit_code=-1; elapsed_ms=$watch.ElapsedMilliseconds; error=$_.Exception.ToString() }
    }
}
$summary=[ordered]@{ schema=1; legacy=[bool]$Legacy; utility_sha256=(Hash (Join-Path $EvidenceDirectory 'utility.ps1'));
    native_original_sha256=(Hash (Join-Path $EvidenceDirectory 'native-original.cs')); native_tested_sha256=(Hash (Join-Path $EvidenceDirectory 'native-tested.cs'));
    fixture_sha256=(Hash $fixturePath); compiler=$compiler; compiler_sha256=(Hash $compiler); executable_sha256=(Hash $executable);
    cases=$results; passed=@($results | Where-Object exit_code -eq 0).Count; failed=@($results | Where-Object exit_code -ne 0).Count }
Write-New (Join-Path $EvidenceDirectory 'results.json') ($summary | ConvertTo-Json -Depth 8)
$summary | ConvertTo-Json -Depth 8 -Compress
if ($summary.failed) { exit 1 }
