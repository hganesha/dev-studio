// .NET Framework worker-side launcher. No shell, no shell expansion. The
// supervisor owns the sole job handle. Killing it closes the whole tree.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

internal static class WindowsJob {
    const uint CREATE_SUSPENDED = 4, STARTF_USESTDHANDLES = 0x100, KILL_ON_JOB_CLOSE = 0x2000;
    const uint DISABLE_MAX_PRIVILEGE = 1, SE_GROUP_INTEGRITY = 32;
    static readonly IntPtr Null = IntPtr.Zero;

    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public uint cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, xSize, ySize, xCount, yCount, fill, flags;
        public ushort show, reservedSize;
        public IntPtr reservedBytes, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }
    [StructLayout(LayoutKind.Sequential)] struct MandatoryLabel {
        public IntPtr sid;
        public uint attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct JobLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minSet, maxSet;
        public uint active;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits value, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref Startup startup, out ProcessInfo process);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessAsUser(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref Startup startup, out ProcessInfo process);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool CreateRestrictedToken(IntPtr original, uint flags, int disable, IntPtr groups, int delete, IntPtr privileges, int restrict, IntPtr sids, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool ConvertStringSidToSid(string sid, out IntPtr value);
    [DllImport("advapi32.dll")] static extern uint GetLengthSid(IntPtr sid);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref MandatoryLabel label, uint size);

    static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    static IntPtr LowToken() {
        IntPtr original, token, sid;
        Check(OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0008 | 0x0001 | 0x0080, out original));
        Check(CreateRestrictedToken(original, DISABLE_MAX_PRIVILEGE, 0, Null, 0, Null, 0, Null, out token));
        Check(ConvertStringSidToSid("S-1-16-4096", out sid));
        var label = new MandatoryLabel { sid = sid, attributes = SE_GROUP_INTEGRITY };
        Check(SetTokenInformation(token, 25, ref label, (uint)Marshal.SizeOf(label) + GetLengthSid(sid)));
        return token;
    }

    // Quote argv using the Windows CRT rules, including empty arguments and
    // runs of backslashes before quotes or the final delimiter.
    static string Quote(string value) {
        var text = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            text.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
            slashes = 0;
        }
        return text.Append('\\', slashes * 2).Append('"').ToString();
    }
    public static int Main(string[] args) {
        try {
            if (args.Length < 2 || (args[0] != "normal" && args[0] != "low")) return 125;
            var cmd = new StringBuilder(32768);
            for (int i = 1; i < args.Length; i++) {
                if (i > 1) cmd.Append(' ');
                cmd.Append(Quote(args[i]));
            }
            var startup = new Startup { cb = (uint)Marshal.SizeOf(typeof(Startup)), flags = STARTF_USESTDHANDLES,
                stdin = GetStdHandle(-10), stdout = GetStdHandle(-11), stderr = GetStdHandle(-12) };
            var job = CreateJobObject(Null, null);
            Check(job != Null);
            var limits = new JobLimits { flags = KILL_ON_JOB_CLOSE };
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)));
            ProcessInfo child;
            if (args[0] == "low") Check(CreateProcessAsUser(LowToken(), args[1], cmd, Null, Null, true, CREATE_SUSPENDED, Null, null, ref startup, out child));
            else Check(CreateProcess(args[1], cmd, Null, Null, true, CREATE_SUSPENDED, Null, null, ref startup, out child));
            try {
                Check(AssignProcessToJobObject(job, child.process));
                Check(ResumeThread(child.thread) != UInt32.MaxValue);
                Check(WaitForSingleObject(child.process, UInt32.MaxValue) == 0);
                int code;
                Check(GetExitCodeProcess(child.process, out code));
                return code;
            } catch {
                TerminateProcess(child.process, 125);
                throw;
            } finally {
                CloseHandle(job);
                CloseHandle(child.thread);
                CloseHandle(child.process);
            }
        } catch (Exception error) {
            Console.Error.WriteLine("Native worker launch refused: " + error.Message);
            return 125;
        }
    }
}
