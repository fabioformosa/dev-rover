import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/** Stable lock name for a checkout path, including complete Unicode code points. */
export function hash(text: string): string {
  let value = 0
  for (const char of text) value = (value * 31 + char.codePointAt(0)!) >>> 0
  return value.toString(16)
}

/** The environment variable an orchestrator sets for the child suites it owns. */
export const SUITE_TOKEN_ENV = "DEV_ROVER_SUITE_TOKEN"

interface HeldLock {
  pid: number
  startedAt: string
  root: string
  token?: string
}

export interface AcquiredSuiteLock {
  ok: true
  lockFile: string
  token: string
  release(): void
}

export interface RefusedSuiteLock {
  ok: false
  reason: string
}

export type SuiteLockResult = AcquiredSuiteLock | RefusedSuiteLock

/** The lock file a checkout owns, under the system temp folder. */
export function lockFileFor(root = process.cwd(), temp = tmpdir()): string {
  return path.join(temp, `dev-rover-suite-${hash(root)}.lock`)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readHeld(lockFile: string, root: string): HeldLock | undefined {
  if (!existsSync(lockFile)) return undefined
  try {
    const held = JSON.parse(readFileSync(lockFile, "utf8")) as HeldLock
    if (held.root !== root) return undefined
    // Windows recycles pids: a lock older than any suite is stale even if that pid is alive again.
    if (Date.now() - Date.parse(held.startedAt) > 2 * 60 * 60_000) {
      rmSync(lockFile, { force: true })
      return undefined
    }
    process.kill(held.pid, 0)
    return held
  } catch {
    // A lock whose process is gone is not a lock.
    rmSync(lockFile, { force: true })
    return undefined
  }
}

/**
 * `wx` makes the lock creation itself the mutual exclusion; a lock from a dead process is removed.
 * The orchestrator and a normal suite both claim the same lock, so an external suite and an
 * orchestrator can never share a checkout at once.
 */
export function acquireSuiteLock(options: { root?: string; force?: boolean; log?: (line: string) => void } = {}): SuiteLockResult {
  const root = options.root ?? process.cwd()
  const force = options.force ?? false
  const log = options.log ?? (() => {})
  const lockFile = lockFileFor(root)
  const token = randomUUID()
  const content = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), root, token })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile, content, { flag: "wx" })
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        rmSync(lockFile, { force: true })
        process.off("exit", release)
        process.off("SIGINT", onSignal)
        process.off("SIGTERM", onSignal)
      }
      const onSignal = (): void => {
        release()
        process.exit(130)
      }
      process.on("exit", release)
      process.on("SIGINT", onSignal)
      process.on("SIGTERM", onSignal)
      return { ok: true, lockFile, token, release }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const running = readHeld(lockFile, root)
      if (running && !force) {
        return {
          ok: false,
          reason: `another suite is running in this checkout (pid ${running.pid}, since ${running.startedAt}). Wait for it, or pass --force.`,
        }
      }
      if (running) log(`--force: taking the lock from pid ${running.pid}`)
      rmSync(lockFile, { force: true })
    }
  }
  return { ok: false, reason: "could not take the suite lock" }
}

/**
 * True when this suite was started by an orchestrator that holds the checkout's lock: its token
 * matches the lock the live orchestrator process wrote for this root. A child never steals or
 * releases that lock, and may run beside its sibling shards.
 */
export function isOrchestratorChild(root = process.cwd(), env: NodeJS.ProcessEnv = process.env): boolean {
  const token = env[SUITE_TOKEN_ENV]
  if (!token) return false
  const lockFile = lockFileFor(root)
  if (!existsSync(lockFile)) return false
  try {
    const held = JSON.parse(readFileSync(lockFile, "utf8")) as HeldLock
    if (held.root !== root || held.token !== token) return false
    if (Date.now() - Date.parse(held.startedAt) > 2 * 60 * 60_000) return false
    return alive(held.pid)
  } catch {
    return false
  }
}

/** Resolves a `.git` file pointer, or undefined when the checkout uses a normal `.git` directory. */
function pointerGitDir(root: string): string | undefined {
  const pointer = readFileSync(path.join(root, ".git"), "utf8")
  const match = /^gitdir:\s*(.+)$/m.exec(pointer)
  return match ? path.resolve(root, match[1]!.trim()) : undefined
}

/** True when this checkout is a linked worktree rather than the main one (`git worktree add`). */
export function isLinkedWorktree(root: string, gitExecutable: string): boolean {
  try {
    const dotGit = path.join(root, ".git")
    if (statSync(dotGit).isDirectory()) return false
    const gitDir = pointerGitDir(root)
    // Linked worktrees point at `<common>/worktrees/<name>` with a `commondir` back-reference;
    // submodules and unusual layouts fall through to git.
    if (gitDir && path.basename(path.dirname(gitDir)) === "worktrees" && existsSync(path.join(gitDir, "commondir"))) return true
  } catch {
    // Not a checkout with a readable `.git` entry: let git decide.
  }
  const gitDir = execFileSync(gitExecutable, ["rev-parse", "--git-dir"], { cwd: root, encoding: "utf8" }).trim()
  const common = execFileSync(gitExecutable, ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim()
  return path.resolve(root, gitDir) !== path.resolve(root, common)
}

/**
 * The first run worktree of this repository that is being written right now, if any.
 *
 * A stopped run leaves its worktree behind on purpose: only a change younger than the 15-minute
 * window means someone is working there now.
 */
export function activeRun(root: string, gitExecutable: string, now = Date.now()): string | undefined {
  try {
    const dotGit = path.join(root, ".git")
    let common = dotGit
    if (!statSync(dotGit).isDirectory()) {
      const gitDir = pointerGitDir(root)
      if (gitDir) {
        try {
          const relative = readFileSync(path.join(gitDir, "commondir"), "utf8").trim()
          if (relative) common = path.resolve(gitDir, relative)
        } catch {
          // A non-worktree pointer has no commondir: keep the pointer directory.
          common = gitDir
        }
      }
    }
    // No linked worktrees exist at all: nothing can be a dirty dev-rover run worktree.
    if (statSync(common).isDirectory()) {
      let linked: string[] = []
      try {
        linked = readdirSync(path.join(common, "worktrees"))
      } catch {
        // Git creates the worktrees directory only when a linked worktree exists.
      }
      if (linked.length === 0) return undefined
    }
  } catch {
    // Missing or unusual worktree metadata: fall back to git worktree list.
  }
  const listed = execFileSync(gitExecutable, ["worktree", "list", "--porcelain"], { cwd: root, encoding: "utf8" })
  const worktrees = listed
    .split("\n\n")
    .map((block) => block.split("\n"))
    .map((lines) => ({
      path: lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? "",
      branch: lines.find((line) => line.startsWith("branch "))?.slice("branch ".length) ?? "",
    }))
    .filter((entry) => entry.path && entry.branch.startsWith("refs/heads/dev-rover/") && path.resolve(entry.path) !== path.resolve(root))
  for (const worktree of worktrees) {
    if (!existsSync(worktree.path)) continue
    const newest = newestChange(worktree.path, root, gitExecutable)
    if (newest !== undefined && now - newest < 15 * 60_000) return worktree.path
  }
  return undefined
}

/** The modification time of the newest file git reports as changed, if the worktree is dirty. */
function newestChange(worktree: string, root: string, gitExecutable: string): number | undefined {
  const status = execFileSync(gitExecutable, ["-C", worktree, "status", "--porcelain", "-z"], { cwd: root, encoding: "utf8" })
  const paths = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3).replace(/^"|"$/g, ""))
  let newest: number | undefined
  for (const file of paths) {
    try {
      const time = statSync(path.join(worktree, file)).mtimeMs
      newest = newest === undefined ? time : Math.max(newest, time)
    } catch {
      // A file deleted by the run is itself recent enough: git listed it a moment ago.
      newest = Date.now()
    }
  }
  return newest
}
