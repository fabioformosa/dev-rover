import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { SHARD_NAMES } from "./test-shards.ts"

/**
 * Complete CI evidence for an integration candidate.
 *
 * The aggregate `check` job of `.github/workflows/ci.yml` reads the `needs` results of the required
 * integration jobs and fails unless every one of them succeeded. On success it records the candidate
 * head and base, the required job results and the required coverage artifacts in `ci-evidence.json`.
 * Before an integration step (or a direct target push fallback) the evidence is verified against the
 * current candidate: a missing, skipped, cancelled or failed required job never produces green
 * evidence, and evidence from an older head or base is stale and rejected.
 *
 *   node scripts/check-ci-evidence.ts aggregate             (reads NEEDS from the environment)
 *   node scripts/check-ci-evidence.ts write --out <file>   (reads CANDIDATE_HEAD/BASE and NEEDS)
 *   node scripts/check-ci-evidence.ts verify --evidence <file> --head <sha> --base <sha>
 */

export const REQUIRED_CI_JOBS = ["typecheck", "lint", "test", "web", "e2e"] as const
export type RequiredCiJob = (typeof REQUIRED_CI_JOBS)[number]

/** Artifacts every integration candidate must carry: the three shard reports, web coverage and the merge. */
export const REQUIRED_COVERAGE_ARTIFACTS = [
  ...SHARD_NAMES.map((shard) => `coverage-${shard}`),
  "coverage-web",
  "coverage",
] as const

export interface CiCandidate {
  readonly headSha: string
  readonly baseSha: string
}

export interface CiEvidence {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly workflow: string
  readonly event: string
  readonly runId: string
  readonly runAttempt: string
  readonly candidate: CiCandidate
  readonly jobs: Readonly<Record<string, string | null>>
  readonly coverageArtifacts: readonly string[]
}

export interface AggregateEvaluation {
  readonly ok: boolean
  readonly passed: readonly string[]
  readonly failures: readonly string[]
}

export interface EvidenceVerification {
  readonly ok: boolean
  readonly failures: readonly string[]
}

export interface EvidenceInput {
  readonly candidate: CiCandidate
  readonly needs: unknown
  readonly workflow: string
  readonly event: string
  readonly runId: string
  readonly runAttempt: string
  readonly generatedAt?: string
  readonly coverageArtifacts?: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sameSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase()
}

function candidateOf(value: unknown): CiCandidate | undefined {
  if (!isRecord(value)) return undefined
  const headSha = value.headSha
  const baseSha = value.baseSha
  if (typeof headSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(headSha)) return undefined
  if (typeof baseSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(baseSha)) return undefined
  return { headSha, baseSha }
}

function jobResultOf(needs: Record<string, unknown>, job: string): unknown {
  const entry = needs[job]
  return isRecord(entry) ? entry.result : undefined
}

function jobProblem(job: string, result: unknown): string {
  if (result === undefined || result === null || result === "") return `required job ${job} is missing`
  if (result === "failure") return `required job ${job} failed`
  if (result === "cancelled") return `required job ${job} was cancelled`
  if (result === "skipped") return `required job ${job} was skipped`
  return `required job ${job} did not succeed (result: ${String(result)})`
}

/** Evaluates one GitHub Actions `needs` object: only every required job succeeding is green. */
export function evaluateAggregate(needs: unknown): AggregateEvaluation {
  const record = isRecord(needs) ? needs : {}
  const passed: string[] = []
  const failures: string[] = []
  for (const job of REQUIRED_CI_JOBS) {
    const result = jobResultOf(record, job)
    if (result === "success") passed.push(job)
    else failures.push(jobProblem(job, result))
  }
  return { ok: failures.length === 0, passed, failures }
}

/** Builds the evidence record the aggregate job uploads; refuses to record incomplete work. */
export function buildEvidence(input: EvidenceInput): CiEvidence {
  const candidate = candidateOf(input.candidate)
  if (!candidate) throw new Error("invalid candidate: headSha and baseSha must be commit SHAs")
  const evaluation = evaluateAggregate(input.needs)
  if (!evaluation.ok) throw new Error(`cannot record CI evidence: ${evaluation.failures.join("; ")}`)
  const record = isRecord(input.needs) ? input.needs : {}
  const jobs = Object.fromEntries(REQUIRED_CI_JOBS.map((job) => [job, jobResultOf(record, job) as string]))
  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    workflow: input.workflow,
    event: input.event,
    runId: input.runId,
    runAttempt: input.runAttempt,
    candidate,
    jobs,
    coverageArtifacts: [...(input.coverageArtifacts ?? REQUIRED_COVERAGE_ARTIFACTS)],
  }
}

function verifyCandidateIdentity(raw: Record<string, unknown>, expected: CiCandidate, failures: string[]): void {
  const expectedCandidate = candidateOf(expected)
  if (!expectedCandidate) failures.push("expected candidate headSha/baseSha is invalid")
  const recorded = candidateOf(raw.candidate)
  if (!recorded) {
    failures.push("CI evidence candidate headSha/baseSha is invalid")
    return
  }
  if (!expectedCandidate) return
  if (!sameSha(recorded.headSha, expectedCandidate.headSha)) {
    failures.push(`stale CI evidence: head ${recorded.headSha} does not match candidate head ${expectedCandidate.headSha}`)
  }
  if (!sameSha(recorded.baseSha, expectedCandidate.baseSha)) {
    failures.push(`stale CI evidence: base ${recorded.baseSha} does not match candidate base ${expectedCandidate.baseSha}`)
  }
}

function verifyJobs(rawJobs: unknown, failures: string[]): void {
  const jobs = isRecord(rawJobs) ? rawJobs : {}
  for (const job of REQUIRED_CI_JOBS) {
    const result = jobs[job]
    if (result !== "success") failures.push(jobProblem(job, result))
  }
}

function verifyCoverageArtifacts(rawArtifacts: unknown, failures: string[]): void {
  const artifacts = Array.isArray(rawArtifacts)
    ? rawArtifacts.filter((item): item is string => typeof item === "string")
    : []
  for (const artifact of REQUIRED_COVERAGE_ARTIFACTS) {
    if (!artifacts.includes(artifact)) failures.push(`required coverage artifact ${artifact} is missing`)
  }
}

/** Verifies recorded evidence against the current candidate head and base. */
export function verifyEvidence(raw: unknown, expected: CiCandidate): EvidenceVerification {
  if (!isRecord(raw)) return { ok: false, failures: ["CI evidence is not a JSON object"] }
  const failures: string[] = []
  if (raw.schemaVersion !== 1) failures.push(`unsupported CI evidence schema version: ${String(raw.schemaVersion)}`)
  verifyCandidateIdentity(raw, expected, failures)
  verifyJobs(raw.jobs, failures)
  verifyCoverageArtifacts(raw.coverageArtifacts, failures)
  return { ok: failures.length === 0, failures }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} is not valid JSON`)
  }
}

function parseArgs(argv: readonly string[]): { command: string | undefined; out?: string; evidence?: string; head?: string; base?: string } {
  const options: { command: string | undefined; out?: string; evidence?: string; head?: string; base?: string } = { command: argv[0] }
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--out") options.out = argv[++index]
    else if (argument.startsWith("--out=")) options.out = argument.slice("--out=".length)
    else if (argument === "--evidence") options.evidence = argv[++index]
    else if (argument.startsWith("--evidence=")) options.evidence = argument.slice("--evidence=".length)
    else if (argument === "--head") options.head = argv[++index]
    else if (argument.startsWith("--head=")) options.head = argument.slice("--head=".length)
    else if (argument === "--base") options.base = argv[++index]
    else if (argument.startsWith("--base=")) options.base = argument.slice("--base=".length)
    else throw new Error(`unknown argument "${argument}"`)
  }
  return options
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureLines(failures: readonly string[]): string {
  return failures.map((failure) => "- " + failure).join("\n")
}

function parseEnvJson(name: string): unknown {
  try {
    return parseJson(process.env[name] ?? "", name)
  } catch (error) {
    return fail(`check-ci-evidence: ${errorMessage(error)}`)
  }
}

function runAggregate(): void {
  const evaluation = evaluateAggregate(parseEnvJson("NEEDS"))
  if (!evaluation.ok) fail(`CI aggregate failed:\n${failureLines(evaluation.failures)}`)
  console.log(`required CI jobs succeeded: ${evaluation.passed.join(", ")}`)
}

function runWrite(options: { out?: string }): void {
  if (!options.out) fail("check-ci-evidence: write requires --out <file>")
  let evidence: CiEvidence
  try {
    evidence = buildEvidence({
      candidate: { headSha: process.env.CANDIDATE_HEAD ?? "", baseSha: process.env.CANDIDATE_BASE ?? "" },
      needs: parseEnvJson("NEEDS"),
      workflow: process.env.CI_WORKFLOW ?? "ci.yml",
      event: process.env.CI_EVENT ?? "",
      runId: process.env.CI_RUN_ID ?? "",
      runAttempt: process.env.CI_RUN_ATTEMPT ?? "",
    })
  } catch (error) {
    fail(`check-ci-evidence: ${errorMessage(error)}`)
  }
  const target = path.resolve(options.out)
  writeFileSync(target, `${JSON.stringify(evidence, null, 2)}\n`, "utf8")
  console.log(`CI evidence written: ${target}`)
}

function runVerify(options: { evidence?: string; head?: string; base?: string }): void {
  const evidencePath = options.evidence
  const head = options.head
  const base = options.base
  if (!evidencePath || !head || !base) {
    fail("check-ci-evidence: verify requires --evidence <file> --head <sha> --base <sha>")
  }
  let raw: unknown
  try {
    raw = parseJson(readFileSync(path.resolve(evidencePath), "utf8"), evidencePath)
  } catch (error) {
    fail(`check-ci-evidence: ${errorMessage(error)}`)
  }
  const verification = verifyEvidence(raw, { headSha: head, baseSha: base })
  if (!verification.ok) fail(`CI evidence rejected:\n${failureLines(verification.failures)}`)
  console.log(`CI evidence verified for head ${head} and base ${base}`)
}

function main(): void {
  let options: ReturnType<typeof parseArgs>
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    fail(`check-ci-evidence: ${errorMessage(error)}`)
  }
  if (options.command === "aggregate") runAggregate()
  else if (options.command === "write") runWrite(options)
  else if (options.command === "verify") runVerify(options)
  else fail("check-ci-evidence: usage: aggregate | write --out <file> | verify --evidence <file> --head <sha> --base <sha>")
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  main()
}
