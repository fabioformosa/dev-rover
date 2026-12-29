import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { runContainedCommand } from "./containment.ts"

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
  /** The command was killed: it ran past its timeout, or the run was stopped. */
  killed?: "timeout" | "aborted"
  /** Cleanup of the command's process unit could not be confirmed. */
  cleanupFailed?: boolean
  /** Diagnostic of an unconfirmed cleanup, naming the main command's original exit code. */
  cleanupDiagnostic?: string
  /** The main command's original exit code when cleanup failed. */
  originalCode?: number
}

export interface ExecOptions {
  cwd: string
  input?: string
  env?: Record<string, string>
  /** Milliseconds; the process and its children are killed after it. */
  timeout?: number
  signal?: AbortSignal
}

/** How long to wait for the output to close once the process has exited. */
const GRACE = 2_000

/**
 * Resolves a command to an absolute path before it reaches `child_process`.
 *
 * dev-rover runs the tools the user installed, so the user's `PATH` is the source of truth. Looking
 * the command up here keeps that dependency explicit instead of leaving it to `child_process`, and
 * gives the caller an absolute path in the normal case. When the command is missing the bare name
 * is returned unchanged, so the spawn still fails with the platform's usual `ENOENT`.
 */
export function resolveExecutable(name: string): string {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""]
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue
    for (const extension of extensions) {
      const candidate = path.join(directory, name + extension)
      if (existsSync(candidate)) return candidate
    }
  }
  return name
}

/** Runs a program without a shell. Never throws on a non-zero exit: the caller decides. */
export function exec(file: string, args: string[], options: ExecOptions): Promise<ExecResult> {
  return collect(spawn(file, args, spawnOptions(options)), options)
}

/**
 * Runs a command line through the platform shell, as written in the configuration.
 * Every shell command runs through the shared containment layer: it and its descendants form one
 * owned unit, ended as a whole on timeout, abort, normal exit or the death of this process.
 */
export async function shell(command: string, options: ExecOptions): Promise<ExecResult> {
  const result = await runContainedCommand({
    shell: true,
    command,
    cwd: options.cwd,
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.killed ? { killed: result.killed } : {}),
    ...(result.cleanupFailed
      ? {
          cleanupFailed: true,
          cleanupDiagnostic: result.cleanupDiagnostic,
          originalCode: result.originalCode,
        }
      : {}),
  }
}

function spawnOptions(options: ExecOptions) {
  return {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    // Its own process group on POSIX, so that a timeout kills the children of the shell too.
    detached: process.platform !== "win32",
    env: { ...process.env, ...options.env },
  }
}

function collect(child: ChildProcess, options: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let killed: ExecResult["killed"]
    let settled = false
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
      let exitCode = code ?? (signal ? 128 : 1)
      if (killed === "timeout") exitCode = 124
      else if (killed === "aborted") exitCode = 130
      resolve({ code: exitCode, stdout, stderr, ...(killed ? { killed } : {}) })
    }
    const kill = (why: NonNullable<ExecResult["killed"]>) => {
      if (settled || killed) return
      killed = why
      killTree(child)
    }
    const abort = () => kill("aborted")
    const timer = options.timeout ? setTimeout(() => kill("timeout"), options.timeout) : undefined
    if (options.signal?.aborted) queueMicrotask(abort)
    else options.signal?.addEventListener("abort", abort, { once: true })

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    // A grandchild can keep the output open after the command exits: do not wait for it forever.
    child.on("exit", (code, signal) => setTimeout(() => finish(code, signal), GRACE).unref())
    child.on("close", finish)
    // A command that exits without reading its input must not crash the server with EPIPE.
    child.stdin?.on("error", () => {})
    child.stdin?.end(options.input)
  })
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined) return
  try {
    if (process.platform === "win32") spawn(resolveExecutable("taskkill"), ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {})
    else process.kill(-child.pid, "SIGKILL")
  } catch {
    child.kill("SIGKILL")
  }
}

/** The last lines of a text, for a report that points to the full log. */
export function tail(text: string, lines = 40): string {
  return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n")
}
