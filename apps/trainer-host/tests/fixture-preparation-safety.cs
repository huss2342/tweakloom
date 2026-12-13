// Authored silent fixtures only. Compiled beside the exact embedded Native class.
namespace Tweakloom.OwnedPeerPreparation {
    using System.Linq;
    using System.Reflection;
    internal static class FixturePreparationHooks {
        internal static string Case, Directory;
        internal static uint ControllerPid;
        internal static bool LegacySuccess;
        internal static readonly List<string> Events = new List<string>();
        internal static readonly List<IntPtr> Helpers = new List<IntPtr>();
        internal static readonly List<uint> HelperPids = new List<uint>();
        internal static readonly List<IntPtr> Roots = new List<IntPtr>();
        internal static IntPtr SentinelRead,SentinelWrite;
        internal static bool UnlistedExcluded;
        internal static FixtureWindows.Child NewMember;
        internal static void AtBirth(IntPtr job,IntPtr process,uint pid) {
            if(Case!="owner-birth") {
                if(Case=="stdio") {
                    FixtureWindows.Check(FixtureWindows.CloseHandle(SentinelWrite)); SentinelWrite=IntPtr.Zero;
                    uint available;
                    bool peek=FixtureWindows.PeekNamedPipe(SentinelRead,IntPtr.Zero,0,IntPtr.Zero,out available,IntPtr.Zero);
                    UnlistedExcluded=!peek&&Marshal.GetLastWin32Error()==109;
                }
                IntPtr copy;
                FixtureWindows.Check(FixtureWindows.DuplicateHandle(FixtureWindows.GetCurrentProcess(),process,FixtureWindows.GetCurrentProcess(),out copy,0,false,2));
                Roots.Add(copy); return;
            }
            bool member; FixtureWindows.Check(FixtureWindows.IsProcessInJob(process,job,out member));
            IntPtr controller=FixtureWindows.OpenProcess(0x40,false,ControllerPid);
            FixtureWindows.Check(controller!=IntPtr.Zero);
            IntPtr retained;
            try { FixtureWindows.Check(FixtureWindows.DuplicateHandle(FixtureWindows.GetCurrentProcess(),process,controller,out retained,0,false,2)); }
            finally { FixtureWindows.CloseHandle(controller); }
            File.WriteAllText(Path.Combine(Directory,"birth.txt"),pid+"\n"+retained.ToInt64()+"\n"+member+"\n");
            Thread.Sleep(7000); // The controller kills the held owner at this boundary.
            throw new TimeoutException("Birth controller did not retire its owner.");
        }
        internal static bool DenyInspection(uint pid) {
            bool denied=Case=="denied" && FixtureCases.UnknownPid(Directory)==pid;
            if(denied) Events.Add("inspection-denied:"+pid); return denied;
        }
        internal static bool DenyMembership(uint pid) {
            bool denied=Case=="membership" && FixtureCases.UnknownPid(Directory)==pid;
            if(denied) Events.Add("membership-denied:"+pid); return denied;
        }
        internal static void AfterInspection(IntPtr job) {
            if(Case!="new-member" || NewMember!=null) return;
            NewMember=FixtureWindows.Start(job,Path.Combine(Path.GetDirectoryName(Directory),"unknown.exe"),
                new string[] { "sleep",Path.Combine(Directory,"new.ready") });
            Events.Add("new-member:"+NewMember.Pid);
        }
        internal static void LegacyWholeJobSuccess() { LegacySuccess=true; Events.Add("whole-job-success-cleanup"); }
        internal static void BeforeHelperTermination(IntPtr process,uint pid,string image) {
            uint actual=FixtureWindows.GetProcessId(process); FixtureCases.Assert(actual==pid,"Retained helper handle identity changed.");
            IntPtr retained;
            FixtureWindows.Check(FixtureWindows.DuplicateHandle(FixtureWindows.GetCurrentProcess(),process,FixtureWindows.GetCurrentProcess(),out retained,0,false,2));
            Helpers.Add(retained); HelperPids.Add(pid); Events.Add("exact-helper:"+pid+":"+image);
        }
    }

    internal static class FixtureWindows {
        [StructLayout(LayoutKind.Sequential)] internal struct Security { internal uint Size; internal IntPtr Descriptor; internal int Inherit; }
        [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] internal struct Startup {
            internal uint Size; internal string Reserved,Desktop,Title; internal uint X,Y,XSize,YSize,XChars,YChars,Fill,Flags;
            internal short Show,ReservedSize; internal IntPtr ReservedBytes,Input,Output,Error;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct StartupEx { internal Startup Startup; internal IntPtr Attributes; }
        [StructLayout(LayoutKind.Sequential)] internal struct ProcessInfo { internal IntPtr Process,Thread; internal uint Pid,Tid; }
        [StructLayout(LayoutKind.Sequential)] internal struct BasicLimit {
            internal long ProcessTime,JobTime; internal uint Flags; internal UIntPtr MinWorkingSet,MaxWorkingSet;
            internal uint ActiveLimit; internal UIntPtr Affinity; internal uint Priority,Scheduling;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct IoCounters { internal ulong A,B,C,D,E,F; }
        [StructLayout(LayoutKind.Sequential)] internal struct Limits { internal BasicLimit Basic; internal IoCounters Io; internal UIntPtr A,B,C,D; }
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern IntPtr CreateJobObjectW(IntPtr security,IntPtr name);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool SetInformationJobObject(IntPtr job,int kind,ref Limits limits,int size);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr bytes);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr old,IntPtr returned);
        [DllImport("kernel32.dll")] internal static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] internal static extern bool CreateProcessW(string app,StringBuilder command,IntPtr ps,IntPtr ts,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx startup,out ProcessInfo info);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] internal static extern IntPtr CreateFileW(string path,uint access,uint share,ref Security security,uint creation,uint flags,IntPtr template);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool TerminateProcess(IntPtr process,uint code);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool member);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool DuplicateHandle(IntPtr source,IntPtr handle,IntPtr target,out IntPtr copy,uint access,bool inherit,uint options);
        [DllImport("kernel32.dll")] internal static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern uint GetProcessId(IntPtr process);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool GetExitCodeProcess(IntPtr process,out uint code);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool CreatePipe(out IntPtr read,out IntPtr write,ref Security security,uint size);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
        [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool PeekNamedPipe(IntPtr pipe,IntPtr buffer,uint size,IntPtr read,out uint available,IntPtr remaining);
        internal static void Check(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
        internal static string Quote(string arg) {
            StringBuilder b=new StringBuilder("\""); int n=0;
            foreach(char c in arg) { if(c=='\\') { n++; continue; } b.Append('\\',c=='"'?2*n+1:n); b.Append(c); n=0; }
            return b.Append('\\',2*n).Append('"').ToString();
        }
        internal sealed class Child : IDisposable {
            internal IntPtr Handle; internal uint Pid;
            public void Dispose() { if(Handle!=IntPtr.Zero) { if(WaitForSingleObject(Handle,0)!=0) { Check(TerminateProcess(Handle,95)); Check(WaitForSingleObject(Handle,2000)==0); } CloseHandle(Handle); Handle=IntPtr.Zero; } }
        }
        internal static IntPtr Job() {
            IntPtr job=CreateJobObjectW(IntPtr.Zero,IntPtr.Zero); Check(job!=IntPtr.Zero);
            Limits limits=new Limits(); limits.Basic.Flags=0x2000;
            if(!SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(typeof(Limits)))) { CloseHandle(job); Check(false); }
            return job;
        }
        // Rescue ownership is atomic too. It never lends the owned Job handle.
        internal static Child Start(IntPtr job,string executable,string[] args) {
            IntPtr list=IntPtr.Zero,jobs=IntPtr.Zero,handles=IntPtr.Zero,input=IntPtr.Zero,output=IntPtr.Zero; bool ready=false;
            ProcessInfo info=new ProcessInfo();
            try {
                int attributes=job==IntPtr.Zero?1:2;
                IntPtr bytes=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,attributes,0,ref bytes);
                Check(bytes.ToInt64()>0&&bytes.ToInt64()<65536); list=Marshal.AllocHGlobal(bytes);
                Check(InitializeProcThreadAttributeList(list,attributes,0,ref bytes)); ready=true;
                if(job!=IntPtr.Zero) {
                    jobs=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs,job);
                    Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x2000d),jobs,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
                }
                Security security=new Security { Size=(uint)Marshal.SizeOf(typeof(Security)),Inherit=1 };
                input=CreateFileW("NUL",0x80000000,3,ref security,3,0,IntPtr.Zero);
                output=CreateFileW("NUL",0x40000000,3,ref security,3,0,IntPtr.Zero);
                Check(input!=new IntPtr(-1)&&output!=new IntPtr(-1));
                handles=Marshal.AllocHGlobal(2*IntPtr.Size); Marshal.WriteIntPtr(handles,input); Marshal.WriteIntPtr(handles,IntPtr.Size,output);
                Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x20002),handles,new IntPtr(2*IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
                StartupEx startup=new StartupEx(); startup.Startup.Size=(uint)Marshal.SizeOf(typeof(StartupEx)); startup.Startup.Flags=0x101;
                startup.Startup.Input=input; startup.Startup.Output=output; startup.Startup.Error=output; startup.Attributes=list;
                StringBuilder command=new StringBuilder(Quote(executable)); foreach(string arg in args) command.Append(' ').Append(Quote(arg));
                Check(CreateProcessW(executable,command,IntPtr.Zero,IntPtr.Zero,true,0x08080004,IntPtr.Zero,Path.GetDirectoryName(executable),ref startup,out info));
                Check(ResumeThread(info.Thread)!=0xffffffff);
                Child child=new Child { Handle=info.Process,Pid=info.Pid }; info.Process=IntPtr.Zero; return child;
            } finally {
                if(info.Process!=IntPtr.Zero) { TerminateProcess(info.Process,96); WaitForSingleObject(info.Process,2000); CloseHandle(info.Process); }
                if(info.Thread!=IntPtr.Zero) CloseHandle(info.Thread);
                if(ready) DeleteProcThreadAttributeList(list);
                foreach(IntPtr p in new IntPtr[] { handles,jobs,list }) if(p!=IntPtr.Zero) Marshal.FreeHGlobal(p);
                if(input!=IntPtr.Zero&&input!=new IntPtr(-1)) CloseHandle(input);
                if(output!=IntPtr.Zero&&output!=new IntPtr(-1)) CloseHandle(output);
            }
        }
    }

    internal static class FixtureCases {
        static readonly byte[] OutBytes=new byte[] { 0,255,13,10,65,128 };
        static readonly byte[] ErrBytes=new byte[] { 254,0,66,13,10,129 };
        internal static void Assert(bool value,string message) { if(!value) throw new InvalidOperationException(message); }
        internal static uint UnknownPid(string directory) {
            string file=Path.Combine(directory,"unknown.ready"); return File.Exists(file)?UInt32.Parse(File.ReadAllText(file)):0;
        }
        static void AwaitFile(string file) {
            Stopwatch watch=Stopwatch.StartNew(); while(!File.Exists(file)&&watch.ElapsedMilliseconds<2500) Thread.Sleep(5);
            Assert(File.Exists(file),"Authored child checkpoint was not reached: "+file);
        }
        static string Exe { get { return Assembly.GetExecutingAssembly().Location; } }
        static string Parent(string directory) { return Path.GetDirectoryName(directory); }
        static uint[] Spawned(string directory) {
            return File.ReadAllLines(Path.Combine(directory,"spawned.txt")).Select(s=>UInt32.Parse(s)).ToArray();
        }
        static int Spawn(string directory,string kind,uint controllerPid) {
            List<uint> pids=new List<uint>(); List<string> handles=new List<string>();
            IntPtr controller=FixtureWindows.OpenProcess(0x40,false,controllerPid); FixtureWindows.Check(controller!=IntPtr.Zero);
            try {
                foreach(string name in kind=="mixed"?new string[] { "vctip.exe","unknown.exe" }:new string[] { "vctip.exe","mspdbsrv.exe" }) {
                    string ready=Path.Combine(directory,name=="unknown.exe"?"unknown.ready":name+".ready");
                    using(FixtureWindows.Child child=FixtureWindows.Start(IntPtr.Zero,Path.Combine(Parent(directory),name),new string[] { "sleep",ready })) {
                        pids.Add(child.Pid); AwaitFile(ready); IntPtr retained;
                        FixtureWindows.Check(FixtureWindows.DuplicateHandle(FixtureWindows.GetCurrentProcess(),child.Handle,controller,out retained,0,false,2));
                        handles.Add(child.Pid+"|"+retained.ToInt64()+"|"+name+"|"+(FixtureWindows.WaitForSingleObject(child.Handle,0)==258));
                        FixtureWindows.CloseHandle(child.Handle); child.Handle=IntPtr.Zero;
                    }
                }
                File.WriteAllLines(Path.Combine(directory,"spawned.txt"),pids.Select(p=>p.ToString()).ToArray());
                File.WriteAllLines(Path.Combine(directory,"spawned-handles.txt"),handles.ToArray()); return 0;
            } finally { FixtureWindows.CloseHandle(controller); }
        }
        static void Birth(string directory,List<string> proof) {
            IntPtr rescue=FixtureWindows.Job(),held=IntPtr.Zero;
            try {
                using(FixtureWindows.Child owner=FixtureWindows.Start(rescue,Exe,new string[] { "owner-birth",directory,Process.GetCurrentProcess().Id.ToString() })) {
                    string marker=Path.Combine(directory,"birth.txt"); AwaitFile(marker); string[] fields=File.ReadAllLines(marker);
                    held=new IntPtr(Int64.Parse(fields[1])); uint pid=UInt32.Parse(fields[0]); bool member=Boolean.Parse(fields[2]);
                    Assert(FixtureWindows.GetProcessId(held)==pid,"Duplicated child handle does not match birth.");
                    bool alive=FixtureWindows.WaitForSingleObject(held,0)==258;
                    proof.Add("birth-child="+pid+";member-at-create-return="+member+";held-child-alive="+alive);
                    FixtureWindows.Check(FixtureWindows.TerminateProcess(owner.Handle,97));
                    FixtureWindows.Check(FixtureWindows.WaitForSingleObject(owner.Handle,1500)==0);
                    bool retired=FixtureWindows.WaitForSingleObject(held,1000)==0;
                    proof.Add("owner-held-exit=true;child-signaled-after-owner-death="+retired);
                    Assert(member&&alive&&retired,"Child was not in its owner's Job at birth and retired by owner death.");
                }
            } finally {
                if(held!=IntPtr.Zero) { if(FixtureWindows.WaitForSingleObject(held,0)!=0) { FixtureWindows.Check(FixtureWindows.TerminateProcess(held,98)); FixtureWindows.Check(FixtureWindows.WaitForSingleObject(held,1000)==0); proof.Add("RED-rescue-exact-child-handle=true"); } FixtureWindows.CloseHandle(held); }
                FixtureWindows.CloseHandle(rescue);
            }
        }
        static void Helpers(string directory,string test,List<string> proof) {
            IntPtr rescue=FixtureWindows.Job(); List<IntPtr> children=new List<IntPtr>();
            try {
                using(FixtureWindows.Child outsider=FixtureWindows.Start(rescue,Path.Combine(Parent(directory),"vctip.exe"),new string[] { "sleep",Path.Combine(directory,"outsider.ready") })) {
                    AwaitFile(Path.Combine(directory,"outsider.ready"));
                    RunResult result=null; Exception failure=null;
                    try { result=Native.Run(Exe,new string[] { "spawn",directory,(test=="denied"||test=="unknown"||test=="membership")?"mixed":"helpers",Process.GetCurrentProcess().Id.ToString() },Parent(directory),Path.Combine(directory,"command.out"),Path.Combine(directory,"command.err"),3000); }
                    catch(Exception e) { failure=e; }
                    bool outsiderAlive=FixtureWindows.WaitForSingleObject(outsider.Handle,0)==258;
                    proof.Add("success-result="+(result!=null)+";legacy-whole-job-success="+FixturePreparationHooks.LegacySuccess+";outside-same-name-alive="+outsiderAlive);
                    if(failure!=null) proof.Add("failure="+failure.GetType().Name+":"+failure.Message);
                    proof.AddRange(FixturePreparationHooks.Events);
                    foreach(string row in File.ReadAllLines(Path.Combine(directory,"spawned-handles.txt"))) {
                        string[] fields=row.Split('|'); IntPtr handle=new IntPtr(Int64.Parse(fields[1])); children.Add(handle);
                        bool joined=FixtureWindows.WaitForSingleObject(handle,1000)==0;
                        proof.Add("authored-child="+fields[0]+":"+fields[2]+";held-alive-before-root-exit="+fields[3]+";held-joined="+joined);
                        Assert(FixtureWindows.GetProcessId(handle)==UInt32.Parse(fields[0])&&joined,"Owned child handle did not retire.");
                    }
                    Assert(outsiderAlive,"Cleanup affected the separately owned same-name authored helper.");
                    if(test=="helpers") {
                        Assert(result!=null&&result.ExitCode==0,"Helper-only command did not complete.");
                        Assert(result.RetiredCompilerHelpers.Length==2,"Exact helper paths are missing.");
                        Assert(!FixturePreparationHooks.LegacySuccess&&FixturePreparationHooks.Helpers.Count==2,"Success did not use two retained exact handles.");
                        uint[] spawned=Spawned(directory); Assert(spawned.OrderBy(p=>p).SequenceEqual(FixturePreparationHooks.HelperPids.OrderBy(p=>p)),"Cleanup handles do not match the authored children.");
                        foreach(IntPtr helper in FixturePreparationHooks.Helpers) Assert(FixtureWindows.WaitForSingleObject(helper,0)==0,"Retained helper was not joined.");
                        proof.Add("retained-helper-handles-signaled=true;returned-paths="+String.Join(";",result.RetiredCompilerHelpers));
                    } else Assert(result==null&&failure!=null,"Incomplete, unknown or changed inventory produced a success result.");
                    if(FixturePreparationHooks.NewMember!=null) Assert(FixtureWindows.WaitForSingleObject(FixturePreparationHooks.NewMember.Handle,0)==0,"New Job member survived failed cleanup.");
                }
            } finally {
                foreach(IntPtr child in children) { if(FixtureWindows.WaitForSingleObject(child,1000)!=0) { FixtureWindows.Check(FixtureWindows.TerminateProcess(child,99)); FixtureWindows.WaitForSingleObject(child,1000); } FixtureWindows.CloseHandle(child); }
                FixtureWindows.CloseHandle(rescue);
            }
        }
        static void Stdio(string directory,List<string> proof) {
            FixtureWindows.Security security=new FixtureWindows.Security { Size=(uint)Marshal.SizeOf(typeof(FixtureWindows.Security)),Inherit=1 };
            FixtureWindows.Check(FixtureWindows.CreatePipe(out FixturePreparationHooks.SentinelRead,out FixturePreparationHooks.SentinelWrite,ref security,0));
            FixtureWindows.Check(FixtureWindows.SetHandleInformation(FixturePreparationHooks.SentinelRead,1,0));
            string old=Environment.GetEnvironmentVariable("TWEAKLOOM_FICTIONAL_RUNNER_TEST");
            try {
                Environment.SetEnvironmentVariable("TWEAKLOOM_FICTIONAL_RUNNER_TEST","fictional-\u03bb-value");
                RunResult result=Native.Run(Exe,new string[] { "stdio","", "space value", "quote\"value", "tail\\", "\u03bb\nline" },Parent(directory),Path.Combine(directory,"command.out"),Path.Combine(directory,"command.err"),3000);
                Assert(result.ExitCode==37&&result.RetiredCompilerHelpers.Length==0,"Actual held exit code changed.");
                Assert(File.ReadAllBytes(Path.Combine(directory,"command.out")).SequenceEqual(OutBytes),"Binary stdout changed.");
                Assert(File.ReadAllBytes(Path.Combine(directory,"command.err")).SequenceEqual(ErrBytes),"Binary stderr changed.");
                Assert(FixturePreparationHooks.UnlistedExcluded,"Unlisted inheritable pipe writer reached the suspended child.");
                proof.Add("argv-env-exact=true;stdin-NUL-EOF=true;unlisted-inheritable-pipe-EOF-at-birth=true;binary-stdio-exact=true;held-root-exit=37");
            } finally {
                Environment.SetEnvironmentVariable("TWEAKLOOM_FICTIONAL_RUNNER_TEST",old);
                if(FixturePreparationHooks.SentinelWrite!=IntPtr.Zero) FixtureWindows.CloseHandle(FixturePreparationHooks.SentinelWrite);
                FixtureWindows.CloseHandle(FixturePreparationHooks.SentinelRead);
            }
        }
        static void Failure(string directory,string test,List<string> proof) {
            string executable=test=="create-failure"?Path.Combine(directory,"missing.exe"):Exe;
            string output=test=="file-failure"?Path.Combine(directory,"absent","out"):Path.Combine(directory,"command.out");
            if(test!="timeout") {
                try { Native.Run(executable,new string[0],Parent(directory),output+".warm",Path.Combine(directory,"warm.err"),400); }
                catch(Win32Exception) { }
            }
            int before; using(Process current=Process.GetCurrentProcess()) before=current.HandleCount;
            for(int i=0;i<(test=="timeout"?1:8);i++) {
                bool failed=false;
                try { Native.Run(executable,new string[] { "sleep",Path.Combine(directory,"timeout.ready") },Parent(directory),output+"."+i,Path.Combine(directory,"command.err."+i),400); }
                catch(Exception e) { failed=true; proof.Add(e.GetType().Name+":"+e.Message); }
                Assert(failed,"Failure path returned a result.");
            }
            if(test=="timeout") { AwaitFile(Path.Combine(directory,"timeout.ready")); uint pid=UInt32.Parse(File.ReadAllText(Path.Combine(directory,"timeout.ready"))); proof.Add("timeout-child="+pid+";no-success-result=true"); }
            int after; using(Process current=Process.GetCurrentProcess()) after=current.HandleCount;
            proof.Add("handles-before="+before+";handles-after="+after);
            Assert(after<=before+3,"Constructor/file failure leaked handles across eight calls.");
        }
        static int Main(string[] args) {
            if(args.Length==0) return 110;
            if(args[0]=="sleep") { File.WriteAllText(args[1],Process.GetCurrentProcess().Id.ToString()); Thread.Sleep(6000); return 0; }
            if(args[0]=="spawn") return Spawn(args[1],args[2],UInt32.Parse(args[3]));
            if(args[0]=="stdio") {
                if(!args.Skip(1).SequenceEqual(new string[] { "", "space value","quote\"value","tail\\","\u03bb\nline" }) ||
                    Environment.GetEnvironmentVariable("TWEAKLOOM_FICTIONAL_RUNNER_TEST")!="fictional-\u03bb-value" ||
                    Console.OpenStandardInput().ReadByte()!=-1) return 111;
                using(Stream stream=Console.OpenStandardOutput()) stream.Write(OutBytes,0,OutBytes.Length);
                using(Stream stream=Console.OpenStandardError()) stream.Write(ErrBytes,0,ErrBytes.Length);
                return 37;
            }
            if(args[0]=="owner-birth") {
                FixturePreparationHooks.Case="owner-birth"; FixturePreparationHooks.Directory=args[1]; FixturePreparationHooks.ControllerPid=UInt32.Parse(args[2]);
                Native.Run(Exe,new string[] { "sleep",Path.Combine(args[1],"never-resumed.ready") },Parent(args[1]),Path.Combine(args[1],"owner.out"),Path.Combine(args[1],"owner.err"),3000); return 112;
            }
            if(args[0]!="case") return 113;
            string test=args[1],directory=args[2]; FixturePreparationHooks.Case=test; FixturePreparationHooks.Directory=directory;
            List<string> proof=new List<string>(); int exit=0;
            try {
                if(test=="birth") Birth(directory,proof);
                else if(test=="stdio") Stdio(directory,proof);
                else if(test=="timeout"||test=="create-failure"||test=="file-failure") Failure(directory,test,proof);
                else Helpers(directory,test,proof);
                foreach(IntPtr root in FixturePreparationHooks.Roots) {
                    Assert(FixtureWindows.WaitForSingleObject(root,0)==0,"Actual held root did not exit."); uint code;
                    FixtureWindows.Check(FixtureWindows.GetExitCodeProcess(root,out code)); proof.Add("held-root="+FixtureWindows.GetProcessId(root)+";signaled=true;actual-exit="+code);
                }
                proof.Add("PASS");
            } catch(Exception e) { proof.Add("FAIL:"+e); exit=1; }
            finally {
                if(FixturePreparationHooks.NewMember!=null) FixturePreparationHooks.NewMember.Dispose();
                foreach(IntPtr helper in FixturePreparationHooks.Helpers) FixtureWindows.CloseHandle(helper);
                foreach(IntPtr root in FixturePreparationHooks.Roots) FixtureWindows.CloseHandle(root);
                File.WriteAllLines(Path.Combine(directory,"proof.txt"),proof.ToArray());
            }
            return exit;
        }
    }
}
