// Lumi.exe - a tiny launcher: starts "pythonw server.py --app" from the folder this exe sits in,
// with no console window. server.py opens the Lumi window (or focuses the one already running).
// Rebuild with launcher\build.bat.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("Lumi")]
[assembly: AssemblyProduct("Lumi")]
[assembly: AssemblyDescription("Lumi - your local AI studio")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Program
{
    static string FindPythonw()
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string[] preferred = { "Python311", "Python312", "Python313", "Python310" };
        foreach (string v in preferred)
        {
            string p = Path.Combine(local, "Programs", "Python", v, "pythonw.exe");
            if (File.Exists(p)) return p;
        }
        string root = Path.Combine(local, "Programs", "Python");
        if (Directory.Exists(root))
            foreach (string d in Directory.GetDirectories(root))
            {
                string p = Path.Combine(d, "pythonw.exe");
                if (File.Exists(p)) return p;
            }
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);   // installed "for all users"
        foreach (string v in preferred)
        {
            string p = Path.Combine(pf, v, "pythonw.exe");
            if (File.Exists(p)) return p;
        }
        foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            try
            {
                // WindowsApps holds the Microsoft Store's stand-in, which opens the Store instead of running Python
                if (dir.IndexOf("WindowsApps", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                string p = Path.Combine(dir.Trim(), "pythonw.exe");
                if (File.Exists(p)) return p;
            }
            catch (ArgumentException) { }
        }
        string pyw = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "pyw.exe");   // the Python launcher
        return File.Exists(pyw) ? pyw : null;
    }

    [STAThread]
    static int Main()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        string server = Path.Combine(dir, "server.py");
        if (!File.Exists(server))
        {
            MessageBox.Show("server.py wasn't found next to Lumi.exe:\n" + dir + "\n\nKeep Lumi.exe inside the Lumi folder (make a shortcut to it instead of moving it).",
                "Lumi", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
        string py = FindPythonw();
        if (py == null)
        {
            MessageBox.Show("Python wasn't found, so Lumi can't start.\nInstall Python 3.11 from python.org, then open Lumi again.",
                "Lumi", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
        var psi = new ProcessStartInfo(py, "\"" + server + "\" --app")
        {
            WorkingDirectory = dir,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        Process proc;
        try { proc = Process.Start(psi); }
        catch (Exception e)
        {
            MessageBox.Show("Lumi couldn't start:\n" + e.Message, "Lumi", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        // A server that stops within a few seconds with an error failed to start (a missing file, an old Python).
        // Say so instead of leaving nothing on screen. A second Lumi that only focuses the running window ends with 0.
        if (proc != null && proc.WaitForExit(6000) && proc.ExitCode != 0)
        {
            MessageBox.Show("Lumi stopped while starting.\nOpen \"Lumi (with console).bat\" in the Lumi folder to see why, or read logs\\lumi.log.",
                "Lumi", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
        return 0;
    }
}
