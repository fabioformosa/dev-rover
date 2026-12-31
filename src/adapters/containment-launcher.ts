/**
 * The process-tree containment launcher.
 *
 * It is spawned once per contained unit by `containment.ts`. It owns the actual command and every
 * process that remains in the command's process tree:
 * - POSIX: the command runs in its own process group and the launcher kills the whole group.
 * - Windows: a Job Object owned by a small bundled helper holds the command and all its
 *   descendants, even after intermediate processes exit.
 *
 * The owner keeps an IPC channel to the launcher. When the owner dies hard the channel disconnects
 * and the launcher terminates its unit without further action. Nested units each have their own
 * launcher and compose: the outer tree kill or the inner owner-death disconnect ends both.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { windowsJobHelperPath } from "./containment-windows-job.ts"

type KillReason = "timeout" | "aborted"
type ExitLike = { code: number | null; signal: NodeJS.Signals | null }

interface Spec {
  shell: boolean
  command?: string
  file?: string
  args?: string[]
  cwd: string
  env: Record<string, string>
  inherit?: boolean
  testCleanupFailure?: boolean
  /** Test-only trigger file: the launcher dies hard once this file exists. */
  testLauncherCrash?: string
}

interface LauncherResult {
  exitCode: number | null
  signal: string | null
  killed?: KillReason
  cleanupFailed: boolean
  cleanupDiagnostic?: string
  spawnError?: string
}

type CleanupVerification = { confirmed: true } | { confirmed: false; reason: string }

interface ControlPaths {
  started: string
  result: string
  kill: string
}

const CLEANUP_DEADLINE_MS = 8_000
const DRAIN_MS = 500
const CONTROL_POLL_MS = 20
const CONTROL_DIR_ENV = "DEV_ROVER_CONTAINMENT_CONTROL"
const OWNER_PID_ENV = "DEV_ROVER_CONTAINMENT_OWNER_PID"
const IS_WINDOWS = process.platform === "win32"

function readSpec(): Spec {
  const encoded = process.env.DEV_ROVER_CONTAINMENT_SPEC
  if (!encoded) throw new Error("missing DEV_ROVER_CONTAINMENT_SPEC")
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Spec
}

function readControlPaths(): ControlPaths {
  const dir = process.env[CONTROL_DIR_ENV]
  if (!dir) throw new Error(`missing ${CONTROL_DIR_ENV}`)
  return {
    started: join(dir, "started.json"),
    result: join(dir, "result.json"),
    kill: join(dir, "kill"),
  }
}

function writeControlFile(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, content)
  renameSync(temporary, file)
}

/** The owner polls files, not an IPC channel: the OpenCode host process does not relay Node IPC. */
function writeStarted(control: ControlPaths, pgid?: number): void {
  try {
    writeControlFile(control.started, JSON.stringify(pgid !== undefined ? { pgid } : {}))
  } catch {
    // The owner is gone or its control directory was already removed.
  }
}

function writeResult(control: ControlPaths, result: LauncherResult): void {
  try {
    writeControlFile(control.result, JSON.stringify(result))
  } catch {
    // The owner is gone or its control directory was already removed.
  }
}

function readKillReason(control: ControlPaths): KillReason | undefined {
  if (!existsSync(control.kill)) return undefined
  try {
    const reason = readFileSync(control.kill, "utf8").trim()
    return reason === "timeout" || reason === "aborted" ? reason : undefined
  } catch {
    return undefined
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

interface ControlWatch {
  stop: () => void
}

/** Watches the owner's kill request and its liveness, since there is no IPC disconnect event. */
function watchControl(
  control: ControlPaths,
  events: { onKill: (reason: KillReason) => void; onOwnerDead: () => void },
): ControlWatch {
  const parsedOwner = Number(process.env[OWNER_PID_ENV])
  const ownerPid = Number.isInteger(parsedOwner) && parsedOwner > 0 ? parsedOwner : undefined
  let killSeen = false
  let ownerLost = false
  const timer = setInterval(() => {
    if (!killSeen) {
      const reason = readKillReason(control)
      if (reason) {
        killSeen = true
        events.onKill(reason)
      }
    }
    if (!ownerLost && ownerPid !== undefined && !processAlive(ownerPid)) {
      ownerLost = true
      events.onOwnerDead()
    }
  }, CONTROL_POLL_MS)
  return { stop: () => clearInterval(timer) }
}

function spawnCommand(spec: Spec, stdio: "inherit" | "pipe"): ChildProcess {
  const options = {
    cwd: spec.cwd,
    env: spec.env,
    windowsHide: true,
    // On POSIX the command needs its own process group so killing the group reaches its
    // descendants; on Windows detached children lose inherited stdio handles, and the
    // parent-pid tree walk does not need a new group.
    detached: process.platform !== "win32",
    ...(stdio === "inherit" ? { stdio: "inherit" as const } : { stdio: "pipe" as const }),
  }
  if (spec.shell) return spawn(spec.command ?? "", [], { ...options, shell: true })
  return spawn(spec.file ?? "", spec.args ?? [], { ...options, shell: false })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function cleanupDiagnostic(reason: string): string {
  return `containment cleanup could not be confirmed: ${reason}`
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function waitForClose(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish()
    }, timeoutMs)
    child.once("close", finish)
  })
}

/** Test-only: die hard once the trigger file exists, leaving its unit without cleanup. */
function crashForTest(spec: Spec): void {
  const trigger = spec.testLauncherCrash
  if (!trigger) return
  const crash = (): void => {
    try {
      process.kill(process.pid, "SIGKILL")
    } catch {
      process.exit(1)
    }
  }
  if (existsSync(trigger)) {
    crash()
    return
  }
  const timer = setInterval(() => {
    if (!existsSync(trigger)) return
    clearInterval(timer)
    crash()
  }, 20)
}

/** Resolves once buffered launcher output has been handed to the OS, so process.exit cannot drop it. */
function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || !stream.writable) return Promise.resolve()
  if (stream.writableLength === 0) return Promise.resolve()
  return new Promise((resolve) => {
    stream.write("", () => resolve())
  })
}

async function flushOutput(): Promise<void> {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)])
}

function posixManager(spec: Spec, control: ControlPaths): void {
  let killed: KillReason | undefined
  let ownerDead = false
  let exitInfo: ExitLike | undefined
  let starting = true
  let cleaning: Promise<void> | undefined

  const watch = watchControl(control, {
    onKill: (reason) => {
      if (killed || ownerDead) return
      killed = reason
      if (!starting) void beginCleanup()
    },
    onOwnerDead: () => {
      if (ownerDead) return
      ownerDead = true
      if (!starting) void beginCleanup()
    },
  })

  const child = spawnCommand(spec, spec.inherit ? "inherit" : "pipe")
  const pgid = child.pid
  if (pgid !== undefined) writeStarted(control, pgid)
  crashForTest(spec)
  if (spec.inherit !== true) {
    process.stdin.on("data", (chunk) => {
      try {
        child.stdin?.write(chunk)
      } catch {
        // The command stopped reading its input.
      }
    })
    process.stdin.on("end", () => {
      child.stdin?.end()
    })
    process.stdin.on("error", () => {})
    child.stdin?.on("error", () => {})
    child.stdout?.on("data", (chunk) => {
      process.stdout.write(chunk)
    })
    child.stderr?.on("data", (chunk) => {
      process.stderr.write(chunk)
    })
  }

  let spawnError: Error | undefined
  let childClosed = spec.inherit === true
  child.once("close", () => {
    childClosed = true
  })
  child.on("error", (error) => {
    spawnError = error
    if (!killed && !ownerDead) void beginCleanup()
  })
  child.on("exit", (code, signal) => {
    exitInfo = { code, signal }
    if (!killed && !ownerDead) void beginCleanup()
  })

  starting = false
  if (killed || ownerDead) void beginCleanup()

  function beginCleanup(): Promise<void> {
    if (cleaning) return cleaning
    cleaning = (async () => {
      const ownDeath = ownerDead || Boolean(killed)
      // Terminate the unit first: timeout, abort and owner death must not wait for the command.
      if (pgid !== undefined) killGroup(pgid)
      // The result still carries the command's exit detail, so let the killed command report it.
      if (!exitInfo && spawnError === undefined) await waitForExit(child, DRAIN_MS)
      const confirmed = await verifyGroupGone(pgid, spec.testCleanupFailure === true)
      if (!spec.inherit && !ownDeath && !childClosed) await waitForClose(child, DRAIN_MS)
      watch.stop()
      if (ownerDead) {
        process.exit(0)
      }
      const result: LauncherResult = {
        exitCode: exitInfo?.code ?? null,
        signal: exitInfo?.signal ?? (killed ? "SIGKILL" : null),
        ...(killed ? { killed } : {}),
        cleanupFailed: !confirmed.confirmed,
        ...(spawnError ? { spawnError: spawnError.message } : {}),
        ...(confirmed.confirmed ? {} : { cleanupDiagnostic: cleanupDiagnostic(confirmed.reason) }),
      }
      await flushOutput()
      writeResult(control, result)
      process.exit(0)
    })()
    return cleaning
  }
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL")
  } catch {
    // The group already ended.
  }
  try {
    process.kill(pgid, "SIGKILL")
  } catch {
    // The command already ended.
  }
}

async function verifyGroupGone(pgid: number | undefined, forceFailure: boolean): Promise<CleanupVerification> {
  if (pgid === undefined) {
    return forceFailure
      ? { confirmed: false, reason: "the command could not be started, so cleanup could not be confirmed" }
      : { confirmed: true }
  }
  const deadline = Date.now() + CLEANUP_DEADLINE_MS
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return { confirmed: false, reason: `process group ${pgid} still has live members` }
    await delay(25)
  }
  if (forceFailure) return { confirmed: false, reason: `process group ${pgid} could not be verified as empty` }
  return { confirmed: true }
}

interface HelperResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  cleanupFailed: boolean
  cleanupDiagnostic?: string
  spawnError?: string
}

function windowsManager(spec: Spec, control: ControlPaths): Promise<void> {
  return new Promise((resolve, reject) => {
    let killed: KillReason | undefined
    let ownerDead = false
    let starting = true
    let killSent = false
    const workDir = join(tmpdir(), `dev-rover-containment-job-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const resultFile = join(workDir, "result.json")
    const killFile = join(workDir, "kill")
    const startedFile = join(workDir, "started")
    mkdirSync(workDir, { recursive: true })
    let startedSent = false
    let startedTimer: NodeJS.Timeout | undefined
    const stopStartedWatch = (): void => {
      if (startedTimer !== undefined) clearTimeout(startedTimer)
      startedTimer = undefined
    }
    const watchStarted = (): void => {
      if (startedSent || ownerDead) return
      if (existsSync(startedFile)) {
        startedSent = true
        stopStartedWatch()
        writeStarted(control)
        crashForTest(spec)
        return
      }
      startedTimer = setTimeout(watchStarted, 10)
    }

    const cleanupWorkDir = (): void => {
      try {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      } catch {
        // A leftover work dir is reaped later; it must not keep the result from reaching the owner.
      }
    }
    const requestKill = (): void => {
      if (killSent) return
      killSent = true
      try {
        writeFileSync(killFile, "kill")
      } catch {
        // The helper may already have exited.
      }
    }

    const watch = watchControl(control, {
      onKill: (reason) => {
        if (killed || ownerDead) return
        killed = reason
        if (!starting) requestKill()
      },
      onOwnerDead: () => {
        if (ownerDead) return
        ownerDead = true
        if (!starting) requestKill()
      },
    })

    let helperPath: string
    try {
      helperPath = windowsJobHelperPath()
    } catch (error) {
      cleanupWorkDir()
      reject(error)
      return
    }

    const args = spec.args ?? []
    const helperEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DEV_ROVER_CONTAINMENT_SPEC: Buffer.from(JSON.stringify(spec), "utf8").toString("base64"),
      DEV_ROVER_CONTAINMENT_JOB_MODE: spec.shell ? "shell" : "file",
      DEV_ROVER_CONTAINMENT_JOB_TARGET: Buffer.from(spec.shell ? (spec.command ?? "") : (spec.file ?? ""), "utf8").toString("base64"),
      DEV_ROVER_CONTAINMENT_JOB_CWD: Buffer.from(spec.cwd, "utf8").toString("base64"),
      DEV_ROVER_CONTAINMENT_JOB_ARGS: Buffer.from(args.join("\0"), "utf8").toString("base64"),
      DEV_ROVER_CONTAINMENT_JOB_COMMAND: spec.command ?? "",
      DEV_ROVER_CONTAINMENT_JOB_RESULT: resultFile,
      DEV_ROVER_CONTAINMENT_JOB_KILL: killFile,
      DEV_ROVER_CONTAINMENT_JOB_STARTED: startedFile,
      DEV_ROVER_CONTAINMENT_JOB_MANAGER: String(process.pid),
      DEV_ROVER_CONTAINMENT_JOB_FORCE_FAIL: spec.testCleanupFailure === true ? "1" : "0",
    }

    const helper = spawn(helperPath, [], {
      cwd: spec.cwd,
      env: helperEnv,
      stdio: "inherit",
      windowsHide: true,
    })
    watchStarted()

    const finish = (): void => {
      stopStartedWatch()
      watch.stop()
      const outcome = readHelperResult(resultFile)
      cleanupWorkDir()
      if (ownerDead) {
        process.exit(0)
      }
      const result: LauncherResult = {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        ...(killed ? { killed } : {}),
        cleanupFailed: outcome.cleanupFailed,
        ...(outcome.spawnError ? { spawnError: outcome.spawnError } : {}),
        ...(outcome.cleanupDiagnostic ? { cleanupDiagnostic: outcome.cleanupDiagnostic } : {}),
      }
      void flushOutput().then(() => writeResult(control, result)).then(() => process.exit(0), () => process.exit(0))
    }

    let spawnError: Error | undefined
    helper.on("error", (error) => {
      spawnError = error
      stopStartedWatch()
      watch.stop()
      if (ownerDead) process.exit(0)
      void flushOutput().then(() => writeResult(control, {
        exitCode: null,
        signal: null,
        ...(killed ? { killed } : {}),
        cleanupFailed: true,
        cleanupDiagnostic: `containment cleanup could not be confirmed: the Windows containment helper could not start: ${error.message}`,
      })).then(() => process.exit(0), () => process.exit(0))
    })
    helper.on("exit", () => {
      if (spawnError) return
      finish()
    })

    starting = false
    if (killed || ownerDead) requestKill()
  })
}

function readHelperResult(resultFile: string): HelperResult {
  try {
    const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as Partial<HelperResult>
    return {
      exitCode: typeof parsed.exitCode === "number" ? parsed.exitCode : null,
      signal: parsed.signal ?? null,
      cleanupFailed: parsed.cleanupFailed === true,
      ...(typeof parsed.cleanupDiagnostic === "string" ? { cleanupDiagnostic: parsed.cleanupDiagnostic } : {}),
      ...(typeof parsed.spawnError === "string" ? { spawnError: parsed.spawnError } : {}),
    }
  } catch {
    return {
      exitCode: null,
      signal: null,
      cleanupFailed: true,
      cleanupDiagnostic: "the Windows containment helper did not report a result",
    }
  }
}

const spec = readSpec()
const control = readControlPaths()
if (IS_WINDOWS) await windowsManager(spec, control)
else posixManager(spec, control)