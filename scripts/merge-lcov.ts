import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Merges the lcov reports of the CI test shards into the one `coverage/lcov.info` SonarQube reads.
 *
 * Node's lcov reporter emits `TN`, `SF`, `FN`, `FNDA`, `FNF`, `FNH`, `BRDA`, `BRF`, `BRH`, `DA`,
 * `LH`, `LF` and `end_of_record`. A file only one shard loaded passes through untouched; for a file
 * two shards share, functions are merged by name and branches by line, block and branch, every hit
 * count is summed, and the summary lines are recomputed, so the merged report is what a single run
 * would have written. A record type the merge does not understand is an error, never a silent drop.
 */
interface FunctionRecord {
  line: number
  name: string
  hits: number
}

interface BranchRecord {
  line: number
  block: number
  branch: number
  taken: number
}

interface Block {
  sf: string
  testName: string
  raw: string[]
  functions: Map<string, FunctionRecord>
  branches: Map<string, BranchRecord>
  lines: Map<number, number>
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
      for (const [line, hits] of block.lines) seen.lines.set(line, (seen.lines.get(line) ?? 0) + hits)
      for (const [key, branch] of block.branches) seen.branches.set(key, { ...branch, taken: (seen.branches.get(key)?.taken ?? 0) + branch.taken })
      for (const [name, fn] of block.functions) seen.functions.set(name, { ...fn, hits: (seen.functions.get(name)?.hits ?? 0) + fn.hits })
    }
  }
  return order.map((sf) => render(blocks.get(sf)!)).join("\n") + "\n"
}

function blocksOf(report: string): Block[] {
  const blocks: Block[] = []
  let current: Block | undefined
  let testName = ""
  let testNameSeen = false
  for (const raw of report.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith("TN:")) {
      testName = line.slice("TN:".length)
      testNameSeen = true
      continue
    }
    if (line.startsWith("SF:")) {
      const sf = line.slice("SF:".length)
      current = { sf, testName, raw: [...(testNameSeen ? [`TN:${testName}`] : []), line], functions: new Map(), branches: new Map(), lines: new Map(), merged: false }
      testNameSeen = false
      continue
    }
    if (!current) throw new Error(`lcov record "${line}" outside a file block`)
    current.raw.push(line)
    if (line === "end_of_record") {
      blocks.push(current)
      current = undefined
      continue
    }
    record(current, line)
  }
  return blocks
}

function record(block: Block, line: string): void {
  const body = line.slice(line.indexOf(":") + 1)
  if (line.startsWith("DA:")) {
    const [number, count] = body.split(",")
    const at = integer(number, line, block.sf)
    block.lines.set(at, (block.lines.get(at) ?? 0) + integer(count, line, block.sf))
    return
  }
  if (line.startsWith("FN:")) {
    const comma = body.indexOf(",")
    const fn = { line: integer(body.slice(0, comma), line, block.sf), name: body.slice(comma + 1), hits: 0 }
    block.functions.set(fn.name, fn)
    return
  }
  if (line.startsWith("FNDA:")) {
    const comma = body.indexOf(",")
    const hits = integer(body.slice(0, comma), line, block.sf)
    const name = body.slice(comma + 1)
    const fn = block.functions.get(name)
    if (!fn) throw new Error(`FNDA record "${line}" in ${block.sf} names a function no FN record declares`)
    fn.hits += hits
    return
  }
  if (line.startsWith("BRDA:")) {
    const [number, id, branch, taken] = body.split(",")
    const branchRecord = { line: integer(number, line, block.sf), block: integer(id, line, block.sf), branch: integer(branch, line, block.sf), taken: taken === "-" ? 0 : integer(taken, line, block.sf) }
    const key = `${branchRecord.line},${branchRecord.block},${branchRecord.branch}`
    const seen = block.branches.get(key)
    if (seen) seen.taken += branchRecord.taken
    else block.branches.set(key, branchRecord)
    return
  }
  if (/^(FNF|FNH|BRF|BRH|LH|LF):/.test(line)) return
  throw new Error(`unknown lcov record "${line}" in ${block.sf}`)
}

/** A count, line number or branch identifier: digits only, so a broken record never becomes `NaN`. */
function integer(text: string | undefined, line: string, sf: string): number {
  if (text === undefined || !/^\d+$/.test(text)) throw new Error(`invalid ${line.slice(0, line.indexOf(":"))} record "${line}" in ${sf}`)
  return Number(text)
}

function render(block: Block): string {
  if (!block.merged) return block.raw.join("\n")
  const functions = [...block.functions.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name))
  const branches = [...block.branches.values()].sort((a, b) => a.line - b.line || a.block - b.block || a.branch - b.branch)
  const lines = [...block.lines.entries()].sort(([a], [b]) => a - b)
  return [
    `TN:${block.testName}`,
    `SF:${block.sf}`,
    ...functions.map((fn) => `FN:${fn.line},${fn.name}`),
    ...functions.map((fn) => `FNDA:${fn.hits},${fn.name}`),
    `FNF:${functions.length}`,
    `FNH:${functions.filter((fn) => fn.hits > 0).length}`,
    ...branches.map((branch) => `BRDA:${branch.line},${branch.block},${branch.branch},${branch.taken}`),
    `BRF:${branches.length}`,
    `BRH:${branches.filter((branch) => branch.taken > 0).length}`,
    ...lines.map(([line, hits]) => `DA:${line},${hits}`),
    `LH:${lines.filter(([, hits]) => hits > 0).length}`,
    `LF:${lines.length}`,
    "end_of_record",
  ].join("\n")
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
