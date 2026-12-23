using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Windows.Forms;

// Small Windows entry point. All paths are relative to this executable;
// no Node, Python, source checkout path, registry install or junction required.
internal static class Launcher
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            string here = AppDomain.CurrentDomain.BaseDirectory;
#if OUTER_LAUNCHER
            string root = Path.Combine(here, "Tweakloom");
            string missing = "App files are incomplete. Keep Tweakloom.exe beside the extracted Tweakloom folder.";
#else
            string root = here;
            string missing = "App files are incomplete. Extract the entire ZIP and keep Tweakloom.exe beside its app folder.";
#endif
            string runtime = Path.Combine(root, "app");
            string executable = Path.Combine(runtime, "Tweakloom Workbench.exe");
            string workspace = Path.Combine(root, ".workbench");
            string[] views = { "catalog", "my-games", "maps", "my-maps", "dashboard", "downloads" };
            if (args.Length > 1 || args.Any(arg => !views.Any(view => arg == "--view=" + view)))
                throw new ArgumentException("Supported option: --view=" + string.Join("|", views));
            if (!File.Exists(executable))
                throw new FileNotFoundException(missing);
            for (DirectoryInfo directory = new DirectoryInfo(runtime); directory != null; directory = directory.Parent)
                RequireOrdinary(directory.Attributes);
            RequireOrdinary(File.GetAttributes(executable));

            // A fresh release has no workspace. Only create it next to an intact runtime.
            RequireOrdinary(Directory.CreateDirectory(workspace).Attributes);
            ProcessStartInfo start = new ProcessStartInfo(executable);
            start.UseShellExecute = false;
            start.WorkingDirectory = workspace;
            start.Arguments = "\"--workbench=" + workspace + "\"" + (args.Length == 1 ? " " + args[0] : "");
            using (Process child = Process.Start(start)) { }
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Tweakloom", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void RequireOrdinary(FileAttributes attributes)
    {
        if ((attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Extract Tweakloom into an ordinary writable folder without links or junctions.");
    }
}
