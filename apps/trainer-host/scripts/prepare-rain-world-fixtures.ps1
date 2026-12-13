<#
.SYNOPSIS
Build and freeze the authored Rain World peer/runtime fixture prerequisites.
.DESCRIPTION
Uses an already installed Rust 1.99.0 and offline Cargo cache. Never reads a game
installation or SDK. Stdout is one JSON receipt; compiler/test output stays in
the fresh receipt directory. The caller explicitly imports receipt.environment.
Run under the repository's coordinated Cargo/process lane. No customer artifact
or compatibility claim follows from this owned-fixture prerequisite build.
.EXAMPLE
$prepared = & ./apps/trainer-host/scripts/prepare-rain-world-fixtures.ps1 | ConvertFrom-Json
foreach ($entry in $prepared.environment.PSObject.Properties) {
    [Environment]::SetEnvironmentVariable($entry.Name, $entry.Value, 'Process')
}
# Run the registered owned-fixture tests in this process environment afterwards.
#>
[CmdletBinding()]
param(
    [string]$OutputRoot,
    [string]$TargetDirectory,
    [string]$CargoExecutable,
    [string]$RustupHome,
    [string]$CargoHome,
    [Alias('Profile')][ValidateSet('debug', 'release')][string]$BuildProfile = 'debug',
    [ValidateRange(10, 3600)][int]$CommandTimeoutSeconds = 900
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows owned fixtures require Windows.' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$privateRoot = [IO.Path]::GetFullPath((Join-Path $repo '.workbench'))
if (!$OutputRoot) { $OutputRoot = Join-Path $privateRoot 'rain-world-fixtures' }
if (!$RustupHome) { $RustupHome = Join-Path $privateRoot 'rust-toolchains' }
if (!$CargoHome) { $CargoHome = Join-Path $privateRoot 'rust-cargo' }

function Assert-LocalPath([string]$Path) {
    $absolute = [IO.Path]::GetFullPath($Path)
    if ($absolute.StartsWith('\\') -or $absolute.Substring(2).Contains(':')) {
        throw 'Local ordinary paths are required.'
    }
    $ancestor = $absolute
    while ($ancestor) {
        if (Test-Path -LiteralPath $ancestor) {
            if ((Get-Item -Force -LiteralPath $ancestor).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'Redirected fixture input/output ancestor refused.'
            }
        }
        $ancestor = [IO.Path]::GetDirectoryName($ancestor)
    }
    return $absolute
}
function Assert-PrivateChild([string]$Path) {
    $absolute = Assert-LocalPath $Path
    if (!$absolute.StartsWith($privateRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Fixture outputs must be children of repository .workbench.'
    }
    return $absolute
}
$OutputRoot = Assert-PrivateChild $OutputRoot
$RustupHome = Assert-LocalPath $RustupHome
$CargoHome = Assert-LocalPath $CargoHome
if (!(Test-Path -LiteralPath (Join-Path $RustupHome 'toolchains/1.99.0-x86_64-pc-windows-msvc/bin/rustc.exe') -PathType Leaf) -or
    !(Test-Path -LiteralPath $CargoHome -PathType Container)) {
    throw 'Existing Rust 1.99.0 toolchain and offline Cargo cache required; nothing is installed.'
}
if (!$CargoExecutable) {
    $command = Get-Command cargo.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { $CargoExecutable = $command.Source }
    elseif ($env:USERPROFILE) { $CargoExecutable = Join-Path $env:USERPROFILE '.cargo/bin/cargo.exe' }
}
if (!$CargoExecutable -or !(Test-Path -LiteralPath $CargoExecutable -PathType Leaf)) {
    throw 'Existing cargo.exe launcher required.'
}
$CargoExecutable = Assert-LocalPath $CargoExecutable
$powershell = Join-Path $env:WINDIR 'System32/WindowsPowerShell/v1.0/powershell.exe'
if (!(Test-Path -LiteralPath $powershell -PathType Leaf)) { throw 'Existing Windows PowerShell required.' }

# Create suspended inside an unnamed kill-on-close Job, then resume. Every child
# compiler/test belongs to this exact invocation at birth, before it can run.
# Logs are direct file handles: no PowerShell native-stderr conversion or detached
# ReadToEnd threads. Positive completion also requires an empty Job.
if (!('Tweakloom.OwnedPeerPreparation.Native' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
namespace Tweakloom.OwnedPeerPreparation {
    public sealed class RunResult {
        public int ExitCode;
        public string[] RetiredCompilerHelpers;
    }
    public static class Native {
        [StructLayout(LayoutKind.Sequential)] struct Security { public uint Size; public IntPtr Descriptor; public int Inherit; }
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
            public uint Size; public string Reserved, Desktop, Title; public uint X,Y,XSize,YSize,XChars,YChars,Fill,Flags;
            public short Show, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error;
        }
        [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup Startup; public IntPtr Attributes; }
        [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
        [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
            public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveLimit; public UIntPtr Affinity; public uint Priority, Scheduling;
        }
        [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOps,WriteOps,OtherOps,ReadBytes,WriteBytes,OtherBytes; }
        [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit {
            public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemory,JobMemory,PeakProcessMemory,PeakJobMemory;
        }
        [StructLayout(LayoutKind.Sequential)] struct Accounting {
            public long User,Kernel,PeriodUser,PeriodKernel; public uint PageFaults,TotalProcesses,ActiveProcesses,TerminatedProcesses;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CreateDirectoryW(string path,IntPtr security);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security,string name);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref ExtendedLimit value,uint size);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out Accounting value,uint size,IntPtr returned);
        [DllImport("kernel32.dll", SetLastError=true, EntryPoint="QueryInformationJobObject")] static extern bool JobProcesses(IntPtr job,int kind,IntPtr value,uint size,IntPtr returned);
        [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool member);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool QueryFullProcessImageNameW(IntPtr process,uint flags,StringBuilder path,ref uint size);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,uint flags,ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
        [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr processSecurity,IntPtr threadSecurity,bool inherit,uint flags,IntPtr environment,string cwd,ref StartupEx startup,out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, EntryPoint="CreateFileW")]
        static extern SafeFileHandle InheritedFile(string path,uint access,uint share,ref Security security,uint disposition,uint flags,IntPtr template);
        static void Check(bool value) { if(!value) throw new Win32Exception(Marshal.GetLastWin32Error()); }
        static string Quote(string value) {
            StringBuilder result=new StringBuilder("\""); int slashes=0;
            foreach(char c in value) {
                if(c=='\\') { slashes++; continue; }
                if(c=='\"') { result.Append('\\',slashes*2+1); result.Append(c); }
                else { result.Append('\\',slashes); result.Append(c); }
                slashes=0;
            }
            result.Append('\\',slashes*2); result.Append('"'); return result.ToString();
        }
        static Accounting Counts(IntPtr job) {
            Accounting accounting; Check(QueryInformationJobObject(job,1,out accounting,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero));
            return accounting;
        }
        static bool Empty(IntPtr job) { return Counts(job).ActiveProcesses==0; }
        static HashSet<uint> Members(IntPtr job) {
            IntPtr buffer=Marshal.AllocHGlobal(8+IntPtr.Size*128);
            try {
                Check(JobProcesses(job,3,buffer,(uint)(8+IntPtr.Size*128),IntPtr.Zero));
                int assigned=Marshal.ReadInt32(buffer),count=Marshal.ReadInt32(buffer,4);
                if(count<0||count>128||assigned!=count) throw new InvalidOperationException("Incomplete owned Job inventory.");
                HashSet<uint> members=new HashSet<uint>();
                for(int index=0;index<count;index++) {
                    ulong id=unchecked((ulong)Marshal.ReadIntPtr(buffer,8+index*IntPtr.Size).ToInt64());
                    if(id==0||!members.Add(checked((uint)id))) throw new InvalidOperationException("Invalid owned Job member identity.");
                }
                return members;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        sealed class InspectedProcess : IDisposable {
            internal IntPtr Handle; internal uint Pid; internal string Image;
            public void Dispose() { if(Handle!=IntPtr.Zero) { CloseHandle(Handle); Handle=IntPtr.Zero; } }
        }
        static IntPtr OpenInspection(uint pid,out int error) {
#if FIXTURE_PREPARATION_TESTS
            if(FixturePreparationHooks.DenyInspection(pid)) { error=5; return IntPtr.Zero; }
#endif
            IntPtr process=OpenProcess(0x1000|0x00100000|0x0001,false,pid); error=Marshal.GetLastWin32Error(); return process;
        }
        static string[] RetireHelpers(IntPtr job) {
            Stopwatch elapsed=Stopwatch.StartNew();
            Accounting before=Counts(job); HashSet<uint> members=Members(job);
            if(members.Count==0||before.ActiveProcesses!=(uint)members.Count) throw new InvalidOperationException("Owned Job inventory changed before helper inspection.");
            List<InspectedProcess> held=new List<InspectedProcess>();
            try {
                foreach(uint pid in members) {
                    int error; IntPtr process=OpenInspection(pid,out error);
                    if(process==IntPtr.Zero) throw new Win32Exception(error,"Owned Job inspection failed: pid="+pid+"; outcome=open-failed.");
                    InspectedProcess inspected=new InspectedProcess { Handle=process,Pid=pid }; held.Add(inspected);
                    bool member;
                    if(!IsProcessInJob(process,job,out member)) throw new Win32Exception(Marshal.GetLastWin32Error(),"Owned Job inspection failed: pid="+pid+"; outcome=membership-query-failed.");
#if FIXTURE_PREPARATION_TESTS
                    if(FixturePreparationHooks.DenyMembership(pid)) member=false;
#endif
                    if(!member) throw new InvalidOperationException("Owned Job inspection failed: pid="+pid+"; outcome=membership-changed.");
                    StringBuilder image=new StringBuilder(32768); uint length=(uint)image.Capacity;
                    if(!QueryFullProcessImageNameW(process,0,image,ref length)) throw new Win32Exception(Marshal.GetLastWin32Error(),"Owned Job inspection failed: pid="+pid+"; outcome=image-query-failed.");
                    inspected.Image=image.ToString(); string name=Path.GetFileName(inspected.Image);
                    if(!String.Equals(name,"vctip.exe",StringComparison.OrdinalIgnoreCase)&&!String.Equals(name,"mspdbsrv.exe",StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("Owned Job inspection failed: pid="+pid+"; image="+inspected.Image+"; outcome=unknown-image.");
                }
#if FIXTURE_PREPARATION_TESTS
                FixturePreparationHooks.AfterInspection(job);
#endif
                Accounting inspectedCounts=Counts(job);
                if(inspectedCounts.TotalProcesses!=before.TotalProcesses||!members.SetEquals(Members(job)))
                    throw new InvalidOperationException("Owned Job membership changed during helper inspection.");
                List<string> retired=new List<string>();
                foreach(InspectedProcess helper in held) {
#if FIXTURE_PREPARATION_TESTS
                    FixturePreparationHooks.BeforeHelperTermination(helper.Handle,helper.Pid,helper.Image);
#endif
                    // The exact validated process object stays held through the
                    // decision, termination and join. Never kill a PID or Job here.
                    if(WaitForSingleObject(helper.Handle,0)!=0) Check(TerminateProcess(helper.Handle,2));
                    long remaining=10000-elapsed.ElapsedMilliseconds;
                    if(remaining<=0) throw new TimeoutException("Owned helper retirement deadline exceeded.");
                    Check(WaitForSingleObject(helper.Handle,(uint)remaining)==0); retired.Add(helper.Image);
                }
                long drainRemaining=10000-elapsed.ElapsedMilliseconds;
                if(drainRemaining<=0) throw new TimeoutException("Owned helper retirement deadline exceeded.");
                Drain(job,(uint)drainRemaining);
                if(Counts(job).TotalProcesses!=before.TotalProcesses) throw new InvalidOperationException("Owned Job gained a member during helper retirement.");
                return retired.ToArray();
            } finally { foreach(InspectedProcess process in held) process.Dispose(); }
        }
        static void Drain(IntPtr job,uint timeout=10000) {
            Stopwatch elapsed=Stopwatch.StartNew();
            while(!Empty(job)) {
                if(elapsed.ElapsedMilliseconds>=timeout) throw new TimeoutException("Owned prerequisite descendants did not retire.");
                Thread.Sleep(5);
            }
        }
        public static RunResult Run(string executable,string[] args,string cwd,string stdout,string stderr,uint timeout) {
            IntPtr job=CreateJobObjectW(IntPtr.Zero,null); Check(job!=IntPtr.Zero);
            ProcessInfo process=new ProcessInfo(); bool completed=false,attributesReady=false;
            IntPtr attributes=IntPtr.Zero,jobList=IntPtr.Zero,handles=IntPtr.Zero;
            try {
                ExtendedLimit limits=new ExtendedLimit(); limits.Basic.Flags=0x2000;
                Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(ExtendedLimit))));
                IntPtr bytes=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref bytes);
                if(bytes.ToInt64()<=0||bytes.ToInt64()>65536) throw new InvalidOperationException("Owned process attributes unavailable.");
                attributes=Marshal.AllocHGlobal(bytes);
                Check(InitializeProcThreadAttributeList(attributes,2,0,ref bytes)); attributesReady=true;
                jobList=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobList,job);
                // Windows 10+ birth-time custody, with no assign-after-create fallback.
                Check(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x2000d),jobList,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
                Security security=new Security { Size=(uint)Marshal.SizeOf(typeof(Security)), Inherit=1 };
                using(SafeFileHandle input=InheritedFile("NUL",0x80000000,3,ref security,3,0,IntPtr.Zero))
                using(SafeFileHandle output=InheritedFile(stdout,0x40000000,1,ref security,1,0,IntPtr.Zero))
                using(SafeFileHandle error=InheritedFile(stderr,0x40000000,1,ref security,1,0,IntPtr.Zero)) {
                    Check(!input.IsInvalid&&!output.IsInvalid&&!error.IsInvalid);
                    StringBuilder command=new StringBuilder(Quote(executable)); foreach(string arg in args) command.Append(" ").Append(Quote(arg));
                    handles=Marshal.AllocHGlobal(3*IntPtr.Size);
                    Marshal.WriteIntPtr(handles,input.DangerousGetHandle()); Marshal.WriteIntPtr(handles,IntPtr.Size,output.DangerousGetHandle()); Marshal.WriteIntPtr(handles,2*IntPtr.Size,error.DangerousGetHandle());
                    Check(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),handles,new IntPtr(3*IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
                    StartupEx startup=new StartupEx { Attributes=attributes };
                    startup.Startup=new Startup { Size=(uint)Marshal.SizeOf(typeof(StartupEx)), Flags=0x101, Show=0, Input=input.DangerousGetHandle(),Output=output.DangerousGetHandle(),Error=error.DangerousGetHandle() };
                    Check(CreateProcessW(executable,command,IntPtr.Zero,IntPtr.Zero,true,0x08080004,IntPtr.Zero,cwd,ref startup,out process));
#if FIXTURE_PREPARATION_TESTS
                    FixturePreparationHooks.AtBirth(job,process.Process,process.Pid);
#endif
                    bool member; Check(IsProcessInJob(process.Process,job,out member));
                    if(!member) throw new InvalidOperationException("Owned command was not in its birth Job.");
                    Check(ResumeThread(process.Thread)!=0xffffffff);
                    uint wait=WaitForSingleObject(process.Process,timeout);
                    if(wait!=0) throw new TimeoutException("Owned prerequisite command did not complete.");
                    uint code; Check(GetExitCodeProcess(process.Process,out code));
                    string[] retired=new string[0];
                    try { Drain(job,250); }
                    catch(TimeoutException) {
                        if(code!=0) throw;
                        // MSVC can leave its telemetry/PDB service after the
                        // actual command has exited successfully. Retire only
                        // this Job's compiler helpers, then prove the Job empty.
                        retired=RetireHelpers(job);
                    }
                    RunResult result=new RunResult { ExitCode=checked((int)code),RetiredCompilerHelpers=retired };
                    completed=true; return result;
                }
            } finally {
                try {
                    if(!completed) {
                        // A partial/changed inspection is failure, even if this
                        // whole-owned-Job failure cleanup subsequently succeeds.
                        Check(TerminateJobObject(job,2)); Drain(job);
                        if(process.Process!=IntPtr.Zero) Check(WaitForSingleObject(process.Process,5000)==0);
                    }
                } finally {
                    if(process.Thread!=IntPtr.Zero) CloseHandle(process.Thread);
                    if(process.Process!=IntPtr.Zero) CloseHandle(process.Process);
                    if(attributesReady) DeleteProcThreadAttributeList(attributes);
                    if(handles!=IntPtr.Zero) Marshal.FreeHGlobal(handles);
                    if(jobList!=IntPtr.Zero) Marshal.FreeHGlobal(jobList);
                    if(attributes!=IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                    CloseHandle(job);
                }
            }
        }
    }
}
'@
}
[IO.Directory]::CreateDirectory($OutputRoot) | Out-Null
$output = Join-Path $OutputRoot ('fixtures-' + [Guid]::NewGuid().ToString('N'))
if (![Tweakloom.OwnedPeerPreparation.Native]::CreateDirectoryW($output, [IntPtr]::Zero)) { throw 'Fresh exclusive fixture directory unavailable.' }
$directoryPin = [Tweakloom.OwnedPeerPreparation.Native]::CreateFileW($output, 0, 3, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
if ($directoryPin.IsInvalid) { $directoryPin.Dispose(); throw 'Fixture directory custody unavailable.' }
function Write-NewText([string]$Path, [string]$Text) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try { $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
    finally { $stream.Dispose() }
}
function Hash([string]$Path) { return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant() }
function Source-Pins {
    $pins = [ordered]@{}
    $files = @(Get-ChildItem -LiteralPath (Join-Path $repo 'apps/trainer-host/src') -Recurse -File -Filter '*.rs') +
        @(Get-ChildItem -LiteralPath (Join-Path $repo 'apps/trainer-host/tests') -Recurse -File -Filter '*.rs') +
        @(Get-ChildItem -LiteralPath (Join-Path $repo 'apps/rain-world-adapter/src') -File -Filter '*.cs') +
        @(Get-ChildItem -LiteralPath (Join-Path $repo 'apps/rain-world-adapter/tests') -File -Filter '*.cs')
    foreach ($file in $files | Sort-Object FullName) { $pins[$file.FullName.Substring($repo.Length + 1).Replace([IO.Path]::DirectorySeparatorChar, [char]'/')] = Hash $file.FullName }
    foreach ($name in @('apps/trainer-host/Cargo.toml','apps/trainer-host/Cargo.lock','apps/trainer-host/tests/rain_world_protocol.rs',
        'apps/trainer-host/tests/fixtures/rain-world-peer-client.rs','apps/trainer-host/tests/fixtures/rain-world-runtime-service.rs',
        'apps/rain-world-adapter/build.ps1','apps/rain-world-adapter/build-peer.ps1','apps/trainer-host/scripts/prepare-rain-world-fixtures.ps1')) {
        $pins[$name] = Hash (Join-Path $repo $name)
    }
    return $pins
}
$steps = New-Object 'Collections.Generic.List[object]'
function Invoke-Owned([string]$Label, [string]$Executable, [string[]]$Arguments) {
    $stdout = Join-Path $output ($Label + '.stdout.log')
    $stderr = Join-Path $output ($Label + '.stderr.log')
    $result = [Tweakloom.OwnedPeerPreparation.Native]::Run($Executable, $Arguments, $repo, $stdout, $stderr, [uint32]($CommandTimeoutSeconds * 1000))
    $code = $result.ExitCode
    $steps.Add([ordered]@{ name=$Label; executable=$Executable; arguments=$Arguments; exit_code=$code; retired_compiler_helpers=@($result.RetiredCompilerHelpers); stdout=$stdout; stderr=$stderr; stdout_sha256=(Hash $stdout); stderr_sha256=(Hash $stderr) })
    if ($code -ne 0) { throw ('Owned prerequisite failed: ' + $Label + '; retained logs: ' + $output) }
    return $stdout
}
$names = @('RUSTUP_HOME','RUSTUP_AUTO_INSTALL','CARGO_HOME','CARGO_TARGET_DIR','CARGO_NET_OFFLINE','TWEAKLOOM_RAIN_WORLD_GOLDEN_OUTPUT')
$saved = @{}
foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
    if (!$TargetDirectory) { $TargetDirectory = Join-Path $output 'cargo-target' }
    $TargetDirectory = Assert-PrivateChild $TargetDirectory
    if (Test-Path -LiteralPath $TargetDirectory) {
        $tag = Join-Path $TargetDirectory 'CACHEDIR.TAG'
        if (!(Test-Path -LiteralPath $tag -PathType Leaf) -or
            ![IO.File]::ReadAllText($tag).StartsWith('Signature: 8a477f597d28d172789f06886806bc55')) {
            throw 'Existing TargetDirectory must be a Cargo cache, never an immutable fixture copy.'
        }
    }
    $env:RUSTUP_HOME = $RustupHome; $env:RUSTUP_AUTO_INSTALL = '0'; $env:CARGO_HOME = $CargoHome
    $env:CARGO_TARGET_DIR = $TargetDirectory; $env:CARGO_NET_OFFLINE = 'true'
    $tools = [ordered]@{}
    foreach ($tool in @($CargoExecutable, $powershell, (Join-Path $RustupHome 'toolchains/1.99.0-x86_64-pc-windows-msvc/bin/rustc.exe'),
        (Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'))) { $tools[$tool] = Hash $tool }
    $sourcePins = Source-Pins
    Write-NewText (Join-Path $output 'source-before.json') ($sourcePins | ConvertTo-Json -Depth 8)
    $manifest = Join-Path $repo 'apps/trainer-host/Cargo.toml'
    $rustTarget = 'x86_64-pc-windows-msvc'
    $cargoArguments = @('+1.99.0','build','--offline','--locked','--manifest-path',$manifest,'--target',$rustTarget,'--features','owned-fixture')
    if ($BuildProfile -eq 'release') { $cargoArguments += '--release' }
    $binaries = @('tweakloom-rain-world-peer-client','tweakloom-rain-world-runtime-fixture','tweakloom-trainer-host','tweakloom-lua-guardian','tweakloom-profile-custodian')
    foreach ($binary in $binaries) { $cargoArguments += @('--bin', $binary) }
    Invoke-Owned 'cargo-build' $CargoExecutable $cargoArguments | Out-Null
    $golden = Join-Path $output 'golden-vectors.json'
    $env:TWEAKLOOM_RAIN_WORLD_GOLDEN_OUTPUT = $golden
    $testArguments = @('+1.99.0','test','--offline','--locked','--manifest-path',$manifest,'--target',$rustTarget,'--features','owned-fixture','--test','rain_world_protocol')
    if ($BuildProfile -eq 'release') { $testArguments += '--release' }
    $testArguments += @('canonical_vectors_are_actual_dto_values','--','--exact')
    Invoke-Owned 'cargo-golden' $CargoExecutable $testArguments | Out-Null
    if (!(Test-Path -LiteralPath $golden -PathType Leaf)) { throw 'Typed Rust golden vector output missing.' }
    $env:TWEAKLOOM_RAIN_WORLD_GOLDEN_OUTPUT = $null
    $binaryDirectory = Join-Path $output 'binaries'; [IO.Directory]::CreateDirectory($binaryDirectory) | Out-Null
    $binaryPins = [ordered]@{}
    foreach ($binary in $binaries) {
        $source = Join-Path (Join-Path (Join-Path $TargetDirectory $rustTarget) $BuildProfile) ($binary + '.exe')
        $destination = Join-Path $binaryDirectory ($binary + '.exe')
        $sourceStream = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        try {
            if ($sourceStream.Length -le 0 -or $sourceStream.Length -gt 128MB) { throw 'Bounded compiled fixture input required.' }
            $copy = [IO.File]::Open($destination, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
            try { $sourceStream.CopyTo($copy); $copy.Flush($true) } finally { $copy.Dispose() }
        } finally { $sourceStream.Dispose() }
        $binaryPins[$binary] = [ordered]@{ executable=$destination; sha256=(Hash $destination) }
    }
    $hosts = @{}
    foreach ($role in @('peer','runtime')) {
        $owner = if ($role -eq 'peer') { 'tweakloom-rain-world-peer-client' } else { 'tweakloom-rain-world-runtime-fixture' }
        $managedRoot = Join-Path $output ('managed-' + $role)
        $arguments = @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',(Join-Path $repo 'apps/rain-world-adapter/build-peer.ps1'),
            '-GoldenVectors',$golden,'-FixtureOwnerSha256',$binaryPins[$owner].sha256,'-OutputRoot',$managedRoot)
        $log = Invoke-Owned ('managed-' + $role) $powershell $arguments
        if ((Get-Item -LiteralPath $log).Length -gt 16MB) { throw 'Managed build output exceeds bounds.' }
        $line = @([IO.File]::ReadAllLines($log) | Where-Object { $_.StartsWith('Peer fixture: ') })
        if ($line.Count -ne 1) { throw 'Exact managed fixture output missing.' }
        $hostPath = Assert-PrivateChild ($line[0].Substring('Peer fixture: '.Length))
        if (!$hostPath.StartsWith($managedRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Managed host escaped its fresh output.' }
        $receiptPath = Join-Path ([IO.Path]::GetDirectoryName($hostPath)) 'peer-build.json'
        $managed = [IO.File]::ReadAllText($receiptPath) | ConvertFrom-Json
        if ($managed.fixture_owner_sha256 -cne $binaryPins[$owner].sha256 -or $managed.fixture_host_sha256 -cne (Hash $hostPath) -or
            $managed.golden_vectors_sha256 -cne (Hash $golden) -or !$managed.protocol_tests_passed -or $managed.process_tests_passed) {
            throw 'Managed fixture receipt does not bind the exact copied owner/golden/host.'
        }
        $hosts[$role] = [ordered]@{ executable=$hostPath; sha256=(Hash $hostPath); receipt=$receiptPath; receipt_sha256=(Hash $receiptPath) }
    }
    $after = Source-Pins
    if (($sourcePins | ConvertTo-Json -Compress -Depth 8) -cne ($after | ConvertTo-Json -Compress -Depth 8)) { throw 'Sources changed during prerequisite build.' }
    foreach ($tool in $tools.Keys) { if ($tools[$tool] -cne (Hash $tool)) { throw 'Prerequisite tool changed during build.' } }
    Write-NewText (Join-Path $output 'source-after.json') ($after | ConvertTo-Json -Depth 8)
    $environment = [ordered]@{
        TWEAKLOOM_RAIN_WORLD_TEST_CLIENT_EXE=$binaryPins['tweakloom-rain-world-peer-client'].executable
        TWEAKLOOM_RAIN_WORLD_TEST_PEER_EXE=$hosts.peer.executable
        TWEAKLOOM_RAIN_WORLD_TEST_RUNTIME_EXE=$binaryPins['tweakloom-rain-world-runtime-fixture'].executable
        TWEAKLOOM_RAIN_WORLD_TEST_RUNTIME_PEER_EXE=$hosts.runtime.executable
    }
    $receipt = [ordered]@{ schema=1; kind='owned-rain-world-fixture-prerequisites'; directory=$output; profile=$BuildProfile; target=$rustTarget; cargo_target_directory=$TargetDirectory; features=@('owned-fixture');
        normal_customer_support=$false; game_executed=$false; actual_peer_process_tests_run=$false; tools=$tools; sources=$sourcePins; binaries=$binaryPins; hosts=$hosts;
        golden_vectors=$golden; golden_vectors_sha256=(Hash $golden); steps=@($steps.ToArray()); environment=$environment }
    $receiptPath = Join-Path $output 'fixtures.json'
    Write-NewText $receiptPath ($receipt | ConvertTo-Json -Depth 20)
    [ordered]@{ receipt=$receiptPath; receipt_sha256=(Hash $receiptPath); environment=$environment } | ConvertTo-Json -Depth 6 -Compress
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
    $directoryPin.Dispose()
}
