using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class HikooPtyHelper
{
    private const uint CreateSuspended = 0x00000004, UnicodeEnvironment = 0x00000400;
    private const uint ExtendedStartupInfo = 0x00080000, CreateNoWindow = 0x08000000;
    private const uint UseStdHandles = 0x00000100, Synchronize = 0x00100000;
    private const uint KillOnJobClose = 0x00002000, DieOnUnhandledException = 0x00000400;
    private const uint Infinite = 0xffffffff, WaitObject = 0, WaitFailed = 0xffffffff;
    private const int ExtendedJobLimits = 9, PseudoConsoleAttribute = 0x00020016;

    [StructLayout(LayoutKind.Sequential)]
    private struct Coord
    {
        internal short Cols, Rows;
        internal Coord(int cols, int rows) { Cols = (short)cols; Rows = (short)rows; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        internal int Size;
        internal IntPtr Reserved, Desktop, Title;
        internal uint X, Y, XSize, YSize, XCount, YCount, FillAttribute, Flags;
        internal ushort ShowWindow, ReservedSize;
        internal IntPtr ReservedBytes, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        internal StartupInfo Startup;
        internal IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        internal IntPtr Process, Thread;
        internal uint ProcessId, ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        internal long ProcessTime, JobTime;
        internal uint Flags;
        internal UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        internal ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedJobLimitInfo
    {
        internal JobLimits Basic;
        internal IoCounters Io;
        internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    private static int Main(string[] args)
    {
        IntPtr error = GetStdHandle(-12);
        if (args.Length < 4) return Report(error, "!EXEC:", 87);
        bool pty = args[0] == "--pty";
        int index = pty ? 3 : 2;
        if ((!pty && args[0] != "--job") || index >= args.Length) return Report(error, "!EXEC:", 87);
        bool verbatim = args[index] == "--verbatim";
        if (verbatim) index++;
        if (index + 1 >= args.Length || args[index] != "--") return Report(error, "!EXEC:", 87);

        string program = args[++index];
        StringBuilder line = new StringBuilder(Quote(program));
        for (int i = index + 1; i < args.Length; i++) line.Append(' ').Append(verbatim ? args[i] : Quote(args[i]));

        if (!pty)
        {
            uint parentId;
            if (!UInt32.TryParse(args[1], out parentId) || parentId == 0) return Report(error, "!EXEC:", 87);
            return RunJob(parentId, program, line, error);
        }

        short cols, rows;
        if (!Int16.TryParse(args[1], out cols) || !Int16.TryParse(args[2], out rows) || cols <= 0 || rows <= 0)
            return Report(error, "!CONPTY:", 87);
        return RunPty(new Coord(cols, rows), program, line, error);
    }

    private static int RunJob(uint parentId, string program, StringBuilder line, IntPtr error)
    {
        IntPtr parent = IntPtr.Zero, job = IntPtr.Zero, child = IntPtr.Zero;
        string phase = "!EXEC:";
        try
        {
            parent = OpenParent(parentId);
            job = CreateManagedJob();
            child = StartTarget(program, line, job, IntPtr.Zero, error, ref phase);
            uint result = WaitForMultipleObjects(2, new[] { child, parent }, false, Infinite);
            if (result == WaitFailed) throw LastError();
            return result == WaitObject ? ExitCode(child) : 1;
        }
        catch (Win32Exception failure) { return Report(error, phase, failure.NativeErrorCode); }
        finally { Close(job); Close(child); Close(parent); }
    }

    private static int RunPty(Coord size, string program, StringBuilder line, IntPtr error)
    {
        IntPtr parent = IntPtr.Zero, job = IntPtr.Zero, child = IntPtr.Zero, stopped = IntPtr.Zero;
        IntPtr console = IntPtr.Zero;
        SafeFileHandle inputRead = null, inputWrite = null, outputRead = null, outputWrite = null;
        PtyPump pump = null;
        string phase = "!EXEC:";
        try
        {
            uint parentId;
            if (UInt32.TryParse(Environment.GetEnvironmentVariable("HIKOO_PTY_PARENT_PID"), out parentId))
                parent = OpenParent(parentId);
            Environment.SetEnvironmentVariable("HIKOO_PTY_PARENT_PID", null);
            job = CreateManagedJob();
            stopped = CreateEventW(IntPtr.Zero, true, false, null);
            if (stopped == IntPtr.Zero) throw LastError();

            phase = "!CONPTY:";
            if (!CreatePipe(out inputRead, out inputWrite, IntPtr.Zero, 0) ||
                !CreatePipe(out outputRead, out outputWrite, IntPtr.Zero, 0)) throw LastError();
            int result = CreatePseudoConsole(size, inputRead, outputWrite, 0, out console);
            if (result < 0)
            {
                int code = (result & unchecked((int)0xffff0000)) == unchecked((int)0x80070000) ? result & 0xffff : result;
                throw new Win32Exception(code);
            }
            pump = new PtyPump(console, inputWrite, outputRead, stopped);
            pump.StartOutput();

            child = StartTarget(program, line, job, console, error, ref phase);
            inputRead.Dispose();
            outputWrite.Dispose();
            Close(error);
            error = IntPtr.Zero;
            pump.StartInput();

            IntPtr[] handles = parent == IntPtr.Zero ? new[] { child, stopped } : new[] { child, stopped, parent };
            if (WaitForMultipleObjects((uint)handles.Length, handles, false, Infinite) == WaitFailed) throw LastError();
            pump.Shutdown(job, child);
            pump = null;
            return ExitCode(child);
        }
        catch (EntryPointNotFoundException) { return Report(error, phase, 127); }
        catch (Win32Exception failure) { return Report(error, phase, failure.NativeErrorCode); }
        finally
        {
            if (inputRead != null) inputRead.Dispose();
            if (outputWrite != null) outputWrite.Dispose();
            if (pump != null) pump.Shutdown(job, child);
            if (inputWrite != null) inputWrite.Dispose();
            if (outputRead != null) outputRead.Dispose();
            Close(job);
            Close(child);
            Close(stopped);
            Close(parent);
        }
    }

    private sealed class PtyPump
    {
        private readonly SafeFileHandle input, output;
        private readonly IntPtr stopped;
        private readonly object consoleLock = new object();
        private IntPtr console;
        private Thread draining;
        private int signal;

        internal PtyPump(IntPtr console, SafeFileHandle input, SafeFileHandle output, IntPtr stopped)
        {
            this.console = console;
            this.input = input;
            this.output = output;
            this.stopped = stopped;
        }

        internal void StartOutput()
        {
            draining = Background(() =>
            {
                IntPtr stdout = GetStdHandle(-11);
                byte[] buffer = new byte[16384];
                bool forward = true;
                while (true)
                {
                    int size = Transfer(output, buffer, 0, buffer.Length, false);
                    if (size <= 0) return;
                    if (forward) forward = TransferAll(stdout, buffer, size, true);
                }
            });
        }

        internal void StartInput()
        {
            Background(() =>
            {
                IntPtr stdin = GetStdHandle(-10);
                byte[] header = new byte[5], data = new byte[16384];
                try
                {
                    while (TransferAll(stdin, header, 1, false))
                    {
                        switch (header[0])
                        {
                            case 0:
                                if (!TransferAll(stdin, header, 4, false)) return;
                                uint remaining = (uint)(header[0] | (header[1] << 8) | (header[2] << 16) | (header[3] << 24));
                                while (remaining > 0)
                                {
                                    int count = (int)Math.Min((uint)data.Length, remaining);
                                    if (!TransferAll(stdin, data, count, false) || !TransferAll(input, data, count)) return;
                                    remaining -= (uint)count;
                                }
                                break;
                            case 1:
                                if (!TransferAll(stdin, header, 4, false)) return;
                                Coord size = new Coord(header[0] | (header[1] << 8), header[2] | (header[3] << 8));
                                lock (consoleLock)
                                {
                                    if (console != IntPtr.Zero && size.Cols > 0 && size.Rows > 0)
                                        ResizePseudoConsole(console, size);
                                }
                                break;
                            case 2:
                                if (TransferAll(stdin, header, 1, false)) signal = header[0];
                                return;
                            default: return;
                        }
                    }
                }
                finally { input.Dispose(); SetEvent(stopped); }
            });
        }

        internal void Shutdown(IntPtr job, IntPtr child)
        {
            input.Dispose();
            // Older Windows versions wait for pending output in ClosePseudoConsole.
            Thread closing = Background(() =>
            {
                lock (consoleLock)
                {
                    ClosePseudoConsole(console);
                    console = IntPtr.Zero;
                }
            });
            if (child != IntPtr.Zero && WaitForSingleObject(child, signal == 9 ? 0u : 300u) != WaitObject)
                TerminateJobObject(job, 1);
            if (!closing.Join(300)) TerminateJobObject(job, 1);
            if (draining != null) draining.Join(700);
        }
    }

    private static IntPtr OpenParent(uint id)
    {
        IntPtr parent = OpenProcess(Synchronize, false, id);
        if (parent == IntPtr.Zero) throw LastError();
        return parent;
    }

    private static IntPtr CreateManagedJob()
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw LastError();
        var info = new ExtendedJobLimitInfo { Basic = new JobLimits { Flags = KillOnJobClose | DieOnUnhandledException } };
        if (SetInformationJobObject(job, ExtendedJobLimits, ref info, Marshal.SizeOf(typeof(ExtendedJobLimitInfo)))) return job;
        Win32Exception failure = LastError();
        Close(job);
        throw failure;
    }

    private static IntPtr StartTarget(string program, StringBuilder line, IntPtr job, IntPtr console, IntPtr error, ref string phase)
    {
        bool pty = console != IntPtr.Zero;
        IntPtr attributes = IntPtr.Zero;
        var info = new StartupInfoEx();
        uint flags = CreateSuspended | UnicodeEnvironment | (pty ? ExtendedStartupInfo : CreateNoWindow);
        try
        {
            if (pty)
            {
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                attributes = Marshal.AllocHGlobal(size);
                if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw LastError();
                info.Attributes = attributes;
                if (!UpdateProcThreadAttribute(attributes, 0, (IntPtr)PseudoConsoleAttribute, console, (IntPtr)IntPtr.Size,
                    IntPtr.Zero, IntPtr.Zero)) throw LastError();
                info.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            }
            else
            {
                info.Startup.Size = Marshal.SizeOf(typeof(StartupInfo));
                info.Startup.Flags = UseStdHandles;
                info.Startup.Input = GetStdHandle(-10);
                info.Startup.Output = GetStdHandle(-11);
                info.Startup.Error = error;
                foreach (IntPtr handle in new[] { info.Startup.Input, info.Startup.Output, error })
                    if (handle != IntPtr.Zero && handle != new IntPtr(-1) && !SetHandleInformation(handle, 1, 1)) throw LastError();
            }

            ProcessInfo child;
            string application = Path.IsPathRooted(program) ? program : null;
            phase = "!EXEC:";
            if (!CreateProcessW(application, line, IntPtr.Zero, IntPtr.Zero, !pty, flags, IntPtr.Zero, null, ref info, out child))
                throw LastError();
            try
            {
                if (!AssignProcessToJobObject(job, child.Process) || ResumeThread(child.Thread) == UInt32.MaxValue)
                    throw LastError();
                return child.Process;
            }
            catch
            {
                TerminateProcess(child.Process, 1);
                Close(child.Process);
                throw;
            }
            finally { Close(child.Thread); }
        }
        finally
        {
            if (info.Attributes != IntPtr.Zero) DeleteProcThreadAttributeList(info.Attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
        }
    }

    private static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
        var text = new StringBuilder().Append('"');
        int slashes = 0;
        foreach (char ch in arg)
        {
            if (ch == '\\') { slashes++; continue; }
            text.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes).Append(ch);
            slashes = 0;
        }
        return text.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static int ExitCode(IntPtr process)
    {
        uint code;
        return WaitForSingleObject(process, 300) == WaitObject && GetExitCodeProcess(process, out code)
            ? unchecked((int)code) : 1;
    }

    private static Win32Exception LastError() { return new Win32Exception(Marshal.GetLastWin32Error()); }

    private static void Close(IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
    }

    private static Thread Background(ThreadStart work)
    {
        var thread = new Thread(work) { IsBackground = true };
        thread.Start();
        return thread;
    }

    private static int Report(IntPtr error, string prefix, int code)
    {
        byte[] bytes = Encoding.ASCII.GetBytes(prefix + code + "\n");
        if (error != IntPtr.Zero) TransferAll(error, bytes, bytes.Length, true);
        return 1;
    }

    private static bool TransferAll(IntPtr handle, byte[] bytes, int count, bool write)
    {
        int offset = 0;
        while (offset < count)
        {
            int size = Transfer(handle, bytes, offset, count - offset, write);
            if (size <= 0) return false;
            offset += size;
        }
        return true;
    }

    private static bool TransferAll(SafeFileHandle handle, byte[] bytes, int count)
    {
        bool added = false;
        try { handle.DangerousAddRef(ref added); return TransferAll(handle.DangerousGetHandle(), bytes, count, true); }
        catch (ObjectDisposedException) { return false; }
        finally { if (added) handle.DangerousRelease(); }
    }

    private static int Transfer(SafeFileHandle handle, byte[] bytes, int offset, int count, bool write)
    {
        bool added = false;
        try { handle.DangerousAddRef(ref added); return Transfer(handle.DangerousGetHandle(), bytes, offset, count, write); }
        catch (ObjectDisposedException) { return 0; }
        finally { if (added) handle.DangerousRelease(); }
    }

    private static int Transfer(IntPtr handle, byte[] bytes, int offset, int count, bool write)
    {
        GCHandle pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            IntPtr buffer = IntPtr.Add(pin.AddrOfPinnedObject(), offset);
            int size;
            bool ok = write ? WriteFile(handle, buffer, count, out size, IntPtr.Zero)
                            : ReadFile(handle, buffer, count, out size, IntPtr.Zero);
            return ok ? size : 0;
        }
        finally { pin.Free(); }
    }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetStdHandle(int number);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool ReadFile(IntPtr handle, IntPtr buffer, int size, out int read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool WriteFile(IntPtr handle, IntPtr buffer, int size, out int written, IntPtr overlapped);
    [DllImport("kernel32.dll")] private static extern int CreatePseudoConsole(Coord size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
    [DllImport("kernel32.dll")] private static extern int ResizePseudoConsole(IntPtr console, Coord size);
    [DllImport("kernel32.dll")] private static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit,
        uint flags, IntPtr environment, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedJobLimitInfo info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForMultipleObjects(uint count, [In] IntPtr[] handles, bool waitAll, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateEventW(IntPtr security, bool manualReset, bool signaled, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetEvent(IntPtr handle);
}
