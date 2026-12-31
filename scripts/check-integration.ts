import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { verifyEvidence, type CiCandidate } from "./check-ci-evidence.ts"

/**
 * Produces the complete verification proof for an integration candidate before merge or protected
 * publication.
 *
 * A valid, complete CI evidence record for exactly this head and base is accepted. When that
 * evidence is missing, incomplete or stale (for example after branch/head or base/realignment
 * changes), the complete local gate runs instead. An affected or shadow selection can never satisfy
 * this gate: only the full `REPOSITORY_CHECKS` plan or verified full CI evidence proves a candidate.
 *
 *   node scripts/check-integration.ts --head <sha> --base <sha> --evidence <file>
 *   node scripts/check-integration.ts --head <sha> --base <sha> --plan <file> --report <file>
 */

export type IntegrationProof = "ci-evidence" | "full-local-gate"

export interface IntegrationDecision {
  readonly proof: IntegrationProof
  readonly candidate: CiCandidate
  readonly evidenceFailures: readonly string[]
}

export interface IntegrationEvidenceAvailability {
  /** Parsed CI evidence JSON; undefined means no evidence was supplied. */
  readonly evidence?: unknown
  /** Why the evidence could not be read at all (for example a missing or unreadable file). */
  readonly unavailableReason?: string
}

/**
 * Chooses complete CI evidence only when it verifies against the exact candidate head and base.
 * Anything else falls back to the complete local gate with the explicit reasons.
 */
export function decideIntegrationProof(candidate: CiCandidate, availability: IntegrationEvidenceAvailability = {}): IntegrationDecision {
  if (availability.unavailableReason !== undefined) {
    return { proof: "full-local-gate", candidate, evidenceFailures: [availability.unavailableReason] }
  }
  if (availability.evidence === undefined) {
    return { proof: "full-local-gate", candidate, evidenceFailures: ["CI evidence unavailable: no evidence file provided"] }
  }
  const verification = verifyEvidence(availability.evidence, candidate)
  if (verification.ok) return { proof: "ci-evidence", candidate, evidenceFailures: [] }
  return { proof: "full-local-gate", candidate, evidenceFailures: verification.failures }
}

interface CliOptions {
  head?: string
  base?: string
  evidence?: string
  plan?: string
  report?: string
  concurrency?: string
  force: boolean
}

const VALUE_OPTIONS: Readonly<Record<string, "head" | "base" | "evidence" | "plan" | "report" | "concurrency">> = {
  "--head": "head",
  "--base": "base",
  "--evidence": "evidence",
  "--plan": "plan",
  "--report": "report",
  "--concurrency": "concurrency",
}

function parseCli(argv: readonly string[]): CliOptions {
  const options: CliOptions = { force: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--force") {
      options.force = true
      continue
    }
    const equals = argument.indexOf("=")
    const name = equals === -1 ? argument : argument.slice(0, equals)
    const field = VALUE_OPTIONS[name]
    if (field === undefined) fatal(`unknown argument "${argument}"`)
    const value = equals === -1 ? argv[++index] : argument.slice(equals + 1)
    if (value === undefined) fatal(`${name} needs a value`)
    options[field] = value
  }
  return options
}

function fatal(message: string): never {
  console.error(`check-integration: ${message}`)
  process.exit(2)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readEvidence(evidencePath: string | undefined): IntegrationEvidenceAvailability {
  if (evidencePath === undefined) return {}
  try {
    return { evidence: JSON.parse(readFileSync(path.resolve(evidencePath), "utf8")) as unknown }
  } catch (error) {
    return { unavailableReason: `CI evidence unavailable: cannot read ${evidencePath}: ${errorMessage(error)}` }
  }
}

function validCandidateSha(value: string | undefined, label: string): string {
  if (value === undefined || !/^[0-9a-f]{7,64}$/i.test(value)) fatal(`--${label} needs a commit SHA`)
  return value
}

function writeReport(reportPath: string | undefined, report: unknown): void {
  if (reportPath === undefined) return
  writeFileSync(path.resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, "utf8")
}

function runFullLocalGate(root: string, options: CliOptions): { status: number | null; summary: unknown } {
  const orchestrator = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "check-orchestrator.ts")
  const tempRoot = mkdtempSync(path.join(tmpdir(), "dev-rover-integration-"))
  const summaryPath = path.join(tempRoot, "local-gate.json")
  const args = [orchestrator, "--full", "--report", summaryPath]
  if (options.plan !== undefined) args.push("--plan", path.resolve(options.plan))
  if (options.concurrency !== undefined) args.push("--concurrency", options.concurrency)
  if (options.force) args.push("--force")
  try {
    const result = spawnSync(process.execPath, args, { cwd: root, env: process.env, stdio: "inherit", windowsHide: true })
    let summary: unknown
    try {
      summary = JSON.parse(readFileSync(summaryPath, "utf8")) as unknown
    } catch {
      summary = undefined
    }
    return { status: result.status, summary }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  const headSha = validCandidateSha(options.head, "head")
  const baseSha = validCandidateSha(options.base, "base")
  const candidate: CiCandidate = { headSha, baseSha }
  const decision = decideIntegrationProof(candidate, readEvidence(options.evidence))
  const generatedAt = new Date().toISOString()
  if (decision.proof === "ci-evidence") {
    console.log(`integration proof: complete CI evidence verified for head ${headSha} and base ${baseSha}`)
    writeReport(options.report, {
      schemaVersion: 1,
      generatedAt,
      proof: decision.proof,
      candidate,
      evidenceFailures: [],
      ok: true,
    })
    return
  }
  console.log(`integration proof: complete CI evidence unavailable for head ${headSha} and base ${baseSha}; running the full local gate`)
  for (const failure of decision.evidenceFailures) console.log(`integration proof: ${failure}`)
  console.log("integration proof: selected or shadow green cannot satisfy integration; the complete check plan is authoritative")
  const local = runFullLocalGate(process.cwd(), options)
  const ok = local.status === 0
  console.log(ok
    ? `integration proof: full local gate passed for head ${headSha} and base ${baseSha}`
    : `integration proof: full local gate failed for head ${headSha} and base ${baseSha}`)
  writeReport(options.report, {
    schemaVersion: 1,
    generatedAt,
    proof: decision.proof,
    candidate,
    evidenceFailures: decision.evidenceFailures,
    ok,
    localGate: local.summary,
  })
  process.exitCode = ok ? 0 : 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  await main()
}
