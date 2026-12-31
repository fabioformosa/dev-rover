import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { windowsJobHelperPath } from "./containment-windows-job.ts"

export type KilledReason = "timeout" | "aborted"

export interface ContainedResult {
  /** Exit code the caller sees: 124 on timeout, 130 on abort, non-zero when cleanup failed. */
  code: number
  stdout: string
  stderr: string
  /** The command's own exit code as reported by the OS. */
  exitCode: number | null
  /** The command's own termination signal as reported by the OS. */
  signal: string | null
  killed?: KilledReason
  cleanupFailed?: boolean
  cleanupDiagnostic?: string
  /** The main command's exit code before a cleanup failure replaced a zero status. */
  originalCode?: number
}

export interface ContainedCommandOptions {
  /** Run a command line through the platform shell, or a file with arguments directly. */
  shell: boolean
  command?: string
  file?: string
  args?: string[]
  cwd: string
  env?: Record<string, string | undefined>
  input?: string
  timeout?: number
  signal?: AbortSignal
  /** `capture` collects stdout/stderr; `inherit` shares the caller's stdio; fds stream to files. */
  stdio?: "capture" | "inherit" | { stdoutFd: number; stderrFd: number }
}

interface Spec {
  shell: boolean
  command?: string
  file?: string
  args?: string[]
  cwd: string
  env: Record<string, string>
  inherit?: boolean
  testCleanupFailure?: boolean
  testLauncherCrash?: string
}

interface LauncherResult {
  exitCode: number | null
  signal: string | null
  killed?: KilledReason
  cleanupFailed: boolean
  cleanupDiagnostic?: string
  spawnError?: string
}

const NODE_EXECUTABLE_NAME = /^node(?:js)?(?:\.exe)?$/i
const ENTRY_SENTINEL = "DEV_ROVER_CONTAINED_ENTRY"
const TEST_CLEANUP_FAILURE = "DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE"
const TEST_LAUNCHER_CRASH = "DEV_ROVER_CONTAINMENT_TEST_LAUNCHER_CRASH"
const CONTROL_DIR_ENV = "DEV_ROVER_CONTAINMENT_CONTROL"
const OWNER_PID_ENV = "DEV_ROVER_CONTAINMENT_OWNER_PID"
const CONTROL_POLL_MS = 20
const RESULT_DRAIN_MS = 400
const KILL_GRACE_MS = 12_000
const STARTUP_TIMEOUT_MS = 30_000
const ORPHAN_CLEANUP_DEADLINE_MS = 5_000

/** Reads a control file persisted by the launcher; an absent or half-written file reads as missing. */
function readControlJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return undefined
  }
}

function writeKillFile(file: string, reason: KilledReason): void {
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, reason)
  renameSync(temporary, file)
}

function killProcessGroup(pgid: number | undefined): void {
  if (pgid === undefined || process.platform === "win32") return
  try {
    process.kill(-pgid, "SIGKILL")
  } catch {
    // The group already ended.
  }
  try {
    process.kill(pgid, "SIGKILL")
  } catch {
    // The group leader already ended.
  }
}

function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Terminates the unit a dead launcher left behind on POSIX and waits for its group to vanish. */
async function terminateOrphanedUnit(pgid: number | undefined): Promise<void> {
  if (pgid === undefined || process.platform === "win32") return
  killProcessGroup(pgid)
  const deadline = Date.now() + ORPHAN_CLEANUP_DEADLINE_MS
  while (processGroupAlive(pgid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** The launcher bundled with the module, from source (`.ts`) or built `dist` (`.js`). */
export function containmentLauncherPath(): string {
  const current = fileURLToPath(import.meta.url)
  const extension = path.extname(current) === ".ts" ? ".ts" : ".js"
  return path.join(path.dirname(current), `containment-launcher${extension}`)
}

export interface NodeExecutableOptions {
  execPath?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  isFile?: (candidate: string) => boolean
}

function fileExists(candidate: string): boolean {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * The Node.js executable that runs the containment launcher.
 *
 * dev-rover also runs inside an OpenCode host process (a bundled Bun executable): there
 * `process.execPath` is the host CLI, not a Node interpreter, and starting the launcher with it
 * treats the launcher script as a host argument. Only a Node `execPath` is used directly; otherwise
 * the executable is looked up on `PATH` like any other tool dev-rover runs.
 */
export function resolveNodeExecutable(options: NodeExecutableOptions = {}): string {
  const execPath = options.execPath ?? process.execPath
  if (NODE_EXECUTABLE_NAME.test(path.basename(execPath))) return execPath
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exists = options.isFile ?? fileExists
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? ""
  const separator = platform === "win32" ? ";" : ":"
  const names = platform === "win32" ? ["node.exe"] : ["node", "nodejs"]
  for (const entry of pathValue.split(separator)) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1")
    if (!directory) continue
    for (const name of names) {
      const candidate = path.join(directory, name)
      if (exists(candidate)) return candidate
    }
  }
  throw new Error(
    `Node.js executable not found: dev-rover needs Node.js on PATH to start its process containment launcher (current executable: ${execPath})`,
  )
}

function stdioFor(mode: "capture" | "inherit" | { stdoutFd: number; stderrFd: number }): Array<"pipe" | "inherit" | "ignore" | number> {
  if (mode === "capture") return ["pipe", "pipe", "pipe"]
  if (mode === "inherit") return ["inherit", "inherit", "inherit"]
  return ["ignore", mode.stdoutFd, mode.stderrFd]
}

function normalizeEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (value !== undefined) result[key] = value
  }
  return result
}

/**
 * Runs one command as an owned unit: the command and every descendant in its process tree.
 * Timeout or abort terminates the whole unit immediately; a normal exit terminates residual
 * descendants before the promise resolves; the death of the owning process terminates active units.
 * If cleanup cannot be confirmed the result is non-zero and carries the diagnostic, keeping the
 * main command's original exit code.
 */
export function runContainedCommand(options: ContainedCommandOptions): Promise<ContainedResult> {
  if (process.platform === "win32") {
    try {
      // Build the job helper before arming the timeout: a cold compile is not command runtime.
      windowsJobHelperPath()
    } catch (error) {
      return Promise.reject(error)
    }
  }
  const env = normalizeEnv(options.env)
  const spec: Spec = {
    shell: options.shell,
    ...(options.command !== undefined ? { command: options.command } : {}),
    ...(options.file !== undefined ? { file: options.file } : {}),
    ...(options.args !== undefined ? { args: options.args } : {}),
    cwd: options.cwd,
    env,
    ...(options.stdio === "inherit" ? { inherit: true } : {}),
    ...(env[TEST_CLEANUP_FAILURE] === "1" ? { testCleanupFailure: true } : {}),
    ...(env[TEST_LAUNCHER_CRASH] ? { testLauncherCrash: env[TEST_LAUNCHER_CRASH] } : {}),
  }
  const encoded = Buffer.from(JSON.stringify(spec), "utf8").toString("base64")
  const mode = options.stdio ?? "capture"
  const stdio: Array<"pipe" | "inherit" | "ignore" | number> = stdioFor(mode)
  let controlDir: string
  try {
    controlDir = mkdtempSync(path.join(tmpdir(), "dev-rover-containment-"))
  } catch (error) {
    return Promise.reject(error)
  }
  const startedFile = path.join(controlDir, "started.json")
  const resultFile = path.join(controlDir, "result.json")
  const killFile = path.join(controlDir, "kill")
  const launcherEnv: Record<string, string> = {
    ...env,
    DEV_ROVER_CONTAINMENT_SPEC: encoded,
    [CONTROL_DIR_ENV]: controlDir,
    [OWNER_PID_ENV]: String(process.pid),
  }

  const removeControlDir = (): void => {
    try {
      rmSync(controlDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    } catch {
      // A leftover control directory is reaped later; it must not keep the result from settling.
    }
  }

  return new Promise((resolve, reject) => {
    let processor: ChildProcess
    try {
      processor = spawn(resolveNodeExecutable(), [containmentLauncherPath()], {
        cwd: options.cwd,
        env: launcherEnv,
        stdio,
        windowsHide: true,
        // The launcher gets its own process group and survives its owner's death so it can end the
        // unit after the owner disappears; nesting is handled by each launcher's own unit.
        detached: true,
      })
    } catch (error) {
      removeControlDir()
      reject(error)
      return
    }

    let stdout = ""
    let stderr = ""
    let settled = false
    let result: LauncherResult | undefined
    let requestedKill: KilledReason | undefined
    let timer: NodeJS.Timeout | undefined
    let startupTimer: NodeJS.Timeout | undefined
    let fallback: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined
    let poll: NodeJS.Timeout | undefined
    let unitPgid: number | undefined
    let startedSeen = false
    let closeReceived = false

    const finish = (): void => {
      if (settled || !result) return
      settled = true
      clearTimeout(timer)
      clearTimeout(startupTimer)
      clearTimeout(fallback)
      clearTimeout(drainTimer)
      if (poll) clearInterval(poll)
      removeControlDir()
      options.signal?.removeEventListener("abort", abort)
      const killed = result.killed ?? requestedKill
      const rawExit = result.exitCode ?? (result.signal ? 128 : 1)
      let code = rawExit
      if (killed === "timeout") code = 124
      else if (killed === "aborted") code = 130
      const cleanupFailed = result.cleanupFailed
      let cleanupDiagnostic = result.cleanupDiagnostic
      let originalCode: number | undefined
      if (cleanupFailed) {
        originalCode = code
        const detail = cleanupDiagnostic ?? `containment cleanup could not be confirmed (original exit code ${originalCode})`
        cleanupDiagnostic = `containment cleanup failed for the command (original exit code ${originalCode}): ${detail}`
        if (code === 0) code = 1
      }
      if (result.spawnError) {
        reject(new Error(result.spawnError))
        return
      }
      resolve({
        code,
        stdout,
        stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        ...(killed ? { killed } : {}),
        ...(cleanupFailed ? { cleanupFailed: true, cleanupDiagnostic: cleanupDiagnostic!, originalCode: originalCode! } : {}),
      })
    }

    const armFallback = (): void => {
      if (fallback) return
      fallback = setTimeout(() => {
        killProcessGroup(unitPgid)
        try {
          processor.kill("SIGKILL")
        } catch {
          // Already gone.
        }
        result ??= {
          exitCode: null,
          signal: "SIGKILL",
          ...(requestedKill ? { killed: requestedKill } : {}),
          cleanupFailed: true,
          cleanupDiagnostic: "the containment launcher did not answer",
        }
        finish()
      }, KILL_GRACE_MS).unref()
    }

    const requestKill = (reason: KilledReason): void => {
      if (settled) return
      try {
        writeKillFile(killFile, reason)
      } catch {
        // The launcher is already gone.
      }
      armFallback()
    }

    const kill = (why: KilledReason): void => {
      if (settled || requestedKill) return
      requestedKill = why
      requestKill(why)
    }

    const abort = (): void => kill("aborted")
    if (options.signal?.aborted) queueMicrotask(abort)
    else options.signal?.addEventListener("abort", abort, { once: true })
    // Arm only a startup watchdog here: the command's own timeout starts when the launcher reports
    // it has started, so launcher and helper startup are not charged to a short command timeout.
    if (options.timeout) startupTimer = setTimeout(() => kill("timeout"), STARTUP_TIMEOUT_MS)

    if (mode === "capture") {
      processor.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      processor.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      processor.stdin?.on("error", () => {})
      processor.stdin?.end(options.input)
    } else if (options.input !== undefined && processor.stdin) {
      processor.stdin.on("error", () => {})
      processor.stdin.end(options.input)
    }

    const onStarted = (message: { pgid?: number }): void => {
      if (typeof message.pgid === "number") unitPgid = message.pgid
      // Start the command's own clock now, so launcher and helper startup are not charged to it.
      clearTimeout(startupTimer)
      if (settled || requestedKill || !options.timeout) return
      timer = setTimeout(() => kill("timeout"), options.timeout)
    }

    const acceptResult = (received: LauncherResult): void => {
      if (result) return
      result = received
      if (closeReceived) {
        finish()
        return
      }
      // Wait for the launcher's stdio streams to close so trailing captured output is delivered,
      // with a short bound: a descendant that escaped cleanup must not keep the call waiting on an
      // inherited pipe.
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          if (processor.exitCode === null) {
            killProcessGroup(unitPgid)
            try {
              processor.kill("SIGKILL")
            } catch {
              // Already gone.
            }
          }
          finish()
        }, RESULT_DRAIN_MS)
        drainTimer.unref()
      }
    }

    const pollControl = (): void => {
      if (settled) return
      if (!startedSeen) {
        const message = readControlJson<{ pgid?: number }>(startedFile)
        if (message) {
          startedSeen = true
          onStarted(message)
        }
      }
      if (!result) {
        const received = readControlJson<LauncherResult>(resultFile)
        if (received) acceptResult(received)
      }
    }
    poll = setInterval(pollControl, CONTROL_POLL_MS)
    poll.unref()

    processor.on("close", () => {
      closeReceived = true
      if (!result) {
        const received = readControlJson<LauncherResult>(resultFile)
        if (received) acceptResult(received)
      }
      if (result) finish()
    })
    processor.on("exit", (_code, signal) => {
      if (!result) {
        const received = readControlJson<LauncherResult>(resultFile)
        if (received) acceptResult(received)
      }
      if (result) return
      const orphanPgid = unitPgid
      // The launcher died without reporting a result (crash, hard kill or startup failure): terminate
      // the unit it left behind and settle a cleanup failure instead of waiting forever.
      void (async () => {
        try {
          await terminateOrphanedUnit(orphanPgid)
        } finally {
          if (settled) return
          result ??= {
            exitCode: null,
            signal,
            ...(requestedKill ? { killed: requestedKill } : {}),
            cleanupFailed: true,
            cleanupDiagnostic: "the containment launcher exited without reporting a result",
          }
          finish()
        }
      })()
    })
    processor.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(startupTimer)
      clearTimeout(fallback)
      clearTimeout(drainTimer)
      if (poll) clearInterval(poll)
      removeControlDir()
      options.signal?.removeEventListener("abort", abort)
      reject(error)
    })
  })
}

/**
 * Contains a script that can be invoked directly (`node scripts/...`): the first invocation
 * re-executes itself inside one owned unit with a sentinel in the environment, so every child it
 * spawns stays in that unit. Scripts already inside a contained unit keep running in it.
 */
export async function ensureContainedEntry(moduleUrl: string, args: readonly string[]): Promise<void> {
  if (process.env[ENTRY_SENTINEL] === "1") return
  const script = fileURLToPath(moduleUrl)
  const result = await runContainedCommand({
    shell: false,
    file: resolveNodeExecutable(),
    args: [script, ...args],
    cwd: process.cwd(),
    env: { ...process.env, [ENTRY_SENTINEL]: "1" },
    stdio: "inherit",
  })
  if (result.cleanupFailed && result.cleanupDiagnostic) process.stderr.write(`${result.cleanupDiagnostic}\n`)
  process.exit(result.code)
}
