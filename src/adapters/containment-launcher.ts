/**
 * The process-tree containment launcher.
 *
 * It is spawned once per contained unit by `containment.ts`. It owns the actual command and every
 * process that remains in the command's process tree:
 * - POSIX: the command runs in its own process group and the launcher kills the whole group.
 * - Windows: a keeper process is the parent of the command so `taskkill /T` can still reach the
 *   command's descendants after the command itself has exited.
 *
 * The owner keeps an IPC channel to the launcher. When the owner dies hard the channel disconnects
 * and the launcher terminates its unit without further action. Nested units each have their own
 * launcher and compose: the outer tree kill or the inner owner-death disconnect ends both.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"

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
}

interface LauncherResult {
  exitCode: number | null
  signal: string | null
  killed?: KillReason
  cleanupFailed: boolean
  cleanupDiagnostic?: string
  spawnError?: string
}

interface OwnerMessage {
  type: "kill"
  reason: KillReason
}

interface KeeperMessage {
  type: "exit"
  code: number | null
  signal: NodeJS.Signals | null
}

type CleanupVerification = { confirmed: true } | { confirmed: false; reason: string }

const CLEANUP_DEADLINE_MS = 8_000
const DRAIN_MS = 500
const IS_WINDOWS = process.platform === "win32"

const spec = readSpec()
if (process.argv.includes("--keeper")) keeperMain(spec)
else if (IS_WINDOWS) void windowsManager(spec)
else posixManager(spec)

function readSpec(): Spec {
  const encoded = process.env.DEV_ROVER_CONTAINMENT_SPEC
  if (!encoded) throw new Error("missing DEV_ROVER_CONTAINMENT_SPEC")
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Spec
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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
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

function sendResult(result: LauncherResult): Promise<void> {
  return new Promise((resolve) => {
    if (typeof process.send !== "function" || !process.connected) {
      resolve()
      return
    }
    process.send({ type: "result", result }, () => resolve())
  })
}

async function posixManager(spec: Spec): Promise<void> {
  let killed: KillReason | undefined
  let ownerDead = false
  let exitInfo: ExitLike | undefined
  let starting = true
  let cleaning: Promise<void> | undefined
  let resolveMainExit: (() => void) | undefined
  const mainExited = new Promise<void>((resolve) => {
    resolveMainExit = resolve
  })

  process.on("message", (message: OwnerMessage) => {
    if (message?.type !== "kill") return
    killed = message.reason
    if (!starting) void beginCleanup()
  })
  process.on("disconnect", () => {
    ownerDead = true
    if (!starting) void beginCleanup()
  })

  const child = spawnCommand(spec, spec.inherit ? "inherit" : "pipe")
  const pgid = child.pid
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
    resolveMainExit?.()
    if (!killed && !ownerDead) void beginCleanup()
  })
  child.on("exit", (code, signal) => {
    exitInfo = { code, signal }
    resolveMainExit?.()
    if (!killed && !ownerDead) void beginCleanup()
  })

  starting = false
  if (killed || ownerDead) void beginCleanup()

  function beginCleanup(): Promise<void> {
    if (cleaning) return cleaning
    cleaning = (async () => {
      const ownDeath = ownerDead || Boolean(killed)
      if (ownDeath && !exitInfo && spawnError === undefined) await waitForExit(child, 2_000)
      if (pgid !== undefined) killGroup(pgid)
      const confirmed = await verifyGroupGone(pgid, spec.testCleanupFailure === true)
      if (!spec.inherit && !ownDeath && !childClosed) await waitForClose(child, DRAIN_MS)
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
      await sendResult(result)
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

function keeperMain(spec: Spec): void {
  const child = spawnCommand(spec, "inherit")
  process.on("disconnect", () => {
    if (child.pid !== undefined && processAlive(child.pid)) killUnitWindows(process.pid ?? child.pid)
    process.exit(0)
  })
  child.on("error", (error) => {
    sendKeeper({ type: "exit", code: 1, signal: null, error: error.message })
  })
  child.on("exit", (code, signal) => {
    sendKeeper({ type: "exit", code, signal })
  })
}

function sendKeeper(message: KeeperMessage & { error?: string }): void {
  if (typeof process.send === "function" && process.connected) process.send(message)
}

async function windowsManager(spec: Spec): Promise<void> {
  let killed: KillReason | undefined
  let ownerDead = false
  let exitInfo: ExitLike | undefined
  let starting = true
  let cleaning: Promise<void> | undefined
  let keeperError: string | undefined
  let keeperExited = false
  let resolveKeeperExit: (() => void) | undefined
  const keeperGone = new Promise<void>((resolve) => {
    resolveKeeperExit = resolve
  })

  process.on("message", (message: OwnerMessage) => {
    if (message?.type !== "kill") return
    killed = message.reason
    if (!starting) void beginCleanup()
  })
  process.on("disconnect", () => {
    ownerDead = true
    if (!starting) void beginCleanup()
  })

  const keeper = spawn(process.execPath, [process.argv[1]!, "--keeper"], {
    cwd: spec.cwd,
    env: { ...process.env, DEV_ROVER_CONTAINMENT_SPEC: Buffer.from(JSON.stringify(spec), "utf8").toString("base64") },
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    windowsHide: true,
  })
  const keeperPid = keeper.pid

  keeper.on("message", (message: KeeperMessage & { error?: string }) => {
    if (message?.type !== "exit") return
    if (message.error) keeperError = message.error
    exitInfo = { code: message.code, signal: message.signal }
    if (!killed && !ownerDead) void beginCleanup()
  })
  keeper.on("error", (error) => {
    keeperError = error.message
    keeperExited = true
    resolveKeeperExit?.()
    if (!killed && !ownerDead) void beginCleanup()
  })
  keeper.on("exit", () => {
    keeperExited = true
    resolveKeeperExit?.()
  })

  starting = false
  if (killed || ownerDead) void beginCleanup()

  function beginCleanup(): Promise<void> {
    if (cleaning) return cleaning
    cleaning = (async () => {
      const ownDeath = ownerDead || Boolean(killed)
      const confirmed = await killTreeVerified(keeperPid, keeperGone, spec.testCleanupFailure === true)
      if (ownerDead) process.exit(0)
      if (keeperError && exitInfo === undefined && !killed) {
        // The keeper itself failed to start the command.
      }
      const result: LauncherResult = {
        exitCode: exitInfo?.code ?? null,
        signal: exitInfo?.signal ?? (killed ? "SIGKILL" : null),
        ...(killed ? { killed } : {}),
        cleanupFailed: !confirmed.confirmed,
        ...(keeperError && !killed ? { spawnError: keeperError } : {}),
        ...(confirmed.confirmed ? {} : { cleanupDiagnostic: cleanupDiagnostic(confirmed.reason) }),
      }
      await sendResult(result)
      process.exit(0)
    })()
    return cleaning
  }
  void keeperExited
}

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows"
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
}

/**
 * Snapshot every descendant of `rootPid`, stop each captured pid (and the root), then verify none
 * remains. A single `taskkill /T` can miss descendants when an intermediate process dies during
 * traversal, which matters for nested units; the snapshot is taken before any process is stopped.
 */
function killUnitWindows(rootPid: number): { confirmed: boolean; remaining: number } {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$root = ${rootPid}
$self = $PID
$procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)
$targets = New-Object System.Collections.Generic.List[int]
$frontier = New-Object System.Collections.Generic.List[int]
$frontier.Add($root)
while ($frontier.Count -gt 0) {
  $next = New-Object System.Collections.Generic.List[int]
  foreach ($p in $procs) {
    if ($frontier -contains [int]$p.ParentProcessId) {
      $id = [int]$p.ProcessId
      if (-not $targets.Contains($id) -and $id -ne $root) {
        $targets.Add($id)
        $next.Add($id)
      }
    }
  }
  $frontier = $next
}
$all = New-Object System.Collections.Generic.List[int]
foreach ($id in $targets) { $all.Add($id) }
$all.Add($root)
foreach ($id in $all) {
  if ($id -ne $self) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
}
$deadline = (Get-Date).AddSeconds(5)
do {
  $alive = @()
  foreach ($id in $all) {
    if ($id -ne $self -and (Get-Process -Id $id -ErrorAction SilentlyContinue)) { $alive += $id }
  }
  if ($alive.Count -eq 0) { break }
  Start-Sleep -Milliseconds 50
} while ((Get-Date) -lt $deadline)
if ($alive.Count -gt 0) { Write-Output ("remaining:" + ($alive -join ",")); exit 1 }
exit 0
`
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  const result = spawnSync(powershellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8",
    windowsHide: true,
    timeout: CLEANUP_DEADLINE_MS + 5_000,
  })
  if (result.error || result.status === null) {
    // Fallback when Windows PowerShell is unavailable: at least end the root tree.
    spawnSync("taskkill", ["/PID", String(rootPid), "/T", "/F"], { encoding: "utf8", windowsHide: true })
    return { confirmed: false, remaining: processAlive(rootPid) ? 1 : 0 }
  }
  if (result.status !== 0) {
    const match = /remaining:([0-9,]+)/.exec(result.stdout ?? "")
    const remaining = match ? match[1]!.split(",").filter(Boolean).length : 1
    return { confirmed: false, remaining }
  }
  return { confirmed: true, remaining: 0 }
}

async function killTreeVerified(pid: number | undefined, gone: Promise<void>, forceFailure: boolean): Promise<CleanupVerification> {
  if (pid === undefined) {
    return forceFailure
      ? { confirmed: false, reason: "the command could not be started, so cleanup could not be confirmed" }
      : { confirmed: true }
  }
  const outcome = killUnitWindows(pid)
  const deadline = Date.now() + CLEANUP_DEADLINE_MS
  await Promise.race([gone, delay(Math.max(0, deadline - Date.now()))])
  while (processAlive(pid)) {
    if (Date.now() >= deadline) return { confirmed: false, reason: `process tree ${pid} still has live members` }
    await delay(25)
  }
  if (!outcome.confirmed) {
    return { confirmed: false, reason: outcome.remaining > 0 ? `${outcome.remaining} process(es) in tree ${pid} could not be terminated` : `process tree ${pid} could not be verified as empty` }
  }
  if (forceFailure) return { confirmed: false, reason: `process tree ${pid} could not be verified as empty` }
  return { confirmed: true }
}
