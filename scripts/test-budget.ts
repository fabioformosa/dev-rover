import { spawnSync } from "node:child_process"
import { ensureContainedEntry } from "../src/adapters/containment.ts"

await ensureContainedEntry(import.meta.url, process.argv.slice(2))

/**
 * The pyramid, as a gate instead of a diagram.
 *
 * No skill in the pack notices when a suite drifts into hundreds of slow tests: coverage stays green,
 * the shape of the suite rots silently, and the fast tier that developers actually run stops covering
 * the code that breaks. This script measures the three tiers by wall time and by size, prints the
 * shape, and fails when a tier outgrows its budget.
 *
 * The thresholds are not the textbook 80/15/5: this repository is glue and I/O, and a unit-heavy
 * suite would have to mock the boundaries worth testing (see docs/design.md §14.2). What is enforced
 * is that the fast tier stays fast, stays at least this large, and that the slow tiers stay bounded.
 */
const tiers = [
  {
    name: "unit",
    globs: ["test/command/*.test.ts", "test/config/*.test.ts", "test/engine/*.test.ts", "test/template/*.test.ts", "test/release/*.test.ts"],
    args: ["--shared-isolation"],
    wall: Number(process.env.DEV_ROVER_BUDGET_UNIT ?? 30_000),
    share: 0.4,
  },
  {
    name: "contract",
    globs: ["test/adapters/*.test.ts", "test/repos/*.test.ts"],
    wall: Number(process.env.DEV_ROVER_BUDGET_CONTRACT ?? 150_000),
  },
  {
    name: "plugin",
    globs: ["test/plugin/*.test.ts"],
    // 600 s, measured not guessed: the tier is throughput-bound on this 2P+8E laptop, so no split of
    // the same tests reaches 240 s, and this gate keeps a third of headroom over the ~450 s it takes.
    wall: Number(process.env.DEV_ROVER_BUDGET_PLUGIN ?? 600_000),
  },
]

// The budgets below are each tier's own wall time. The plan's 180 s cap on a single file is a
// different measure — one file, alone — read with
// `node scripts/test-suite.ts test/plugin/<file>.test.ts --reporter=tap`, taking `# duration_ms`.
// Under the tier's parallel load the same file reports a wall inflated by contention (up to ~2x on a
// 2P+8E laptop), so reading the cap off the tier's TAP would fail a file that is well under it.
const measured: { name: string; tests: number; wall: number; budget: number; share: number }[] = []
for (const tier of tiers) {
  const started = Date.now()
  const extraArgs = (tier as { args?: readonly string[] }).args ?? []
  const result = spawnSync(process.execPath, ["scripts/test-suite.ts", "--reporter=tap", ...extraArgs, ...tier.globs], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  const wall = Date.now() - started
  const tests = [...(result.stdout ?? "").matchAll(/^# tests (\d+)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0)
  measured.push({ name: tier.name, tests, wall, budget: tier.wall, share: 0 })
  if (result.status !== 0) {
    process.stdout.write(result.stdout ?? "")
    process.stderr.write(result.stderr ?? "")
    process.exit(result.status ?? 1)
  }
}

const total = measured.reduce((sum, tier) => sum + tier.tests, 0) || 1
for (const tier of measured) tier.share = tier.tests / total

const pad = (text: string, width: number) => text.padEnd(width)
console.log(`\n${pad("tier", 10)}${pad("tests", 8)}${pad("share", 8)}${pad("wall", 12)}${pad("budget", 10)}`)
for (const tier of measured) {
  const share = `${Math.round(tier.share * 100)}%`
  const wall = `${Math.round(tier.wall / 1000)}s`
  const budget = `${Math.round(tier.budget / 1000)}s`
  console.log(`${pad(tier.name, 10)}${pad(String(tier.tests), 8)}${pad(share, 8)}${pad(wall, 12)}${pad(budget, 10)}`)
}

const problems: string[] = []
const unit = measured[0]!
if (unit.wall > unit.budget) problems.push(`the unit tier took ${Math.round(unit.wall / 1000)}s, over its ${Math.round(unit.budget / 1000)}s budget: the fast loop is gone`)
if (unit.share < 0.4) problems.push(`the unit tier is ${Math.round(unit.share * 100)}% of the tests, under the 40% floor: the suite is drifting into slow tiers`)
for (const tier of measured.slice(1)) {
  if (tier.wall > tier.budget) problems.push(`the ${tier.name} tier took ${Math.round(tier.wall / 1000)}s, over its ${Math.round(tier.budget / 1000)}s budget`)
}

if (problems.length > 0) {
  console.error("\npyramid check failed:")
  for (const problem of problems) console.error(`- ${problem}`)
  process.exit(1)
}
console.log("\npyramid check passed")
