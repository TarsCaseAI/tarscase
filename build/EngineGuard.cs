using System;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// The host and engine may exit independently. The guard owns the sole job
// handle. Windows closes it on any exit, including forced termination.
class EngineGuard {
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint length);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    static string Quote(string value) {
        var s = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            s.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
            s.Append(c);
            slashes = 0;
        }
        return s.Append('\\', 2 * slashes).Append('"').ToString();
    }
    static int Main(string[] args) {
        try {
            if (args[0] == "stamp") {
                using (var p = Process.GetProcessById(int.Parse(args[1])))
                    Console.Write(p.StartTime.ToUniversalTime().ToFileTimeUtc());
                return 0;
            }
            string name = "Local\\tarscase-engine-" + Guid.Parse(args[1]).ToString();
            if (args[0] == "probe") {
                var existing = OpenJobObject(4, false, name);
                if (existing == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? 0 : 2;
                CloseHandle(existing);
                return 1;
            }
            using (var host = Process.GetProcessById(int.Parse(args[2]))) {
                if (host.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() != args[3]) return 125;
                // Pin the original host process handle before starting any work.
                var handle = host.Handle;
                var job = CreateJobObject(IntPtr.Zero, name);
                if (job == IntPtr.Zero || Marshal.GetLastWin32Error() == 183) return 125;
                // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64), LimitFlags at byte 16.
                var limits = new byte[144];
                BitConverter.GetBytes(0x2000).CopyTo(limits,16);
                var pinned = GCHandle.Alloc(limits,GCHandleType.Pinned);
                if (!SetInformationJobObject(job,9,pinned.AddrOfPinnedObject(),144) ||
                    !AssignProcessToJobObject(job,Process.GetCurrentProcess().Handle)) return 125;
                pinned.Free();
                var watcher = new Thread(delegate() { host.WaitForExit(); Environment.Exit(125); });
                watcher.IsBackground = true;
                watcher.Start();
                if (host.HasExited) return 125;
                var start = new ProcessStartInfo(args[4], String.Join(" ",args.Skip(5).Select(Quote)));
                start.UseShellExecute = false;
                using (var engine = Process.Start(start)) {
                    engine.WaitForExit();
                    return engine.ExitCode;
                }
            }
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            return 125;
        }
    }
}
