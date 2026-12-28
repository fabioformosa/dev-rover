import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Rewrites `scripts/test-shard-timings.ts` from actual test output.
 *
 * Parses per-file durations from TAP or NDJSON and rewrites the timing table deterministically
 * (sorted keys, rounded positive integer milliseconds). Ordinary test runs never touch the tracked
 * table: refreshing is an explicit human command:
 *   node scripts/refresh-shard-timings.ts timings.ndjson
 *   node scripts/refresh-shard-timings.ts --table <path> --write <tap-file>
 */

function normalizeFile(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "").trim()
}

function addDuration(weights: Map<string, number>, file: string, durationMs: number): void {
  const normalized = normalizeFile(file)
  if (!/^test\/.+\.test\.ts$/.test(normalized)) return
  if (!Number.isFinite(durationMs) || durationMs <= 0) return
  // If a file appears in more than one input, the latest/largest measured wall time wins.
  weights.set(normalized, Math.max(weights.get(normalized) ?? 0, durationMs))
}

function recordFileAndDuration(record: unknown): { file: string; durationMs: number } | undefined {
  if (typeof record !== "object" || record === null) return undefined
  const fields = record as { file?: unknown; duration_ms?: unknown; data?: { file?: unknown; duration_ms?: unknown } }
  const file = typeof fields.file === "string" ? fields.file : fields.data?.file
  const durationMs = typeof fields.duration_ms === "number" ? fields.duration_ms : fields.data?.duration_ms
  if (typeof file !== "string" || typeof durationMs !== "number") return undefined
  return { file, durationMs }
}

/** Parses NDJSON lines emitted by `scripts/file-duration-reporter.ts` (and plain file/duration objects). */
export function parseNdjsonDurations(text: string, into: Map<string, number> = new Map()): Map<string, number> {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("{")) continue
    try {
      const parsed = recordFileAndDuration(JSON.parse(trimmed) as unknown)
      if (parsed) addDuration(into, parsed.file, parsed.durationMs)
    } catch {
      // Not JSON: another output line in the same file.
    }
  }
  return into
}

function durationAfterResult(lines: readonly string[], index: number): number | undefined {
  const stop = Math.min(lines.length, index + 12)
  for (let cursor = index + 1; cursor < stop; cursor++) {
    const next = lines[cursor]!
    const duration = /^\s*duration_ms:\s*([\d.]+)\s*$/.exec(next)
    if (duration) return Number(duration[1])
    if (/^(?:ok|not ok) \d+ - /.test(next) || /^# Subtest: /.test(next)) return undefined
  }
  return undefined
}

function tapMarkers(line: string): { subtestFile?: string; headerFile?: string; resultFile?: string; summary?: number } {
  const subtest = /^# Subtest: (.+\.test\.ts)\s*$/.exec(line)
  if (subtest) return { subtestFile: subtest[1]! }
  const header = /^# file: (.+\.test\.ts)\s*$/.exec(line)
  if (header) return { headerFile: header[1]! }
  const result = /^(?:ok|not ok) \d+ - (.+\.test\.ts)\s*$/.exec(line)
  if (result) return { resultFile: result[1]! }
  const summary = /^# duration_ms\s+([\d.]+)\s*$/.exec(line)
  if (summary) return { summary: Number(summary[1]) }
  return {}
}

/**
 * Parses TAP per-file durations. Supports a top-level `# Subtest: test/foo.test.ts` block whose
 * own `ok ... - test/foo.test.ts` result carries `duration_ms`, and a `# file: test/foo.test.ts`
 * header followed by a TAP `# duration_ms <n>` summary.
 */
export function parseTapDurations(text: string, into: Map<string, number> = new Map()): Map<string, number> {
  const lines = text.split(/\r?\n/)
  let pendingSubtestFile: string | undefined
  let pendingHeaderFile: string | undefined
  for (let index = 0; index < lines.length; index++) {
    const marker = tapMarkers(lines[index]!)
    if (marker.subtestFile) pendingSubtestFile = marker.subtestFile
    else if (marker.headerFile) pendingHeaderFile = marker.headerFile
    else if (marker.resultFile && pendingSubtestFile && normalizeFile(marker.resultFile) === normalizeFile(pendingSubtestFile)) {
      const duration = durationAfterResult(lines, index)
      if (duration !== undefined) addDuration(into, pendingSubtestFile, duration)
      pendingSubtestFile = undefined
    } else if (marker.summary !== undefined && pendingHeaderFile) {
      addDuration(into, pendingHeaderFile, marker.summary)
      pendingHeaderFile = undefined
    }
  }
  return into
}

export function parseDurationOutput(text: string): Record<string, number> {
  const weights = new Map<string, number>()
  parseNdjsonDurations(text, weights)
  parseTapDurations(text, weights)
  return Object.fromEntries([...weights.entries()].sort(([left], [right]) => left.localeCompare(right)))
}

export function renderTimingTable(weights: Readonly<Record<string, number>>): string {
  const entries = Object.entries(weights)
    .filter(([file, value]) => /^test\/.+\.test\.ts$/.test(file) && Number.isFinite(value) && value > 0)
    .sort(([left], [right]) => left.localeCompare(right))
  const rows = entries.map(([file, value]) => `  ${JSON.stringify(file)}: ${Math.max(1, Math.round(value))},`)
  return [
    "/**",
    " * Wall-clock duration in ms of each test file, measured by `scripts/refresh-shard-timings.ts`",
    " * from per-file TAP/NDJSON durations. `scripts/test-shards.ts` uses these weights to assign every",
    " * test file to exactly one shard with longest-processing-time first; a file without an entry uses",
    " * `DEFAULT_WEIGHT_MS`, so adding a test file never fails the shard tests. Refresh explicitly with",
    " * `node scripts/refresh-shard-timings.ts <output-file>`; ordinary runs never edit this table.",
    " */",
    "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {",
    ...rows,
    "}",
    "",
  ].join("\n")
}

/** Replaces the timing table object in an existing table source, preserving surrounding text. */
export function updateTimingTableSource(source: string, weights: Readonly<Record<string, number>>): string {
  const rendered = renderTimingTable(weights)
  const marker = "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {"
  const start = source.indexOf(marker)
  if (start === -1) return rendered
  let end = source.indexOf("\n}", start)
  end = end === -1 ? source.length : end + 2
  const before = source.slice(0, start).trimEnd()
  const prefix = before.lastIndexOf("*/") !== -1 ? rendered.slice(0, rendered.indexOf("export const TEST_DURATION_MS")) : `${before}\n\n`
  const after = source.slice(end).replace(/^\r?\n+/, "")
  const block = rendered.slice(rendered.indexOf(marker))
  const tail = after.length > 0 ? `\n${after}` : ""
  return `${prefix}${block}${tail}`
}

interface CliOptions {
  inputs: string[]
  table: string
  stdout: boolean
}

function parseCli(argv: readonly string[]): CliOptions {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const options: CliOptions = { inputs: [], table: path.join(root, "scripts", "test-shard-timings.ts"), stdout: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--stdout") options.stdout = true
    else if (argument === "--write") continue
    else if (argument === "--table") options.table = path.resolve(argv[++index] ?? "")
    else if (argument.startsWith("--table=")) options.table = path.resolve(argument.slice("--table=".length))
    else options.inputs.push(argument)
  }
  return options
}

function main(): void {
  const options = parseCli(process.argv.slice(2))
  if (options.inputs.length === 0) {
    console.error("usage: node scripts/refresh-shard-timings.ts [--table <path>] [--stdout] <tap-or-ndjson-file>...")
    process.exit(2)
  }
  const merged: Record<string, number> = {}
  for (const input of options.inputs) {
    const parsed = parseDurationOutput(readFileSync(path.resolve(input), "utf8"))
    for (const [file, duration] of Object.entries(parsed)) merged[file] = Math.max(merged[file] ?? 0, duration)
  }
  if (Object.keys(merged).length === 0) {
    console.error("no per-file durations found in the supplied output")
    process.exit(1)
  }
  const source = readFileSync(options.table, "utf8")
  const updated = updateTimingTableSource(source, merged)
  if (options.stdout) {
    process.stdout.write(updated)
    return
  }
  writeFileSync(options.table, updated)
  console.log(`updated ${path.relative(process.cwd(), options.table)} with ${Object.keys(merged).length} test files`)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
