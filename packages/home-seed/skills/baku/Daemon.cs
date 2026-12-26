// ba starts this via BAKU_DAEMON_BIN, passing its normal session, socket,
// environment and log handles. Keep the supervisor's startup and idle handling.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class Daemon {
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int length; public IntPtr descriptor; public int inherit; }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, ref SecurityAttributes security);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);

    public static int Main(string[] args) {
        try { return Run(args); }
        catch (Exception error) {
            Console.Error.WriteLine("Baku launcher: " + error.Message);
            return 1;
        }
    }

    static int Run(string[] args) {
        // The CLI detaches its daemon. Give the daemon a hidden console for its
        // renderer to inherit, and a private desktop for Blender's GPU windows.
        var security = new SecurityAttributes { length = Marshal.SizeOf(typeof(SecurityAttributes)), inherit = 1 };
        var desktop = CreateDesktop("stella-baku-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, ref security);
        if (desktop == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
        try {
            var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("STELLA_BA_DAEMON")) {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            // Only daemon arguments (socket file, session id, timeout, switches),
            // never the user's script or CLI arguments. No shell interpolation.
            foreach (var arg in args) {
                if (arg.Contains("\"") || arg.EndsWith("\\")) throw new ArgumentException("Invalid daemon argument");
                start.Arguments += " \"" + arg + "\"";
            }
            using (var daemon = Process.Start(start)) {
                var stdout = daemon.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
                var stderr = daemon.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
                daemon.WaitForExit();
                System.Threading.Tasks.Task.WaitAll(stdout, stderr);
                return daemon.ExitCode;
            }
        } finally {
            CloseDesktop(desktop);
        }
    }
}
