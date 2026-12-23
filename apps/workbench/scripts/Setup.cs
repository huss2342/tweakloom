using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class Setup
{
    private const int MaxMembers = 4096;
    private const long MaxFileBytes = 1024L * 1024 * 1024;
    private const long MaxUnpackedBytes = 4 * MaxFileBytes;
    private static readonly Regex WindowsName = new Regex(@"^[A-Za-z0-9_.+ -]{1,255}\z");
    private static readonly Regex WindowsDevice = new Regex(@"^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectory(string folder, IntPtr securityAttributes);

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 0) return 1;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var window = new SetupWindow())
        {
            Application.Run(window);
            return window.Installed ? 0 : 1;
        }
    }

    internal static void Install(string destination)
    {
        if (string.IsNullOrWhiteSpace(destination) || !Regex.IsMatch(destination, @"^[A-Za-z]:[\\/]"))
            throw new IOException("Choose a full path on a local drive.");
        destination = Path.GetFullPath(destination.Trim()).TrimEnd(Path.DirectorySeparatorChar);
        var parent = new DirectoryInfo(destination).Parent;
        if (parent == null || destination.Length <= Path.GetPathRoot(destination).Length)
            throw new IOException("Choose an install folder inside a writable directory.");
        RequireDirectory(parent.FullName);
        EnsureAbsent(destination);

        using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("Tweakloom.zip"))
        {
            if (payload == null) throw new InvalidDataException("The setup archive is missing.");
            using (var digest = SHA256.Create())
            {
                var actual = BitConverter.ToString(digest.ComputeHash(payload)).Replace("-", "");
                if (!string.Equals(actual, SetupPayload.Sha256, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("The setup archive is damaged. Download the setup executable again.");
            }
            payload.Position = 0;
            using (var archive = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                CheckEntries(archive);
                Extract(archive, parent.FullName, destination);
            }
        }
    }

    private static void CheckEntries(ZipArchive archive)
    {
        if (archive.Entries.Count > MaxMembers)
            throw new InvalidDataException("The setup archive contains too many files.");
        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var folders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        foreach (var entry in archive.Entries)
        {
            string name = entry.FullName;
            string[] parts = name.Split('/');
            bool appFile = name == "Tweakloom.exe" || name == "LICENSE" ||
                name.StartsWith("app/", StringComparison.Ordinal) ||
                name.StartsWith("src/trainerctl/", StringComparison.Ordinal) ||
                name.StartsWith("tools/", StringComparison.Ordinal) ||
                name.StartsWith("apps/datapack-sync/", StringComparison.Ordinal);
            if (!appFile || name.Length > 512 || parts.Any(part =>
                !WindowsName.IsMatch(part) || part.EndsWith(" ") || part.EndsWith(".") || WindowsDevice.IsMatch(part)) ||
                !files.Add(name) || entry.Length < 0 || entry.Length > MaxFileBytes)
                throw new InvalidDataException("The setup archive contains an invalid or duplicate file.");
            total += entry.Length;
            for (int slash = name.IndexOf('/'); slash >= 0; slash = name.IndexOf('/', slash + 1))
            {
                string folder = name.Substring(0, slash);
                string existing;
                if (folders.TryGetValue(folder, out existing) && existing != folder)
                    throw new InvalidDataException("The setup archive contains conflicting folder names.");
                folders[folder] = folder;
            }
        }
        var required = new[] { "Tweakloom.exe", "app/Tweakloom Workbench.exe", "app/resources/app.asar" };
        if (files.Overlaps(folders.Keys) || required.Any(name => archive.GetEntry(name) == null) ||
            total > MaxUnpackedBytes)
            throw new InvalidDataException("The setup archive is incomplete or has an invalid file inventory.");
    }

    private static void Extract(ZipArchive archive, string parent, string destination)
    {
        string temporary = Path.Combine(parent, ".tweakloom-setup-" + Guid.NewGuid().ToString("N"));
        var files = new List<string>();
        var folderOrder = new List<string>();
        var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool published = false;
        RequireDirectory(parent);
        CreateFolder(temporary);
        folderOrder.Add(temporary);
        try
        {
            var buffer = new byte[81920];
            foreach (var entry in archive.Entries)
            {
                string[] parts = entry.FullName.Split('/');
                string folder = temporary;
                for (int index = 0; index < parts.Length - 1; index++)
                {
                    folder = Path.Combine(folder, parts[index]);
                    if (folders.Add(folder))
                    {
                        RequireDirectory(Path.GetDirectoryName(folder));
                        CreateFolder(folder);
                        folderOrder.Add(folder);
                    }
                }
                RequireDirectory(folder);
                string target = Path.Combine(folder, parts[parts.Length - 1]);
                using (var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    files.Add(target);
                    using (var input = entry.Open())
                        CopyExact(input, output, entry.Length, buffer);
                }
            }
            RequireDirectory(temporary);
            EnsureAbsent(destination);
            Directory.Move(temporary, destination);
            published = true;
        }
        finally
        {
            if (!published)
            {
                foreach (string file in files) TryRemove(file, false);
                for (int index = folderOrder.Count - 1; index >= 0; index--)
                    TryRemove(folderOrder[index], true);
            }
        }
    }

    private static void CopyExact(Stream input, Stream output, long remaining, byte[] buffer)
    {
        while (remaining > 0)
        {
            int count = input.Read(buffer, 0, (int)Math.Min(remaining, buffer.Length));
            if (count == 0) throw new InvalidDataException("The setup archive contains a truncated file.");
            output.Write(buffer, 0, count);
            remaining -= count;
        }
        if (input.ReadByte() != -1)
            throw new InvalidDataException("The setup archive does not match its recorded file size.");
    }

    private static void CreateFolder(string path)
    {
        if (!CreateDirectory(path, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static void EnsureAbsent(string path)
    {
        try { File.GetAttributes(path); }
        catch (FileNotFoundException) { return; }
        catch (DirectoryNotFoundException) { return; }
        throw new IOException("The install folder already exists. Choose a new folder.");
    }

    private static void RequireDirectory(string path)
    {
        for (DirectoryInfo folder = new DirectoryInfo(path); folder != null; folder = folder.Parent)
        {
            var attributes = File.GetAttributes(folder.FullName);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                throw new IOException("Choose a writable folder that has no links or junctions in its path.");
        }
    }

    private static void TryRemove(string path, bool isFolder)
    {
        try
        {
            RequireDirectory(Path.GetDirectoryName(path));
            var attributes = File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint);
            if (isFolder && attributes == FileAttributes.Directory) Directory.Delete(path);
            if (!isFolder && attributes == 0) File.Delete(path);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    internal static Process OpenDownloads(string destination)
    {
        destination = Path.GetFullPath(destination);
        RequireDirectory(destination);
        string launcher = Path.Combine(destination, "Tweakloom.exe");
        if ((File.GetAttributes(launcher) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new IOException("The installed launcher is not an ordinary file.");
        return Process.Start(new ProcessStartInfo(launcher, "--view=downloads")
        {
            UseShellExecute = false,
            WorkingDirectory = destination,
        });
    }
}

internal sealed class SetupWindow : Form
{
    private readonly TextBox folder = new TextBox { Dock = DockStyle.Fill };
    private readonly Button browse = new Button { Text = "Browse...", AutoSize = true };
    private readonly Button install = new Button { Text = "Install", AutoSize = true };
    private readonly Button cancel = new Button { Text = "Cancel", AutoSize = true };
    private readonly Label status = new Label { AutoSize = true, MaximumSize = new Size(520, 0) };
    private bool working;

    internal bool Installed { get; private set; }

    internal SetupWindow()
    {
        Text = "Tweakloom Setup";
        ClientSize = new Size(560, 146);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterScreen;
        MaximizeBox = false;
        MinimizeBox = false;
        AutoScaleMode = AutoScaleMode.Font;

        folder.Text = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Tweakloom");
        install.Click += InstallClicked;
        browse.Click += BrowseClicked;
        cancel.Click += delegate { Close(); };
        FormClosing += (sender, args) => { if (working) args.Cancel = true; };
        AcceptButton = install;
        CancelButton = cancel;

        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(14), ColumnCount = 2 };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var label = new Label { Text = "&Install folder", AutoSize = true };
        layout.Controls.Add(label, 0, 0);
        layout.Controls.Add(folder, 0, 1);
        layout.Controls.Add(browse, 1, 1);
        layout.Controls.Add(status, 0, 2);
        layout.SetColumnSpan(status, 2);
        var buttons = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Right, FlowDirection = FlowDirection.RightToLeft };
        buttons.Controls.Add(cancel);
        buttons.Controls.Add(install);
        layout.Controls.Add(buttons, 0, 3);
        layout.SetColumnSpan(buttons, 2);
        Controls.Add(layout);
    }

    private void BrowseClicked(object sender, EventArgs args)
    {
        using (var dialog = new FolderBrowserDialog())
        {
            dialog.Description = "Choose where to create the Tweakloom folder.";
            dialog.SelectedPath = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (dialog.ShowDialog(this) == DialogResult.OK)
                folder.Text = Path.Combine(dialog.SelectedPath, "Tweakloom");
        }
    }

    private async void InstallClicked(object sender, EventArgs args)
    {
        var destination = folder.Text.Trim();
        working = true;
        folder.Enabled = browse.Enabled = install.Enabled = cancel.Enabled = false;
        status.Text = "Installing Tweakloom...";
        try
        {
            await Task.Run(() => Setup.Install(destination));
        }
        catch (Exception error)
        {
            status.Text = error.Message;
            return;
        }
        finally
        {
            working = false;
            folder.Enabled = browse.Enabled = install.Enabled = cancel.Enabled = true;
        }
        Installed = true;
        try { using (Process child = Setup.OpenDownloads(destination)) { } }
        catch (Exception)
        {
            MessageBox.Show(this, "Installation completed. Open Tweakloom.exe in the install folder.",
                "Tweakloom Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        Close();
    }
}
