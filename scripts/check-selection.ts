import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import {
  discoverRefChanges,
  missingBasePlan,
  planChangedChecks,
  planChangedChecksFromGit,
  type CheckSelectionPlan,
  type DiscoveredChanges,
} from "./test-changed.ts"

/**
 * Prints the affected-check selection plan for the current working tree, a file list or a pair of
 * historical revisions. The plan is advisory: only the complete check plan can authorise a merge.
 *
 *   node scripts/check-selection.ts
 *   node scripts/check-selection.ts --json
 *   node scripts/check-selection.ts --files src/adapters/local-md.ts,web/src/api.ts
 *   node scripts/check-selection.ts --base 11bb76b --head 51b426e
 */
interface CliOptions {
  json: boolean
  root: string
  files?: string[]
  base?: string
  head?: string
}

function parseCli(argv: readonly string[]): CliOptions {
  const options: CliOptions = { json: false, root: process.cwd() }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--json") options.json = true
    else if (argument === "--root") options.root = path.resolve(argv[++index] ?? "")
    else if (argument.startsWith("--root=")) options.root = path.resolve(argument.slice("--root=".length))
    else if (argument === "--files") options.files = (argv[++index] ?? "").split(",").map((file) => file.trim()).filter(Boolean)
    else if (argument.startsWith("--files=")) options.files = argument.slice("--files=".length).split(",").map((file) => file.trim()).filter(Boolean)
    else if (argument === "--base") options.base = argv[++index]
    else if (argument.startsWith("--base=")) options.base = argument.slice("--base=".length)
    else if (argument === "--head") options.head = argv[++index]
    else if (argument.startsWith("--head=")) options.head = argument.slice("--head=".length)
    else {
      console.error(`unknown argument "${argument}"`)
      process.exit(2)
    }
  }
  if ((options.base === undefined) !== (options.head === undefined)) {
    console.error("--base and --head must be passed together")
    process.exit(2)
  }
  return options
}

function baseLabel(plan: CheckSelectionPlan, discovered: DiscoveredChanges | undefined): string {
  if (discovered?.base !== undefined) return discovered.base
  return plan.fallback === "missing-base" ? "missing" : "explicit file list"
}

function testLine(label: string, mode: CheckSelectionPlan["nodeMode"], tests: readonly string[]): string {
  if (mode === "full") return `    ${label}: full`
  if (tests.length === 0) return `    ${label}: ${mode}`
  return `    ${label}: ${mode} (${tests.length}: ${tests.join(", ")})`
}

function fallbackLine(plan: CheckSelectionPlan): string {
  if (plan.fallback === undefined) return "  fallback: none"
  return `  fallback: ${plan.fallback} - ${plan.fallbackReason ?? ""}`
}

function entryLine(entry: CheckSelectionPlan["entries"][number]): string {
  const targets = entry.targets.length > 0 ? ` -> ${entry.targets.join(", ")}` : ""
  const reason = entry.reason.length > 0 ? ` [${entry.reason}]` : ""
  return `    ${entry.file}${targets}${reason}`
}

function formatPlan(plan: CheckSelectionPlan, discovered: DiscoveredChanges | undefined, planningMs: number, root: string): string {
  const lines: string[] = []
  lines.push("selection plan (advisory only; the complete check plan remains authoritative):")
  lines.push(`  root: ${root}`)
  lines.push(`  base: ${baseLabel(plan, discovered)}`)
  lines.push(`  planningMs: ${planningMs.toFixed(1)}`)
  lines.push(`  changed: ${plan.changed.length} files (${plan.code.length} with code)`)
  lines.push(fallbackLine(plan))
  lines.push("  checks:")
  lines.push(`    typecheck: ${plan.checks.typecheck.mode} - ${plan.checks.typecheck.reason}`)
  const lintTargets = plan.checks.lint.mode === "changed-files" ? ` (${plan.checks.lint.files.join(", ")})` : ""
  lines.push(`    lint: ${plan.checks.lint.mode}${lintTargets} - ${plan.checks.lint.reason}`)
  lines.push(testLine("node-tests", plan.nodeMode, plan.nodeTests))
  lines.push(testLine("web-tests", plan.webMode, plan.webTests))
  lines.push(`    e2e: ${plan.checks.e2e.mode} - ${plan.checks.e2e.reason}`)
  if (plan.entries.length > 0) {
    lines.push("  files:")
    for (const entry of plan.entries) lines.push(entryLine(entry))
  }
  return lines.join("\n")
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  let plan: CheckSelectionPlan
  let discovered: DiscoveredChanges | undefined
  let planningMs: number
  if (options.files !== undefined) {
    const started = performance.now()
    plan = planChangedChecks(options.files, options.root)
    planningMs = performance.now() - started
  } else if (options.base !== undefined && options.head !== undefined) {
    const started = performance.now()
    discovered = discoverRefChanges(options.root, options.base, options.head)
    plan = planChangedChecks(discovered.files, options.root, discovered.changes)
    planningMs = performance.now() - started
  } else {
    const outcome = planChangedChecksFromGit(options.root)
    plan = outcome.plan
    discovered = outcome.discovered
    planningMs = outcome.planningMs
  }
  if (options.json) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      root: options.root,
      base: discovered?.base,
      missingBase: discovered?.missingBase ?? plan.fallback === "missing-base",
      planningMs: Math.round(planningMs * 10) / 10,
      plan,
    }, null, 2))
    return
  }
  console.log(formatPlan(plan, discovered, planningMs, options.root))
  if (plan.fallback === "missing-base" && discovered?.missingBase !== true) {
    console.error("missing base: use --base and --head together")
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  await main()
}

export { formatPlan, missingBasePlan }
