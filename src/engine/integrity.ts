import type { Finding } from "./types.ts"

/**
 * Ways an agent can get to green without fixing anything, from the
 * constraint-driven-development skill. Any of them on an added line is a MUST-FIX.
 */
const SUPPRESSIONS: Array<[RegExp, string]> = [
  [/@ts-(ignore|nocheck|expect-error)\b/, "type-check suppression added"],
  [/eslint-disable/, "lint suppression added"],
  [/NOSONAR/, "static-analysis suppression added"],
  [/@(Disabled|Ignore)\b/, "test disabled"],
  [/\b(it|test|describe)\.(skip|todo)\(|\bx(it|describe|test)\(/, "test skipped"],
  [/pytest\.mark\.skip|@unittest\.skip/, "test skipped"],
]

const TEST_DIRECTORY = /(^|\/)(tests?|__tests__|spec)\//i
const TEST_FILE_NAME = /\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|Test\.(java|kt)$/i
const ASSERTION = /\b(assert\w*|expect)\s*[.(]/

function isTestFile(path: string): boolean {
  return TEST_DIRECTORY.test(path) || TEST_FILE_NAME.test(path)
}

export function integrityFindings(diff: string): Finding[] {
  const findings: Finding[] = []
  for (const file of splitFiles(diff)) {
    if (file.deleted && isTestFile(file.path)) {
      findings.push(finding(file.path, "test file deleted"))
      continue
    }
    for (const line of file.added) {
      const match = SUPPRESSIONS.find(([pattern]) => pattern.test(line))
      if (match) findings.push(finding(file.path, match[1], line.trim()))
    }
    if (isTestFile(file.path)) {
      const removed = file.removed.filter((line) => ASSERTION.test(line)).length
      const added = file.added.filter((line) => ASSERTION.test(line)).length
      if (removed > added) findings.push(finding(file.path, `${removed - added} assertion(s) removed from a test file`))
    }
  }
  return findings
}

function finding(location: string, title: string, detail?: string): Finding {
  return { severity: "MUST-FIX", title, location, source: "integrity-guard", ...(detail ? { detail } : {}) }
}

/**
 * The paths a unified diff touches, from the file headers: what a review reads as its delta.
 * Deleted files count as touched.
 */
export function changedPaths(diff: string): string[] {
  return splitFiles(diff).map((file) => file.path)
}

interface FileDiff {
  path: string
  deleted: boolean
  added: string[]
  removed: string[]
}

function splitFiles(diff: string): FileDiff[] {
  const files: FileDiff[] = []
  let current: FileDiff | undefined
  let inHunk = false
  for (const line of diff.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (header) {
      current = { path: header[2]!, deleted: false, added: [], removed: [] }
      files.push(current)
      inHunk = false
      continue
    }
    if (!current) continue
    if (line.startsWith("@@")) inHunk = true
    else if (!inHunk) {
      if (line.startsWith("deleted file mode")) current.deleted = true
    } else if (line.startsWith("+")) current.added.push(line.slice(1))
    else if (line.startsWith("-")) current.removed.push(line.slice(1))
  }
  return files
}
