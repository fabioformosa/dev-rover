import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Merges the lcov reports of the CI test shards into the one `coverage/lcov.info` SonarQube reads.
 *
 * Node's lcov reporter emits only `SF`, `DA`, `LF`, `LH` and `end_of_record`: blocks for the same
 * file have their `DA` hits summed and `LF`/`LH` recomputed, and a file seen by one shard only passes
 * through unchanged, so the merged report is what a single run would have written.
 */
interface Block {
  sf: string
  raw: string[]
  hits: Map<number, number>
  merged: boolean
}

export function mergeLcov(reports: string[]): string {
  const blocks = new Map<string, Block>()
  const order: string[] = []
  for (const report of reports) {
    for (const block of blocksOf(report)) {
      const seen = blocks.get(block.sf)
      if (!seen) {
        blocks.set(block.sf, block)
        order.push(block.sf)
        continue
      }
      seen.merged = true
      for (const [line, hits] of block.hits) seen.hits.set(line, (seen.hits.get(line) ?? 0) + hits)
    }
  }
  return order.map((sf) => render(blocks.get(sf)!)).join("\n") + "\n"
}

function blocksOf(report: string): Block[] {
  const blocks: Block[] = []
  let current: Block | undefined
  for (const raw of report.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith("SF:")) {
      current = { sf: line.slice("SF:".length), raw: [line], hits: new Map(), merged: false }
      continue
    }
    if (!current) continue
    if (line.startsWith("DA:")) {
      current.raw.push(line)
      const [number, count] = line.slice("DA:".length).split(",")
      const hits = Number(count)
      const at = Number(number)
      current.hits.set(at, (current.hits.get(at) ?? 0) + (Number.isFinite(hits) ? hits : 0))
      continue
    }
    if (!line) continue
    current.raw.push(line)
    if (line === "end_of_record") {
      blocks.push(current)
      current = undefined
    }
  }
  return blocks
}

function render(block: Block): string {
  if (!block.merged) return block.raw.join("\n")
  const lines = [...block.hits.entries()].sort(([a], [b]) => a - b)
  const hit = lines.filter(([, hits]) => hits > 0).length
  return [`SF:${block.sf}`, ...lines.map(([line, hits]) => `DA:${line},${hits}`), `LF:${lines.length}`, `LH:${hit}`, "end_of_record"].join("\n")
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [output, ...inputs] = process.argv.slice(2)
  if (!output || inputs.length === 0) {
    console.error("usage: node scripts/merge-lcov.ts <output> <input...>")
    process.exit(2)
  }
  mkdirSync(path.dirname(path.resolve(output)), { recursive: true })
  writeFileSync(output, mergeLcov(inputs.map((input) => readFileSync(input, "utf8"))))
}
