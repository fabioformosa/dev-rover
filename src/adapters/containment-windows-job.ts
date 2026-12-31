import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Small C# program owning a Windows Job Object for one unit. Every process created by a job member
 * joins the job, so descendants remain owned even after intermediate processes exit. The job has
 * KILL_ON_JOB_CLOSE: if this helper dies hard the OS terminates the whole unit. On timeout, abort,
 * normal exit or owner death the helper calls TerminateJobObject and verifies the job's
 * ActiveProcesses reached zero before reporting the result.
 */
const WINDOWS_JOB_HELPER_SOURCE = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

class ContainmentJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, out uint returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  const int JobObjectBasicAccountingInformation = 1;
  const int JobObjectExtendedLimitInformation = 9;
  const uint JobObjectLimitKillOnJobClose = 0x2000;
  const uint CreateSuspended = 0x00000004;
  const uint CreateUnicodeEnvironment = 0x00000400;
  const uint CreateNoWindow = 0x08000000;
  const uint Synchronize = 0x00100000;

  static string Read(string name) {
    string value = Environment.GetEnvironmentVariable(name);
    return value == null ? "" : value;
  }
  static string FromBase64(string name) {
    string value = Read(name);
    if (value.Length == 0) return "";
    return Encoding.UTF8.GetString(Convert.FromBase64String(value));
  }
  static string Quote(string argument) {
    if (argument.Length == 0) return "\"\"";
    bool quote = false;
    foreach (char c in argument) {
      if (c == ' ' || c == '\t' || c == '"') { quote = true; break; }
    }
    if (!quote) return argument;
    StringBuilder builder = new StringBuilder();
    builder.Append('"');
    int backslashes = 0;
    foreach (char c in argument) {
      if (c == '\\') backslashes++;
      else if (c == '"') {
        builder.Append('\\', backslashes * 2 + 1);
        builder.Append('"');
        backslashes = 0;
      } else {
        if (backslashes > 0) { builder.Append('\\', backslashes); backslashes = 0; }
        builder.Append(c);
      }
    }
    if (backslashes > 0) builder.Append('\\', backslashes * 2);
    builder.Append('"');
    return builder.ToString();
  }
  static string Json(string value) {
    StringBuilder builder = new StringBuilder("\"");
    foreach (char c in value) {
      if (c == '\\') builder.Append("\\\\");
      else if (c == '"') builder.Append("\\\"");
      else if (c == '\n') builder.Append("\\n");
      else if (c == '\r') builder.Append("\\r");
      else if (c == '\t') builder.Append("\\t");
      else if (c < 32) builder.Append("\\u" + ((int)c).ToString("x4"));
      else builder.Append(c);
    }
    builder.Append('"');
    return builder.ToString();
  }
  static void WriteResult(string file, int? exitCode, bool cleanupFailed, string diagnostic, string spawnError) {
    if (file.Length == 0) return;
    StringBuilder builder = new StringBuilder();
    builder.Append("{");
    builder.Append("\"exitCode\":" + (exitCode.HasValue ? exitCode.Value.ToString() : "null") + ",");
    builder.Append("\"signal\":null,");
    builder.Append("\"cleanupFailed\":" + (cleanupFailed ? "true" : "false"));
    if (diagnostic != null) builder.Append(",\"cleanupDiagnostic\":" + Json(diagnostic));
    if (spawnError != null) builder.Append(",\"spawnError\":" + Json(spawnError));
    builder.Append("}");
    string temporary = file + "." + System.Diagnostics.Process.GetCurrentProcess().Id + ".tmp";
    File.WriteAllText(temporary, builder.ToString(), new UTF8Encoding(false));
    if (File.Exists(file)) File.Delete(file);
    File.Move(temporary, file);
  }
  static int ActiveProcesses(IntPtr job) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting = new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();
    int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
    IntPtr pointer = Marshal.AllocHGlobal(size);
    try {
      uint returned;
      if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, pointer, (uint)size, out returned)) return -1;
      accounting = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(pointer, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
      return (int)accounting.ActiveProcesses;
    } finally {
      Marshal.FreeHGlobal(pointer);
    }
  }
  static IntPtr BuildEnvironment() {
    SortedDictionary<string, string> variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) {
      string key = (string)entry.Key;
      if (key == "DEV_ROVER_CONTAINMENT_SPEC" || key.StartsWith("DEV_ROVER_CONTAINMENT_JOB_") || key == "DEV_ROVER_CONTAINMENT_CONTROL" || key == "DEV_ROVER_CONTAINMENT_OWNER_PID") continue;
      variables[key] = (string)entry.Value ?? "";
    }
    StringBuilder block = new StringBuilder();
    foreach (KeyValuePair<string, string> pair in variables) {
      block.Append(pair.Key);
      block.Append('=');
      block.Append(pair.Value);
      block.Append('\0');
    }
    block.Append('\0');
    return Marshal.StringToHGlobalUni(block.ToString());
  }

  static int Main() {
    string resultFile = Read("DEV_ROVER_CONTAINMENT_JOB_RESULT");
    string killFile = Read("DEV_ROVER_CONTAINMENT_JOB_KILL");
    string startedFile = Read("DEV_ROVER_CONTAINMENT_JOB_STARTED");
    bool forceFailure = Read("DEV_ROVER_CONTAINMENT_JOB_FORCE_FAIL") == "1";
    bool shell = Read("DEV_ROVER_CONTAINMENT_JOB_MODE") == "shell";
    string target = FromBase64("DEV_ROVER_CONTAINMENT_JOB_TARGET");
    string cwd = FromBase64("DEV_ROVER_CONTAINMENT_JOB_CWD");
    string argsJoined = FromBase64("DEV_ROVER_CONTAINMENT_JOB_ARGS");
    string commandText = Read("DEV_ROVER_CONTAINMENT_JOB_COMMAND");

    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) {
      WriteResult(resultFile, null, true, "CreateJobObject failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message, null);
      return 0;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limits.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
    int limitsSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr limitsPointer = Marshal.AllocHGlobal(limitsSize);
    bool configured;
    try {
      Marshal.StructureToPtr(limits, limitsPointer, false);
      configured = SetInformationJobObject(job, JobObjectExtendedLimitInformation, limitsPointer, (uint)limitsSize);
    } finally {
      Marshal.FreeHGlobal(limitsPointer);
    }
    if (!configured) {
      WriteResult(resultFile, null, true, "SetInformationJobObject failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message, null);
      return 0;
    }

    string commandLine;
    if (shell) {
      string comspec = Environment.GetEnvironmentVariable("ComSpec");
      if (string.IsNullOrEmpty(comspec)) comspec = "cmd.exe";
      commandLine = Quote(comspec) + " /d /s /c \"" + commandText + "\"";
    } else {
      StringBuilder line = new StringBuilder(Quote(target));
      if (argsJoined.Length > 0) {
        foreach (string argument in argsJoined.Split('\0')) {
          line.Append(' ');
          line.Append(Quote(argument));
        }
      }
      commandLine = line.ToString();
    }

    STARTUPINFO startup = new STARTUPINFO();
    startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    startup.dwFlags = 0x100;
    startup.hStdInput = GetStdHandle(-10);
    startup.hStdOutput = GetStdHandle(-11);
    startup.hStdError = GetStdHandle(-12);
    PROCESS_INFORMATION process;
    IntPtr environment = BuildEnvironment();
    bool created;
    try {
      created = CreateProcess(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, CreateSuspended | CreateUnicodeEnvironment | CreateNoWindow, environment, cwd, ref startup, out process);
    } finally {
      Marshal.FreeHGlobal(environment);
    }
    if (!created) {
      WriteResult(resultFile, null, forceFailure, forceFailure ? "the command could not be started, so cleanup could not be confirmed" : null, new Win32Exception(Marshal.GetLastWin32Error()).Message);
      return 0;
    }
    if (!AssignProcessToJobObject(job, process.hProcess)) {
      string message = "AssignProcessToJobObject failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message;
      TerminateJobObject(job, 1);
      WriteResult(resultFile, null, true, message, null);
      return 0;
    }
    ResumeThread(process.hThread);
    if (startedFile.Length > 0) {
      try {
        File.WriteAllText(startedFile, "");
      } catch {
        // The started marker is only an optimization for timeout accounting.
      }
    }

    int managerPid;
    IntPtr manager = IntPtr.Zero;
    if (int.TryParse(Read("DEV_ROVER_CONTAINMENT_JOB_MANAGER"), out managerPid) && managerPid > 0) {
      manager = OpenProcess(Synchronize, false, managerPid);
    }

    bool childExited = false;
    bool killRequested = false;
    while (true) {
      if (WaitForSingleObject(process.hProcess, 20) == 0) {
        childExited = true;
        break;
      }
      if (killFile.Length > 0 && File.Exists(killFile)) {
        killRequested = true;
        break;
      }
      if (manager != IntPtr.Zero && WaitForSingleObject(manager, 0) == 0) {
        killRequested = true;
        break;
      }
    }

    int? exitCode = null;
    if (childExited) {
      uint code;
      if (GetExitCodeProcess(process.hProcess, out code)) exitCode = unchecked((int)code);
    } else if (killRequested && WaitForSingleObject(process.hProcess, 0) == 0) {
      uint code;
      if (GetExitCodeProcess(process.hProcess, out code)) exitCode = unchecked((int)code);
    }

    bool terminated = TerminateJobObject(job, 1);
    int terminateError = Marshal.GetLastWin32Error();
    bool confirmed = false;
    DateTime deadline = DateTime.UtcNow.AddSeconds(8);
    while (true) {
      int active = ActiveProcesses(job);
      if (active == 0) { confirmed = true; break; }
      if (DateTime.UtcNow >= deadline) break;
      System.Threading.Thread.Sleep(25);
    }
    if (forceFailure) confirmed = false;
    string diagnostic = null;
    if (!confirmed) {
      if (forceFailure) diagnostic = "the job could not be verified as empty";
      else if (!terminated) diagnostic = "TerminateJobObject failed: " + new Win32Exception(terminateError).Message;
      else diagnostic = "processes in the job are still alive";
    }
    WriteResult(resultFile, exitCode, !confirmed, diagnostic, null);

    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    if (manager != IntPtr.Zero) CloseHandle(manager);
    CloseHandle(job);
    return 0;
  }
}
`

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function findHelperCompiler(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? String.raw`C:\Windows`
  const compilers = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ]
  const compiler = compilers.find((candidate) => existsSync(candidate))
  if (!compiler) throw new Error("no .NET Framework C# compiler found to build the Windows containment helper")
  return compiler
}

/** Returns the lock file we own, or undefined when another process already built the helper. */
function acquireHelperBuildLock(executable: string, lock: string, deadline: number): string | undefined {
  for (;;) {
    if (existsSync(executable)) return undefined
    try {
      const fd = openSync(lock, "wx")
      try {
        writeFileSync(fd, String(process.pid))
      } finally {
        closeSync(fd)
      }
      return lock
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    if (removeStaleBuildLock(lock)) continue
    if (Date.now() > deadline) throw new Error("timed out waiting for the Windows containment helper build lock")
    sleepSync(50)
  }
}

function removeStaleBuildLock(lock: string): boolean {
  try {
    if (Date.now() - statSync(lock).mtimeMs > 30_000) {
      rmSync(lock, { force: true })
      return true
    }
  } catch {
    return true
  }
  return false
}

function compileHelper(compiler: string, cacheRoot: string, executable: string): void {
  const suffix = `${process.pid}-${Date.now()}`
  const source = join(cacheRoot, `containment-job-${suffix}.cs`)
  const temporary = join(cacheRoot, `containment-job-${suffix}.exe`)
  try {
    if (existsSync(executable)) return
    writeFileSync(source, WINDOWS_JOB_HELPER_SOURCE)
    const compiled = spawnSync(compiler, ["/nologo", "/optimize+", "/target:exe", `/out:${temporary}`, source], { encoding: "utf8", windowsHide: true })
    if (compiled.status !== 0 || !existsSync(temporary)) {
      throw new Error(`could not build the Windows containment helper: ${(compiled.stderr || compiled.stdout || compiled.error?.message || "").trim()}`)
    }
    renameSync(temporary, executable)
  } finally {
    rmSync(source, { force: true })
    rmSync(temporary, { force: true })
  }
}

/**
 * Compiles once into a content-addressed cache under the OS temp folder. A lock file makes
 * concurrent processes wait for the single build instead of replacing an executable in use.
 */
export function windowsJobHelperPath(): string {
  const hash = createHash("sha256").update(WINDOWS_JOB_HELPER_SOURCE).digest("hex").slice(0, 16)
  const cacheRoot = join(tmpdir(), "dev-rover-containment-helper")
  const executable = join(cacheRoot, `containment-job-${hash}.exe`)
  if (existsSync(executable)) return executable
  const compiler = findHelperCompiler()
  mkdirSync(cacheRoot, { recursive: true })
  const lock = `${executable}.lock`
  const acquired = acquireHelperBuildLock(executable, lock, Date.now() + 90_000)
  if (acquired === undefined) return executable
  try {
    compileHelper(compiler, cacheRoot, executable)
  } finally {
    rmSync(acquired, { force: true })
  }
  return executable
}
