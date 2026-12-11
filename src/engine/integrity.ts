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
const TEST_CALL = /(?:^|[^\w.$])(?:it|test)\s*\(/g
const TEST_TITLE = /^(?:"([^"]*)"|'([^']*)'|`([^`]*)`)\s*[,)]/

function isTestFile(path: string): boolean {
  return TEST_DIRECTORY.test(path) || TEST_FILE_NAME.test(path)
}

/**
 * The literal titles of the `it(...)`/`test(...)` calls on one line, and whether every call had one.
 * A template's raw source is its title, `${...}` included, so an interpolated title moves only when
 * the same text reappears. A computed title (`it(name, ...)`) yields no title at all and makes the
 * line incomplete, so hiding one behind a variable is not taken as a move.
 */
// Stopgap: #65 replaces title matching with a content rule.
function testTitles(line: string): { titles: string[]; complete: boolean } {
  const titles: string[] = []
  let complete = true
  for (const call of line.matchAll(TEST_CALL)) {
    const literal = TEST_TITLE.exec(line.slice(call.index + call[0].length))
    const title = literal?.[1] ?? literal?.[2] ?? literal?.[3]
    if (title === undefined) complete = false
    else titles.push(title)
  }
  return { titles, complete }
}

function assertionCount(lines: string[]): number {
  return lines.filter((line) => ASSERTION.test(line)).length
}

/** Collect the literal titles every line carries, ignoring computed ones. */
function addTitles(target: Set<string>, lines: string[]): void {
  for (const line of lines) {
    for (const title of testTitles(line).titles) target.add(title)
  }
}

/** The literal titles of a deleted file, or undefined when one of its tests has no literal title. */
function removedTitles(file: FileDiff): string[] | undefined {
  const titles: string[] = []
  for (const line of file.removed) {
    const found = testTitles(line)
    if (!found.complete) return undefined
    titles.push(...found.titles)
  }
  return titles
}

/**
 * Whether a deleted test file is a move: every title it removed reappears in a test file's added
 * lines, and the diff adds at least as many assertions as the file removed. Without a title there
 * is nothing to relate the two sides, so an empty deletion stays a deletion.
 */
function isMove(file: FileDiff, movedTitles: Set<string>, addedAssertions: number): boolean {
  const titles = removedTitles(file)
  if (titles === undefined || titles.length === 0 || !titles.every((title) => movedTitles.has(title))) return false
  return addedAssertions >= assertionCount(file.removed)
}

function suppressionFindings(file: FileDiff): Finding[] {
  const findings: Finding[] = []
  for (const line of file.added) {
    const match = SUPPRESSIONS.find(([pattern]) => pattern.test(line))
    if (match) findings.push(finding(file.path, match[1], line.trim()))
  }
  return findings
}

function fileFindings(file: FileDiff, movedTitles: Set<string>, addedAssertions: number): Finding[] {
  if (file.deleted && isTestFile(file.path)) {
    return isMove(file, movedTitles, addedAssertions) ? [] : [finding(file.path, "test file deleted")]
  }
  const findings = suppressionFindings(file)
  if (isTestFile(file.path)) {
    const removed = assertionCount(file.removed)
    const added = assertionCount(file.added)
    if (removed > added) findings.push(finding(file.path, `${removed - added} assertion(s) removed from a test file`))
  }
  return findings
}

export function integrityFindings(diff: string): Finding[] {
  const files = splitFiles(diff)
  // A move is judged against the whole diff, so every test-file addition is collected first.
  const movedTitles = new Set<string>()
  let addedAssertions = 0
  for (const file of files) {
    if (!isTestFile(file.path)) continue
    addedAssertions += assertionCount(file.added)
    addTitles(movedTitles, file.added)
  }
  return files.flatMap((file) => fileFindings(file, movedTitles, addedAssertions))
}

function finding(location: string, title: string, detail?: string): Finding {
  return { severity: "MUST-FIX", title, location, source: "integrity-guard", ...(detail ? { detail } : {}) }
}

/** One changed span of the previous side of a diff: 1-based, inclusive. */
export type LineRange = [start: number, end: number]

/**
 * The line ranges each file's hunks changed on the **old** side: the lines of the previous head, which
 * is the version a finding's location refers to. A caller that decides whether a line changed must not
 * guess: an unreadable file or hunk header yields no ranges at all, never a partial answer.
 */
export function changedLineRanges(diff: string): Map<string, LineRange[]> | undefined {
  const ranges = new Map<string, LineRange[]>()
  const lines = diff.split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    if (!lines[index]!.startsWith("diff --git ")) {
      index++
      continue
    }
    const block = readFileBlock(lines, index)
    if (block === undefined) return undefined
    for (const path of block.paths) ranges.set(path, [...(ranges.get(path) ?? []), ...block.ranges])
    index = block.end
  }
  return ranges
}

/** One `diff --git` block: its paths, the old-side ranges of its hunks, and where the next block starts. */
function readFileBlock(lines: string[], start: number): { paths: string[]; ranges: LineRange[]; end: number } | undefined {
  let index = start + 1
  const from: string[] = []
  const to: string[] = []
  while (index < lines.length && !lines[index]!.startsWith("diff --git ") && !lines[index]!.startsWith("@@")) {
    const line = lines[index]!
    if (line.startsWith("--- ")) from.push(line.slice(4))
    else if (line.startsWith("+++ ")) to.push(line.slice(4))
    index++
  }
  const parsed = parseFilePaths(lines[start]!.slice("diff --git ".length), from, to)
  if (parsed === undefined) return undefined
  const hunks = readHunks(lines, index)
  if (hunks === undefined) return undefined
  return { paths: [...new Set(parsed)], ranges: hunks.ranges, end: hunks.end }
}

/** The old-side ranges of the hunks from `start`, until the next file block. Undefined if one is unreadable. */
function readHunks(lines: string[], start: number): { ranges: LineRange[]; end: number } | undefined {
  const ranges: LineRange[] = []
  let index = start
  while (index < lines.length && !lines[index]!.startsWith("diff --git ")) {
    const line = lines[index]!
    if (line.startsWith("@@")) {
      const range = parseOldRange(line)
      if (range === undefined) return undefined
      if (range) ranges.push(range)
    }
    index++
  }
  return { ranges, end: index }
}

/** The old-side span of one hunk header: `@@ -12,3 +12,4 @@`, undefined when it cannot be read. */
function parseOldRange(header: string): LineRange | undefined | null {
  const match = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(header)
  if (!match) return undefined
  const start = Number(match[1])
  const count = match[2] === undefined ? 1 : Number(match[2])
  // A pure insertion (`-10,0`) removed no old line: it covers nothing.
  return count === 0 ? null : [start, start + count - 1]
}

/**
 * The paths a unified diff touches, from its file headers. Undefined when a header cannot be read
 * with certainty: git quotes unusual paths, and an unquoted path may itself contain the " b/"
 * separator, so a caller that reads a diff must not guess. Deleted files count as touched.
 */
export function changedPaths(diff: string): string[] | undefined {
  const paths: string[] = []
  const lines = diff.split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const header = lines[index]!
    if (!header.startsWith("diff --git ")) {
      index++
      continue
    }
    const start = index
    index++
    const from: string[] = []
    const to: string[] = []
    // The ---/+++ pair names each side without ambiguity. A hunk may contain lines that look like
    // it, so the scan stops at the first @@.
    while (index < lines.length && !lines[index]!.startsWith("diff --git ") && !lines[index]!.startsWith("@@")) {
      const line = lines[index]!
      if (line.startsWith("--- ")) from.push(line.slice(4))
      else if (line.startsWith("+++ ")) to.push(line.slice(4))
      index++
    }
    const parsed = parseFilePaths(lines[start]!.slice("diff --git ".length), from, to)
    if (parsed === undefined) return undefined
    paths.push(...parsed)
  }
  return [...new Set(paths)]
}

function parseFilePaths(header: string, from: string[], to: string[]): string[] | undefined {
  const sides: Array<[string, string]> = [
    ...from.map((payload): [string, string] => [payload, "a/"]),
    ...to.map((payload): [string, string] => [payload, "b/"]),
  ]
  if (sides.length === 0) return parseHeader(header)
  const parsed: string[] = []
  for (const [payload, prefix] of sides) {
    if (payload === "/dev/null") continue
    const path = unquotePath(payload)
    if (path === undefined || !path.startsWith(prefix)) return undefined
    parsed.push(path.slice(prefix.length))
  }
  return parsed.length > 0 ? parsed : undefined
}

/**
 * A mode-only change has no ---/+++ pair: only the header names the file. It is usable only when
 * git quoted both sides, because an unquoted path may contain the " b/" separator.
 */
function parseHeader(header: string): string[] | undefined {
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(header)
  if (!quoted) return undefined
  const from = unquotePath(quoted[1]!)
  const to = unquotePath(quoted[2]!)
  if (from === undefined || to === undefined || !from.startsWith("a/") || !to.startsWith("b/")) return undefined
  return [...new Set([from.slice(2), to.slice(2)])]
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }
const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

/** A path as git prints it: unquoted, or C-quoted when it holds an unusual byte. */
function unquotePath(payload: string): string | undefined {
  // git appends a tab to a path containing spaces: the tab is not part of the name.
  const text = payload.endsWith("\t") ? payload.slice(0, -1) : payload
  if (!text.startsWith('"')) return text || undefined
  const bytes: number[] = []
  let index = 1
  while (index < text.length) {
    if (text[index] === '"') return index === text.length - 1 ? UTF8_DECODER.decode(Uint8Array.from(bytes)) : undefined
    const step = decodeChar(text, index)
    if (step === undefined) return undefined
    bytes.push(...step.bytes)
    index += step.length
  }
  return undefined
}

/** One C-quoted character of a git path: its bytes and how much of the text it consumes. */
function decodeChar(text: string, index: number): { bytes: number[]; length: number } | undefined {
  const char = text[index]!
  if (char !== "\\") return { bytes: [...UTF8_ENCODER.encode(char)], length: 1 }
  const escaped = text[index + 1]
  if (escaped === undefined) return undefined
  const simple = ESCAPES[escaped]
  if (simple !== undefined) return { bytes: [simple], length: 2 }
  const octal = /^[0-7]{1,3}/.exec(text.slice(index + 1))
  if (!octal) return undefined
  return { bytes: [Number.parseInt(octal[0], 8)], length: 1 + octal[0].length }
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
