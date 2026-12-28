import path from "node:path"

/**
 * A Node test reporter that writes one NDJSON line per test file with its measured duration:
 * `{"type":"file-duration","file":"test/...","duration_ms":123.4}`.
 *
 * Usage:
 *   node --test --no-warnings --test-reporter=./scripts/file-duration-reporter.ts \
 *     --test-reporter-destination=timings.ndjson <files>
 *   node scripts/refresh-shard-timings.ts timings.ndjson
 */
interface ReporterEvent {
  type?: string
  data?: { file?: string; name?: string; nesting?: number; details?: { duration_ms?: number } }
}

export default async function* fileDurationReporter(source: AsyncIterable<unknown>): AsyncGenerator<string> {
  const durations = new Map<string, number>()
  const root = process.cwd()
  for await (const raw of source) {
    const event = raw as ReporterEvent
    const file = event.data?.file
    if (!file) continue
    if (event.type !== "test:complete" || event.data?.nesting !== 0) continue
    const name = event.data.name
    const duration = event.data.details?.duration_ms
    if (typeof name !== "string" || !/\.test\.ts$/.test(name) || typeof duration !== "number" || !Number.isFinite(duration)) continue
    const relative = path.isAbsolute(file) ? path.relative(root, file).replaceAll(path.sep, "/") : file.replaceAll("\\", "/")
    if (!/^test\/.*\.test\.ts$/.test(relative)) continue
    durations.set(relative, Math.max(1, Math.round(duration)))
  }
  for (const [file, durationMs] of [...durations.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    yield `${JSON.stringify({ type: "file-duration", file, duration_ms: durationMs })}\n`
  }
}
