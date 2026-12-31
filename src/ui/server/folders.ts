import { spawn } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import type { PickFolderResponse } from "../contracts/index.ts"
import { UiServiceError } from "./errors.ts"

/** The host folder picker the UI server depends on: one native dialog at a time. */
export interface FolderPickerPort {
  pick(): Promise<PickFolderResponse>
  dispose(): Promise<void>
}

export interface DialogInvocation {
  readonly command: string
  readonly args: readonly string[]
}

export interface DialogChild {
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  on(event: "error", listener: (error: Error) => void): unknown
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

export interface DialogSpawnOptions {
  readonly env: Record<string, string | undefined>
  readonly stdio: ["ignore", "pipe", "pipe"]
  readonly windowsHide: boolean
  readonly shell: false
}

export type DialogSpawn = (command: string, args: readonly string[], options: DialogSpawnOptions) => DialogChild

export interface SystemFolderPickerOptions {
  readonly platform?: NodeJS.Platform
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly spawn?: DialogSpawn
}

const MAX_DIALOG_OUTPUT = 64 * 1024

const WINDOWS_LEGACY_FOLDER_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$dialog.Description = 'Choose a project folder'",
  "$dialog.ShowNewFolderButton = $true",
  "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $bytes = [System.Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath); $stream = [Console]::OpenStandardOutput(); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush() }",
].join("; ")

const WINDOWS_MODERN_FOLDER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "",
  "[ComImport, Guid(\"42F85136-DB7E-439C-85F1-E4075D135FC8\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
  "public interface IFileOpenDialog {",
  "  [PreserveSig] int Show(IntPtr parent);",
  "  void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);",
  "  void SetFileTypeIndex(uint iFileType);",
  "  void GetFileTypeIndex(out uint piFileType);",
  "  void Advise(IntPtr pfde, out uint pdwCookie);",
  "  void Unadvise(uint dwCookie);",
  "  void SetOptions(uint fos);",
  "  void GetOptions(out uint pfos);",
  "  void SetDefaultFolder(IShellItem psi);",
  "  void SetFolder(IShellItem psi);",
  "  void GetFolder(out IShellItem ppsi);",
  "  void GetCurrentSelection(out IShellItem ppsi);",
  "  void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);",
  "  void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);",
  "  void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);",
  "  void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);",
  "  void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);",
  "  void GetResult(out IShellItem ppsi);",
  "  void AddPlace(IShellItem psi, int fdap);",
  "  void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);",
  "  void Close(int hr);",
  "  void SetClientGuid(ref Guid guid);",
  "  void ClearClientData();",
  "  void SetFilter(IntPtr pFilter);",
  "  void GetResults(out IntPtr ppenum);",
  "  void GetSelectedItems(out IntPtr ppsai);",
  "}",
  "",
  "[ComImport, Guid(\"43826D1E-E718-42EE-BC55-A1E261C37BFE\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
  "public interface IShellItem {",
  "  void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);",
  "  void GetParent(out IShellItem ppsi);",
  "  void GetDisplayName(uint sigdnName, out IntPtr ppszName);",
  "  void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);",
  "  void Compare(IShellItem psi, uint hint, out int piOrder);",
  "}",
  "",
  "[ComImport, Guid(\"DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7\")]",
  "public class FileOpenDialog { }",
  "",
  "public class PostDisplayException : Exception {",
  "  public PostDisplayException(string message, Exception inner) : base(message, inner) { }",
  "}",
  "",
  "public static class DevRoverFolderPicker {",
  "  private const uint FOS_PICKFOLDERS = 0x20;",
  "  private const uint FOS_FORCEFILESYSTEM = 0x40;",
  "  private const uint FOS_PATHMUSTEXIST = 0x800;",
  "  private const uint SIGDN_FILESYSPATH = 0x80058000;",
  "  private const int ERROR_CANCELLED = unchecked((int)0x800704C7);",
  "",
  "  public static string Pick(string title) {",
  "    IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialog();",
  "    uint options;",
  "    dialog.GetOptions(out options);",
  "    dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);",
  "    dialog.SetTitle(title);",
  "    int hr = dialog.Show(IntPtr.Zero);",
  "    if (hr == ERROR_CANCELLED) return null;",
  "    if (hr != 0) Marshal.ThrowExceptionForHR(hr);",
  "    IShellItem item;",
  "    try {",
  "      dialog.GetResult(out item);",
  "      IntPtr namePtr;",
  "      item.GetDisplayName(SIGDN_FILESYSPATH, out namePtr);",
  "      try {",
  "        return Marshal.PtrToStringUni(namePtr);",
  "      } finally {",
  "        Marshal.FreeCoTaskMem(namePtr);",
  "      }",
  "    } catch (Exception ex) {",
  "      throw new PostDisplayException(ex.Message, ex);",
  "    }",
  "  }",
  "}",
  "'@",
  "$selected = [DevRoverFolderPicker]::Pick('Choose a project folder')",
  "} catch {",
  "[Console]::Error.WriteLine($_.Exception.Message)",
  "$failure = $_.Exception",
  "while ($null -ne $failure -and $failure.GetType().Name -ne 'PostDisplayException') { $failure = $failure.InnerException }",
  "if ($null -ne $failure) { exit 3 }",
  "exit 2",
  "}",
  "if ($null -eq $selected -or $selected.Length -eq 0) { exit 0 }",
  "try {",
  "$bytes = [System.Text.Encoding]::UTF8.GetBytes($selected)",
  "$stream = [Console]::OpenStandardOutput()",
  "$stream.Write($bytes, 0, $bytes.Length)",
  "$stream.Flush()",
  "} catch {",
  "[Console]::Error.WriteLine($_.Exception.Message)",
  "exit 3",
  "}",
  "exit 0",
].join("\n")

/** Windows PowerShell Common Item Dialog in folder-picking mode with fixed, encoded, non-shell arguments. */
export const WINDOWS_MODERN_DIALOG_INVOCATION: DialogInvocation = {
  command: "powershell.exe",
  args: [
    "-NoProfile",
    "-NonInteractive",
    "-STA",
    "-EncodedCommand",
    Buffer.from(WINDOWS_MODERN_FOLDER_SCRIPT, "utf16le").toString("base64"),
  ],
}

/** Legacy Windows PowerShell/Windows Forms folder dialog kept as the pre-display fallback. */
export const WINDOWS_LEGACY_DIALOG_INVOCATION: DialogInvocation = {
  command: "powershell.exe",
  args: [
    "-NoProfile",
    "-NonInteractive",
    "-STA",
    "-EncodedCommand",
    Buffer.from(WINDOWS_LEGACY_FOLDER_SCRIPT, "utf16le").toString("base64"),
  ],
}

/** The primary Windows folder dialog invocation. */
export const WINDOWS_DIALOG_INVOCATION: DialogInvocation = WINDOWS_MODERN_DIALOG_INVOCATION

/** macOS AppleScript choose-folder dialog with fixed, non-shell arguments. */
export const MACOS_DIALOG_INVOCATION: DialogInvocation = {
  command: "/usr/bin/osascript",
  args: ["-e", 'POSIX path of (choose folder with prompt "Choose a project folder")'],
}

/** Linux dialog helpers in preference order; both receive fixed arguments and no request input. */
export function linuxDialogInvocations(home: string = homedir()): readonly DialogInvocation[] {
  return [
    { command: "zenity", args: ["--file-selection", "--directory", "--title=Choose a project folder"] },
    { command: "kdialog", args: ["--getexistingdirectory", home, "--title", "Choose a project folder"] },
  ]
}

const defaultSpawn: DialogSpawn = (command, args, options) =>
  spawn(command, [...args], options) as unknown as DialogChild

interface DialogExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

type DialogOutcome =
  | { readonly kind: "selected"; readonly path: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "failed-after-display" }

function unavailableError(message = "No native folder dialog is available on this computer."): UiServiceError {
  return new UiServiceError(503, "PICKER_UNAVAILABLE", message)
}

/**
 * Opens the host operating system's native folder dialog. Windows prefers the fixed PowerShell
 * Common Item Dialog (`IFileOpenDialog` with `FOS_PICKFOLDERS`) and falls back to the legacy
 * Windows Forms `FolderBrowserDialog` only when the modern helper fails before showing, macOS uses
 * a fixed `osascript` expression and Linux `zenity` or `kdialog` when present. Commands never go
 * through a shell and never receive request input. A second concurrent call is rejected with
 * `PICKER_BUSY`; disposal terminates any open dialog so no child stays behind.
 */
export class SystemFolderPicker implements FolderPickerPort {
  private readonly platform: NodeJS.Platform
  private readonly env: Record<string, string | undefined>
  private readonly home: string
  private readonly spawnDialog: DialogSpawn
  private active: DialogChild | undefined
  private inFlight: Promise<PickFolderResponse> | undefined
  private disposed = false

  constructor(options: SystemFolderPickerOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.home = options.home ?? homedir()
    this.spawnDialog = options.spawn ?? defaultSpawn
  }

  async pick(): Promise<PickFolderResponse> {
    if (this.disposed) throw unavailableError("The native folder dialog is no longer available.")
    if (this.inFlight) throw new UiServiceError(409, "PICKER_BUSY", "A folder dialog is already open.")
    const run = this.openDialog()
    this.inFlight = run
    try {
      return await run
    } finally {
      if (this.inFlight === run) this.inFlight = undefined
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const child = this.active
    if (child) {
      try {
        child.kill()
      } catch {
        // The process may have exited between the check and the kill.
      }
    }
    if (this.inFlight) await this.inFlight.catch(() => undefined)
  }

  private async openDialog(): Promise<PickFolderResponse> {
    if (this.platform === "win32") return this.openWindowsDialog()
    if (this.platform === "darwin") {
      const outcome = await this.run(MACOS_DIALOG_INVOCATION, (exit) => this.classifyMac(exit))
      return this.finish(outcome, this.platform)
    }
    if (this.platform === "linux") return this.openLinuxDialog()
    throw unavailableError("No native folder dialog is supported on this platform.")
  }

  private async openWindowsDialog(): Promise<PickFolderResponse> {
    const modern = await this.run(WINDOWS_MODERN_DIALOG_INVOCATION, (exit) => this.classifyModernWindows(exit))
    if (modern.kind !== "failed" && modern.kind !== "missing") return this.finish(modern, this.platform)
    if (this.disposed) return this.finish(modern, this.platform)
    const legacy = await this.run(WINDOWS_LEGACY_DIALOG_INVOCATION, (exit) => this.classifySimple(exit))
    return this.finish(legacy, this.platform)
  }

  private async openLinuxDialog(): Promise<PickFolderResponse> {
    if (!this.env.DISPLAY && !this.env.WAYLAND_DISPLAY) {
      throw unavailableError("No desktop session is available to open the native folder dialog.")
    }
    for (const invocation of linuxDialogInvocations(this.home)) {
      const outcome = await this.run(invocation, (exit) => this.classifyLinux(exit))
      if (outcome.kind === "missing") continue
      return this.finish(outcome, this.platform)
    }
    throw unavailableError("No native folder dialog helper (zenity or kdialog) is available.")
  }

  private finish(outcome: DialogOutcome, platform: NodeJS.Platform): PickFolderResponse {
    if (outcome.kind === "selected") {
      const selected = outcome.path.trim()
      const absolute = platform === "win32" ? path.win32.isAbsolute(selected) : path.posix.isAbsolute(selected)
      if (!absolute) throw unavailableError("The native folder dialog returned an invalid folder.")
      return { status: "selected", path: selected }
    }
    if (outcome.kind === "cancelled") return { status: "cancelled" }
    if (outcome.kind === "missing") throw unavailableError("The native folder dialog helper is not available.")
    throw unavailableError("The native folder dialog could not be opened.")
  }

  private classifyModernWindows(exit: DialogExit): DialogOutcome {
    if (exit.code === 3) return { kind: "failed-after-display" }
    return this.classifySimple(exit)
  }

  private classifySimple(exit: DialogExit): DialogOutcome {
    if (exit.code !== 0) return { kind: "failed" }
    const selected = exit.stdout.trim()
    return selected.length > 0 ? { kind: "selected", path: selected } : { kind: "cancelled" }
  }

  private classifyMac(exit: DialogExit): DialogOutcome {
    if (exit.code === 0) {
      const selected = exit.stdout.trim()
      return selected.length > 0 ? { kind: "selected", path: selected } : { kind: "failed" }
    }
    if (/user cancel|\(-128\)/i.test(exit.stderr)) return { kind: "cancelled" }
    return { kind: "failed" }
  }

  private classifyLinux(exit: DialogExit): DialogOutcome {
    const selected = exit.stdout.trim()
    if (exit.code === 0) return selected.length > 0 ? { kind: "selected", path: selected } : { kind: "failed" }
    if (exit.code === 1 && selected.length === 0 && (exit.stderr.trim().length === 0 || /cancel/i.test(exit.stderr))) {
      return { kind: "cancelled" }
    }
    return { kind: "failed" }
  }

  private run(invocation: DialogInvocation, classify: (exit: DialogExit) => DialogOutcome): Promise<DialogOutcome> {
    return new Promise((resolve) => {
      let child: DialogChild
      try {
        child = this.spawnDialog(invocation.command, invocation.args, {
          env: this.env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        })
      } catch {
        resolve({ kind: "failed" })
        return
      }
      this.active = child
      let settled = false
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutSize = 0
      let stderrSize = 0
      const collect = (chunks: Buffer[], size: number, chunk: unknown): number => {
        if (size >= MAX_DIALOG_OUTPUT) return size
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        const remaining = MAX_DIALOG_OUTPUT - size
        const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer
        chunks.push(slice)
        return size + slice.length
      }
      const finish = (outcome: DialogOutcome) => {
        if (settled) return
        settled = true
        if (this.active === child) this.active = undefined
        resolve(outcome)
      }
      child.stdout?.on("data", (chunk: unknown) => {
        stdoutSize = collect(stdoutChunks, stdoutSize, chunk)
      })
      child.stderr?.on("data", (chunk: unknown) => {
        stderrSize = collect(stderrChunks, stderrSize, chunk)
      })
      child.on("error", (error: Error) => {
        const code = (error as NodeJS.ErrnoException).code
        finish(code === "ENOENT" ? { kind: "missing" } : { kind: "failed" })
      })
      child.on("close", (code, signal) => {
        finish(classify({
          code,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        }))
      })
    })
  }
}

export function createSystemFolderPicker(options: SystemFolderPickerOptions = {}): FolderPickerPort {
  return new SystemFolderPicker(options)
}
