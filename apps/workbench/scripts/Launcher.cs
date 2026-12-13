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
            string missing = "App files are incomplete. Keep Tweakloom.exe beside the Tweakloom folder with its app, data and .workbench.";
#else
            string root = here;
            string missing = "App files are incomplete. Keep Tweakloom.exe, app, data and .workbench together in the same folder.";
#endif
            string executable = Path.Combine(root, "app", "Tweakloom Workbench.exe");
            string workspace = Path.Combine(root, ".workbench");
            string[] views = { "catalog", "my-games", "maps", "my-maps", "dashboard" };
            if (args.Length > 1 || args.Any(arg => !views.Any(view => arg == "--view=" + view)))
                throw new ArgumentException("Supported option: --view=catalog|my-games|maps|my-maps|dashboard");
            if (!File.Exists(executable) || !Directory.Exists(workspace))
                throw new FileNotFoundException(missing);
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
}
