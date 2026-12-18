import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, rmSync, statSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { exec } from "./exec.ts"

/**
 * What a check sees of a worktree: the tree of every tracked and untracked file, ignored ones
 * excepted, with the changes not committed yet. Two worktrees with the same files give the same
 * fingerprint, whatever their commits. A copy of the worktree's index keeps it cheap: only the
 * files whose stat changed are hashed again, and the real index is never touched.
 */
export async function contentFingerprint(dir: string, signal?: AbortSignal): Promise<string> {
  const git = async (args: string[], env: Record<string, string> = {}) => {
    const result = await exec("git", args, { cwd: dir, env: { GIT_TERMINAL_PROMPT: "0", ...env }, timeout: 5 * 60_000, ...(signal ? { signal } : {}) })
    if (result.code !== 0) {
      // A killed command leaves the part of its output it managed to write: reporting that as the
      // reason would point at the wrong thing (a stop looked like a broken index).
      let why = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-3).join(" ")
      if (result.killed === "timeout") why = "timed out"
      else if (result.killed === "aborted") why = "the run was stopped"
      throw new Error(`git ${args[0]} failed in ${dir}: ${why}`)
    }
    return result.stdout.trim()
  }
  const index = path.resolve(dir, await git(["rev-parse", "--git-path", "index"]))
  const temp = path.join(tmpdir(), `dev-rover-index-${randomUUID()}`)
  try {
    if (existsSync(index)) {
      // Keep the copied index's timestamp: a fresh mtime would look newer than a file edited in
      // the same timestamp tick, letting git trust its cached stat and miss the edit.
      const times = statSync(index)
      copyFileSync(index, temp)
      utimesSync(temp, times.atime, times.mtime)
    }
    await git(["add", "--all", "--", "."], { GIT_INDEX_FILE: temp })
    return await git(["write-tree"], { GIT_INDEX_FILE: temp })
  } finally {
    rmSync(temp, { force: true })
  }
}
