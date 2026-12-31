import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { SHARD_NAMES } from "./test-shards.ts"

/**
 * Maps every local check facet to the CI job that enforces it, and flags facets with no equivalent
 * on the integration path (push / pull_request). Local-only selection helpers are marked local-only:
 * CI always runs the complete suite. Run it to check the map after any workflow change:
 *   node scripts/check-ci-map.ts [--json]
 */

export type GateStatus = "covered" | "partial" | "release-only" | "missing" | "local-only"
export type GateRequirement = "required" | "optional"

export interface GateEntry {
  readonly facet: string
  readonly local: string
  readonly ci: string
  readonly status: GateStatus
  /** A required facet must have a complete integration gate; an optional facet is deliberately outside it. */
  readonly requirement: GateRequirement
}

export interface WorkflowFile {
  readonly file: string
  readonly content: string
}

interface JobRef {
  readonly file: string
  readonly job: string
  readonly block: string
  readonly integration: boolean
}

export function workflowJobs(content: string): Record<string, string> {
  const jobs: Record<string, string> = {}
  const lines = content.split(/\r?\n/)
  let inJobs = false
  let current: string | undefined
  let buffer: string[] = []
  const flush = (): void => {
    if (current !== undefined) jobs[current] = buffer.join("\n")
    current = undefined
    buffer = []
  }
  for (const line of lines) {
    if (!inJobs) {
      if (/^jobs:\s*$/.test(line)) inJobs = true
      continue
    }
    if (/^\S/.test(line)) {
      flush()
      inJobs = false
      continue
    }
    const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
    if (job) {
      flush()
      current = job[1]!
      buffer.push(line)
      continue
    }
    if (current !== undefined) buffer.push(line)
  }
  flush()
  return jobs
}

export function workflowTriggers(content: string): string[] {
  const inline = /^on:\s*\[([^\]]*)\]\s*$/m.exec(content)
  if (inline) {
    return inline[1]!.split(",").map((trigger) => trigger.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
  }
  const start = /^on:\s*$/m.exec(content)
  if (!start) return []
  const rest = content.slice(start.index + start[0].length).split(/\r?\n/)
  const triggers: string[] = []
  for (const line of rest) {
    if (!line.trim()) continue
    if (!line.startsWith(" ")) break
    const trigger = /^ {2}([A-Za-z0-9_-]+):/.exec(line)
    if (trigger) triggers.push(trigger[1]!)
  }
  return triggers
}

function isIntegration(content: string): boolean {
  const triggers = workflowTriggers(content)
  return triggers.includes("push") || triggers.includes("pull_request")
}

function allJobs(workflows: readonly WorkflowFile[]): JobRef[] {
  return workflows.flatMap((workflow) => {
    const integration = isIntegration(workflow.content)
    return Object.entries(workflowJobs(workflow.content)).map(([job, block]) => ({
      file: workflow.file,
      job,
      block,
      integration,
    }))
  })
}

function describe(ref: JobRef): string {
  return `${ref.file}#${ref.job}`
}

function matrixShards(block: string): string[] {
  const match = /shard:\s*\[([^\]]*)\]/.exec(block)
  if (!match) return []
  return match[1]!.split(",").map((shard) => shard.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
}

function gateStatus(matches: readonly JobRef[]): { status: GateStatus; ci: string } {
  const integration = matches.filter((match) => match.integration)
  if (integration.length > 0) return { status: "covered", ci: integration.map(describe).join(", ") }
  if (matches.length > 0) {
    return { status: "release-only", ci: `${matches.map(describe).join(", ")} (not on push/pull_request)` }
  }
  return { status: "missing", ci: "no CI job" }
}

function combinedStatus(statuses: readonly GateStatus[]): GateStatus {
  if (statuses.length > 0 && statuses.every((status) => status === "covered")) return "covered"
  if (statuses.some((status) => status === "covered")) return "partial"
  if (statuses.length > 0 && statuses.every((status) => status === "release-only")) return "release-only"
  return "missing"
}

/** Required facets that have no complete integration gate: a non-empty list must fail the CI gate. */
export function requiredGaps(entries: readonly GateEntry[]): GateEntry[] {
  return entries.filter((entry) => entry.requirement === "required" && entry.status !== "covered")
}

function playwrightGate(jobs: readonly JobRef[]): { status: GateStatus; ci: string } {
  const testJobs = jobs.filter((job) => /\bnpm run test:e2e:web\b|\bplaywright test\b|playwright\.config\.ts/.test(job.block))
  const integration = testJobs.filter((job) => job.integration)
  const installed = integration.filter((job) => /\bplaywright install\b/.test(job.block))
  if (installed.length > 0) return { status: "covered", ci: installed.map(describe).join(", ") }
  if (integration.length > 0) {
    return { status: "partial", ci: `${integration.map(describe).join(", ")} (missing browser setup: playwright install)` }
  }
  if (testJobs.length > 0) {
    return { status: "release-only", ci: `${testJobs.map(describe).join(", ")} (not on push/pull_request)` }
  }
  return { status: "missing", ci: "no CI job" }
}

export function buildGateMap(workflows: readonly WorkflowFile[], packageScripts: Readonly<Record<string, string>>): GateEntry[] {
  const jobs = allJobs(workflows)
  const matching = (pattern: RegExp): JobRef[] => jobs.filter((job) => pattern.test(job.block))
  const shardJobs = matching(/node scripts\/test-shard\.ts .*matrix\.shard/)
  const shardCoverage = (job: JobRef): boolean => /DEV_ROVER_COVERAGE:\s*"1"/.test(job.block) && /coverage\/lcov-\$\{\{\s*matrix\.shard\s*\}\}\.info/.test(job.block)
  const webJobs = matching(/\bnpm run test:web\b/)
  const webCoverage = (job: JobRef): boolean => /DEV_ROVER_COVERAGE:\s*"1"/.test(job.block) && /coverage\/web\/lcov\.info/.test(job.block)
  const mergeJobs = matching(/scripts\/merge-lcov\.ts/)
  const mergeCoverage = (job: JobRef): boolean => /coverage\/lcov\.info/.test(job.block) && /actions\/download-artifact@/.test(job.block) && /actions\/upload-artifact@/.test(job.block)

  const shardEntries: GateEntry[] = SHARD_NAMES.map((shard) => {
    const matches = shardJobs.filter((job) => matrixShards(job.block).includes(shard) || new RegExp(`test-shard\\.ts\\s+${shard}\\b`).test(job.block))
    const { status, ci } = gateStatus(matches)
    return { facet: `test-${shard}`, local: `node scripts/test-shard.ts ${shard}`, ci, status, requirement: "required" }
  })
  const shardStatuses = shardEntries.map((entry) => entry.status)
  const nodeStatus = combinedStatus(shardStatuses)
  const nodeCi = nodeStatus === "covered"
    ? `${shardJobs.filter((job) => job.integration).map(describe).join(", ")} (${SHARD_NAMES.join(", ")} cover the full Node suite)`
    : gateStatus(shardJobs).ci

  const coverageParts = [
    shardJobs.some((job) => job.integration && shardCoverage(job)),
    webJobs.some((job) => job.integration && webCoverage(job)),
    mergeJobs.some((job) => job.integration && mergeCoverage(job)),
  ]
  const coverageCovered = coverageParts.every(Boolean)
  const coverageAny = coverageParts.some(Boolean)
  let coverageCi = "no CI coverage artifacts"
  let coverageStatus: GateStatus = "missing"
  if (coverageCovered) {
    const mergeJob = mergeJobs.find((job) => job.integration)
    coverageCi = `${describe(mergeJob!)} merges shard and web lcov artifacts into coverage/lcov.info`
    coverageStatus = "covered"
  } else if (coverageAny) {
    coverageCi = "coverage artifacts partially wired in CI"
    coverageStatus = "partial"
  }
  const coverageEntry: GateEntry = {
    facet: "coverage",
    local: "DEV_ROVER_COVERAGE=1 shards/web + node scripts/merge-lcov.ts",
    ci: coverageCi,
    status: coverageStatus,
    requirement: "required",
  }

  const packageMatches = matching(/\bnpm pack\b/)
  const packageGate = gateStatus(packageMatches)
  const buildPackaged = /npm run build/.test(packageScripts.prepack ?? "")
  const buildMatches = buildPackaged ? packageMatches : matching(/\bnpm run build\b/)
  const buildGate = gateStatus(buildMatches)

  const playwrightMatches = matching(/\bnpm run test:e2e:web\b|\bplaywright test\b|playwright\.config\.ts/)
  const e2eGate = playwrightGate(playwrightMatches)
  const budgetMatches = matching(/\bnpm run test:budget\b|\bnode scripts\/test-budget\.ts\b/)
  const budgetGate = gateStatus(budgetMatches)

  return [
    { facet: "typecheck", local: "npm run typecheck", ...gateStatus(matching(/\bnpm run typecheck\b/)), requirement: "required" },
    { facet: "lint", local: "npm run lint", ...gateStatus(matching(/\bnpm run lint\b/)), requirement: "required" },
    ...shardEntries,
    { facet: "test-node", local: "npm test (all Node tests)", ci: nodeCi, status: nodeStatus, requirement: "required" },
    { facet: "test-web", local: "npm run test:web", ...gateStatus(webJobs), requirement: "required" },
    { facet: "test-e2e-web", local: "npm run test:e2e:web", ...e2eGate, requirement: "required" },
    coverageEntry,
    {
      facet: "packaging",
      local: buildPackaged ? "npm pack (prepack runs npm run build)" : "npm pack",
      ...packageGate,
      requirement: "optional",
    },
    {
      facet: "build",
      local: "npm run build (deliberate human act, excluded from repo checks)",
      ...buildGate,
      requirement: "optional",
    },
    { facet: "test-budget", local: "npm run test:budget", ...budgetGate, requirement: "optional" },
    {
      facet: "changed-selection",
      local: "npm run test:changed / check:changed",
      ci: "local selector only; CI always runs the complete suite",
      status: "local-only",
      requirement: "optional",
    },
  ]
}

export function renderGateMap(entries: readonly GateEntry[], format: "table" | "markdown" = "table"): string {
  if (format === "markdown") {
    const lines = ["| Facet | Local | CI | Requirement | Status |", "| --- | --- | --- | --- | --- |"]
    for (const entry of entries) {
      const cells = [entry.facet, `\`${entry.local}\``, entry.ci, entry.requirement.toUpperCase(), `**${entry.status.toUpperCase()}**`]
      lines.push(`| ${cells.join(" | ")} |`)
    }
    return lines.join("\n")
  }
  const header = ["facet", "local", "CI", "requirement", "status"] as const
  const rows = entries.map((entry) => [entry.facet, entry.local, entry.ci, entry.requirement.toUpperCase(), entry.status.toUpperCase()])
  const widths = header.map((column, index) => Math.max(column.length, ...rows.map((row) => row[index]!.length)))
  const render = (cells: readonly string[]): string => cells.map((cell, index) => index === cells.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  ")
  return [render(header), widths.map((width) => "-".repeat(width)).join("  "), ...rows.map(render)].join("\n")
}

function readWorkflows(root: string): WorkflowFile[] {
  const directory = path.join(root, ".github", "workflows")
  return readdirSync(directory)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort((left, right) => left.localeCompare(right))
    .map((file) => ({ file, content: readFileSync(path.join(directory, file), "utf8") }))
}

export function loadGateMap(root = process.cwd()): GateEntry[] {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> }
  return buildGateMap(readWorkflows(root), pkg.scripts ?? {})
}

function main(): void {
  const json = process.argv.slice(2).includes("--json")
  const entries = loadGateMap()
  const gaps = requiredGaps(entries)
  if (json) {
    console.log(JSON.stringify({ entries, requiredGaps: gaps, ok: gaps.length === 0 }, null, 2))
  } else {
    console.log(renderGateMap(entries))
    const optional = entries.filter((entry) => entry.requirement === "optional" && (entry.status === "missing" || entry.status === "release-only" || entry.status === "partial"))
    if (optional.length > 0) {
      const flagged = optional.map((entry) => `${entry.facet} (${entry.status})`).join(", ")
      console.log(`\noptional facets not on the integration path: ${flagged}`)
    }
    if (gaps.length > 0) {
      const flagged = gaps.map((entry) => `${entry.facet} (${entry.status})`).join(", ")
      console.error(`\nrequired integration gates missing or incomplete: ${flagged}`)
    }
  }
  if (gaps.length > 0) process.exitCode = 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  main()
}
