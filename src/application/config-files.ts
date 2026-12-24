import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { hubRepoFile } from "../config/load.ts"
import type { ConfigFileId, ConfigRevisions } from "../ui/contracts/index.ts"

/** The exact UTF-8 content revision the UI sends back with a save. */
export function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/** Reads a UTF-8 file, returning undefined only when it does not exist. */
export function readTextIfExists(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

export function revisionOfText(text: string | undefined): string | null {
  return text === undefined ? null : contentHash(text)
}

export function revisionOfFile(file: string): string | null {
  if (!existsSync(file)) return null
  return contentHash(readFileSync(file, "utf8"))
}

export interface WritableFilePaths {
  readonly project: string
  readonly hub?: string
  readonly repo?: string
  readonly gitignore: string
}

/** Resolves the fixed writable file paths for the selected project/repository; never from client input. */
export function writableFilePaths(projectDir: string, repoDir?: string, repoName?: string): WritableFilePaths {
  const hub = repoName ? pathForHub(projectDir, repoName) : undefined
  return {
    project: projectPath(projectDir),
    ...(hub ? { hub } : {}),
    ...(repoDir ? { repo: repoPath(repoDir) } : {}),
    gitignore: gitignorePath(projectDir),
  }
}

function projectPath(projectDir: string): string {
  return path.join(projectDir, ".dev-rover", "config.jsonc")
}

function repoPath(repoDir: string): string {
  return path.join(repoDir, ".dev-rover", "repo.jsonc")
}

function gitignorePath(projectDir: string): string {
  return path.join(projectDir, ".gitignore")
}

function pathForHub(projectDir: string, repoName: string): string {
  return hubRepoFile(projectDir, repoName)
}

/** Current revisions of the writable files; files absent or not applicable are null. */
export function revisionsFor(paths: WritableFilePaths): ConfigRevisions {
  return {
    project: revisionOfFile(paths.project),
    hub: paths.hub ? revisionOfFile(paths.hub) : null,
    repo: paths.repo ? revisionOfFile(paths.repo) : null,
    gitignore: revisionOfFile(paths.gitignore),
  }
}

export function fileIdOfPath(paths: WritableFilePaths, file: string): ConfigFileId | undefined {
  if (file === paths.project) return "project"
  if (paths.hub && file === paths.hub) return "hub"
  if (paths.repo && file === paths.repo) return "repo"
  if (file === paths.gitignore) return "gitignore"
  return undefined
}

export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|\n|\r/)
  if (lines.at(-1) === "") lines.pop()
  return lines
}

/** A line-level unified-style diff over exact UTF-8 text, with stable context lines. */
export function textDiff(source: string, before: string | undefined, after: string | undefined): string {
  const oldLines = before === undefined ? [] : splitLines(before)
  const newLines = after === undefined ? [] : splitLines(after)
  const header = [
    `--- ${source}${before === undefined ? " (missing)" : ""}`,
    `+++ ${source}${after === undefined ? " (removed)" : ""}`,
  ]
  const operations = diffOperations(oldLines, newLines)
  if (operations.length === 0) return header.join("\n")
  return [...header, ...operations.map((operation) => `${operation.kind}${operation.line}`)].join("\n")
}

interface DiffOperation {
  readonly kind: " " | "-" | "+"
  readonly line: string
}

function diffOperations(oldLines: readonly string[], newLines: readonly string[]): DiffOperation[] {
  const oldCount = oldLines.length
  const newCount = newLines.length
  // Keep memory bounded for unexpectedly large configuration files.
  if (oldCount * newCount > 4_000_000) {
    return [
      ...oldLines.map((line): DiffOperation => ({ kind: "-", line })),
      ...newLines.map((line): DiffOperation => ({ kind: "+", line })),
    ]
  }
  const table: number[][] = Array.from({ length: oldCount + 1 }, () => new Array<number>(newCount + 1).fill(0))
  for (let i = oldCount - 1; i >= 0; i--) {
    for (let j = newCount - 1; j >= 0; j--) {
      table[i]![j] = oldLines[i] === newLines[j]
        ? table[i + 1]![j + 1]! + 1
        : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const operations: DiffOperation[] = []
  let i = 0
  let j = 0
  while (i < oldCount && j < newCount) {
    if (oldLines[i] === newLines[j]) {
      operations.push({ kind: " ", line: oldLines[i]! })
      i++
      j++
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      operations.push({ kind: "-", line: oldLines[i]! })
      i++
    } else {
      operations.push({ kind: "+", line: newLines[j]! })
      j++
    }
  }
  while (i < oldCount) operations.push({ kind: "-", line: oldLines[i++]! })
  while (j < newCount) operations.push({ kind: "+", line: newLines[j++]! })
  return operations
}
