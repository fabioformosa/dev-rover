import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

export type DetectedBranchFrom = "origin-head" | "current-branch" | "fallback"

export interface DetectedBranch {
  branch: string
  from: DetectedBranchFrom
}

/**
 * The target branch read locally from the checkout, without running git or touching the network:
 * `origin/HEAD` first, then the current branch, falling back to `main`.
 */
export function detectLocalMainBranch(dir: string): DetectedBranch {
  const gitDir = resolveGitDir(dir)
  if (gitDir) {
    const commonDir = commonGitDir(gitDir)
    const originHead = readText(path.join(commonDir, "refs", "remotes", "origin", "HEAD")) ?? readText(path.join(gitDir, "refs", "remotes", "origin", "HEAD"))
    const originBranch = branchFromOriginHead(originHead)
    if (originBranch) return { branch: originBranch, from: "origin-head" }
    const head = readText(path.join(gitDir, "HEAD"))
    const current = branchFromHead(head)
    if (current) return { branch: current, from: "current-branch" }
  }
  return { branch: "main", from: "fallback" }
}

function resolveGitDir(dir: string): string | undefined {
  const dotGit = path.join(dir, ".git")
  let stats
  try {
    stats = statSync(dotGit)
  } catch {
    return undefined
  }
  if (stats.isDirectory()) return dotGit
  const content = readText(dotGit)
  if (!content) return undefined
  const match = /^gitdir:\s*(\S.*)$/m.exec(content)
  if (!match) return undefined
  return path.resolve(dir, match[1]!.trim())
}

function commonGitDir(gitDir: string): string {
  const common = readText(path.join(gitDir, "commondir"))
  if (!common) return gitDir
  return path.resolve(gitDir, common.trim())
}

function branchFromOriginHead(content: string | undefined): string | undefined {
  if (!content) return undefined
  const match = /^ref:\s*refs\/remotes\/origin\/(.+)$/m.exec(content.trim())
  return match?.[1]?.trim() || undefined
}

function branchFromHead(content: string | undefined): string | undefined {
  if (!content) return undefined
  const match = /^ref:\s*refs\/heads\/(.+)$/m.exec(content.trim())
  return match?.[1]?.trim() || undefined
}

function readText(file: string): string | undefined {
  try {
    if (!existsSync(file)) return undefined
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}
