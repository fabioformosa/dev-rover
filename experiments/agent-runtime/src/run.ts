import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { rm } from "node:fs/promises"
import type { Fixture } from "./fixture.ts"
import { readdirSync, readFileSync } from "node:fs"
import { arch, cpus, release } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { CaseId, Driver, Support } from "./contract.ts"
import type { Environment, Evidence, CaseResult, Outcome } from "./results.ts"
import { sanitizer } from "./sanitize.ts"
import { CaseContext, SCENARIOS, type Check, type Observation, type Scenario } from "./scenarios.ts"

export const EXPERIMENT_ROOT = fileURLToPath(new URL("../", import.meta.url))

export interface RunOptions {
  cases?: readonly CaseId[]
  /** Called after each case with everything so far, so that a later crash loses nothing. */
  onResult?: (result: CaseResult, evidence: Evidence) => void
}

/** Runs the cases one at a time, so that timings and memory are not disturbed by each other. */
export async function runCases(driver: Driver, options: RunOptions = {}): Promise<Evidence> {
  const description = sanitizer(driver.secrets).value(await driver.describe())
  const cases: CaseResult[] = []
  const evidence: Evidence = { format: 1, driver: { id: driver.id, live: driver.live, ...description }, environment: environment(), cases }
  for (const scenario of SCENARIOS) {
    if (options.cases && !options.cases.includes(scenario.id)) continue
    const result = await runCase(driver, scenario)
    cases.push(result)
    options.onResult?.(result, evidence)
  }
  return evidence
}

async function runCase(driver: Driver, scenario: Scenario): Promise<CaseResult> {
  const claim = driver.claims[scenario.id]
  const base = { id: scenario.id, claim }
  if (claim.support === "unsupported") return { ...base, outcome: "not-run", support: "unsupported", reason: claim.note ?? "the driver declares it unsupported", checks: [] }
  if (scenario.needs && !driver.faults.includes(scenario.needs)) {
    return { ...base, outcome: "not-run", support: "unverified", reason: `the driver cannot produce the condition "${scenario.needs}"`, checks: [] }
  }

  let context: CaseContext | undefined
  let clean = sanitizer(driver.secrets)
  let result: CaseResult
  try {
    context = new CaseContext(driver, scenario.id)
    clean = sanitizer(driver.secrets, context.fixture.root)
    // Judged after sanitising: a replay then reads exactly what this verdict was based on.
    const observation = clean.value(await scenario.observe(context))
    result = { ...base, ...judge(scenario, observation, claim.support), durationMs: Math.round(performance.now() - context.start), observation }
  } catch (error) {
    result = { ...base, outcome: "error", support: "unverified", reason: clean.text(String(error)), checks: [] }
  }
  try {
    await context?.closeAll()
    if (context) await disposeFixture(context.fixture)
  } catch (error) {
    // Usually a process that outlived the case and still holds the directory.
    result.cleanup = clean.text(String(error))
  }
  return result
}

/** Windows can briefly lock a profile directory after the native client has exited. */
export async function disposeFixture(fixture: Fixture) {
  try { fixture.dispose() }
  catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}

/** The verdict on an observation, from a run or from a recording. */
export function judge(scenario: Scenario, observation: Observation, claimed: Support): { outcome: Outcome; support: Support; checks: Check[]; reason?: string } {
  const failure = observation.sessions.flatMap((session) => session.turns).find((turn) => turn.end.kind === "failed" && turn.end.failure === "auth")
  const checks = scenario.check(observation)
  // A missing credential says nothing about what the agent can do.
  if (failure && scenario.needs !== "missing-auth") {
    return { outcome: "inconclusive", support: "unverified", checks, reason: "the agent had no usable credential" }
  }
  if (checks.some((check) => check.status === "fail")) return { outcome: "fail", support: "unverified", checks }
  if (checks.some((check) => check.status === "unknown")) return { outcome: "inconclusive", support: "unverified", checks }
  return { outcome: "pass", support: claimed, checks }
}

function environment(): Environment {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", args, { cwd: EXPERIMENT_ROOT, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim()
    } catch {
      return undefined
    }
  }
  const status = git("status", "--porcelain", "--", ".")
  return {
    date: new Date().toISOString(),
    os: `${process.platform} ${release()} ${arch()}`,
    cpus: cpus().length,
    node: process.version,
    harnessCommit: git("rev-parse", "HEAD") ?? "unknown",
    harnessClean: status === "",
    fixtureHash: fixtureHash(),
  }
}

/** What the agents were asked and given. Results with different hashes are not comparable. */
export function fixtureHash(): string {
  const hash = createHash("sha256")
  const files = [
    "src/scenarios.ts",
    "src/fixture.ts",
    ...readdirSync(path.join(EXPERIMENT_ROOT, "fixtures"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(EXPERIMENT_ROOT, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
      .sort(),
  ]
  // Line endings depend on the checkout, not on the content.
  for (const file of files) hash.update(`${file}\0${readFileSync(path.join(EXPERIMENT_ROOT, file), "utf8").replaceAll("\r\n", "\n")}\0`)
  return hash.digest("hex").slice(0, 16)
}
