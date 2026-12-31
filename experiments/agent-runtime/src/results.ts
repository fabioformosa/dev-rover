import { CASE_IDS, type CaseId, type Claim, type DriverDescription, type Support } from "./contract.ts"
import { SCENARIOS, type Check, type Observation } from "./scenarios.ts"

export type Outcome = "pass" | "fail" | "inconclusive" | "not-run" | "error"

export interface Environment {
  date: string
  os: string
  cpus: number
  node: string
  harnessCommit: string
  /** False when the harness had uncommitted changes: the commit alone does not reproduce the run. */
  harnessClean: boolean
  fixtureHash: string
}

export interface CaseResult {
  id: CaseId
  claim: Claim
  outcome: Outcome
  /** What the evidence allows to say; the claim of the driver only after a pass. */
  support: Support
  reason?: string
  checks: Check[]
  /** Why the directory of the case could not be removed: something may still be running in it. */
  cleanup?: string
  durationMs?: number
  observation?: Observation
}

export interface Evidence {
  format: 1
  driver: DriverDescription & { id: string; live: boolean }
  environment: Environment
  cases: CaseResult[]
}

export function parseEvidence(text: string): Evidence {
  const raw = JSON.parse(text) as Partial<Evidence> | null
  if (raw?.format !== 1 || !Array.isArray(raw.cases)) throw new Error("not an evidence file of this harness (format 1)")
  return raw as Evidence
}

interface Metrics {
  startupMs: number | null
  peakRssBytes: number | null
  usage: { inputTokens: number; outputTokens: number; costUsd: number | null } | null
}

/** Null means that the transport did not expose it, never zero. */
export function metrics(observation: Observation): Metrics {
  const [first] = observation.sessions
  const turn = first?.turns[0]
  const memory = observation.sessions.flatMap((session) => (session.peakRssBytes === null ? [] : [session.peakRssBytes]))
  const usage = observation.sessions.flatMap((session) => session.turns).flatMap((turn) => turn.events).flatMap((event) => (event.type === "usage" ? [event] : []))
  const costs = usage.flatMap((event) => (event.costUsd === undefined ? [] : [event.costUsd]))
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  return {
    startupMs: first && turn && turn.firstEventMs !== null ? turn.startedAt + turn.firstEventMs - first.startedAt : null,
    peakRssBytes: memory.length > 0 ? Math.max(...memory) : null,
    usage: usage.length === 0 ? null : {
      inputTokens: sum(usage.map((event) => event.inputTokens)),
      outputTokens: sum(usage.map((event) => event.outputTokens)),
      costUsd: costs.length > 0 ? sum(costs) : null,
    },
  }
}

const NOT_EXPOSED = "not exposed"

/** The common results page. `evidencePath` is how the replay commands name the evidence file. */
export function renderResults(evidence: Evidence, evidencePath: string, driverArgument = evidence.driver.id): string {
  const { driver, environment } = evidence
  const live = driver.live ? " --live" : ""
  return `${[
    `# Results: ${driver.id}`,
    "",
    driver.live ? "A real agent produced these results." : "**A scripted agent produced these results. They validate the harness and say nothing about any vendor.**",
    "",
    "## Versions",
    "",
    ...table(["Item", "Value"], [
      ["Agent", `${driver.agent} ${driver.agentVersion}`],
      ["Transport", driver.transport],
      ["Packages", Object.entries(driver.packages).map(([name, version]) => `${name} ${version}`).join(", ") || "none"],
      ["Supported versions", driver.supportedVersions],
      ["Model and effort", `${driver.model}, ${driver.effort}`],
      ["Authentication", driver.authentication],
      ["System", `${environment.os}, ${environment.cpus} CPUs, Node ${environment.node}`],
      ["Harness", `${environment.harnessCommit}${environment.harnessClean ? "" : " with uncommitted changes"}, fixtures ${environment.fixtureHash}`],
      ["Date", environment.date],
    ]),
    "",
    "## Capabilities",
    "",
    ...table(["Case", "Status", "Outcome", "Why"], evidence.cases.map((result) => [result.id, result.support, result.outcome, why(result)])),
    "",
    "## Measurements",
    "",
    "Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.",
    "",
    ...table(["Case", "Startup", "Total", "Memory", "Tokens in/out"], evidence.cases.filter((result) => result.observation).map((result) => measurementRow(result))),
    "",
    "## Limitations",
    "",
    ...(driver.limitations.length > 0 ? driver.limitations.map((limitation) => `- ${limitation}`) : ["None recorded."]),
    "",
    "## Replay",
    "",
    "`replay` judges the recorded observation again, offline. `run` repeats the case.",
    "",
    "```sh",
    ...evidence.cases.flatMap((result) => [
      ...(result.observation ? [`node src/cli.ts replay ${evidencePath} --case ${result.id}`] : []),
      `node src/cli.ts run --driver ${driverArgument}${live} --case ${result.id}`,
    ]),
    "```",
    "",
  ].join("\n")}`
}

function why(result: CaseResult): string {
  return [
    result.reason ?? (result.outcome === "pass" ? result.claim.note : undefined),
    ...result.checks.filter((check) => check.status !== "pass").map((check) => `${check.id} ${check.status}: ${check.detail}`),
    result.cleanup && `not cleaned up: ${result.cleanup}`,
  ].filter(Boolean).join("; ")
}

function measurementRow(result: CaseResult): string[] {
  const { startupMs, peakRssBytes, usage } = metrics(result.observation!)
  const cost = usage?.costUsd == null ? "" : ` ($${usage.costUsd.toFixed(4)})`
  return [
    result.id,
    startupMs === null ? "no event" : `${startupMs} ms`,
    `${result.durationMs} ms`,
    peakRssBytes === null ? NOT_EXPOSED : `${Math.round(peakRssBytes / 1024 / 1024)} MiB`,
    usage ? `${usage.inputTokens} / ${usage.outputTokens}${cost}` : NOT_EXPOSED,
  ]
}

function table(header: string[], rows: string[][]): string[] {
  const line = (cells: string[]) => `| ${cells.map((cell) => cell.replace(/\s+/g, " ").replaceAll("|", String.raw`\|`)).join(" | ")} |`
  return [line(header), line(header.map(() => "---")), ...rows.map(line)]
}

/** The empty page: what a spike fills in for a transport the harness cannot drive. */
export function renderTemplate(): string {
  const blank = "_fill in_"
  return `${[
    "# Results: _driver_",
    "",
    "Generated by `node src/cli.ts template`. `run --out` writes the same page already filled in; use this one for a transport the harness cannot drive.",
    "",
    "Status is `native`, `emulated`, `unsupported` or `unverified`. A case without a passing run is `unverified`, and so is a case that only lacked a credential. `unsupported` needs a source or an observed refusal.",
    "",
    "## Versions",
    "",
    ...table(["Item", "Value"], ["Agent", "Transport", "Packages", "Supported versions", "Model and effort", "Authentication", "System", "Harness", "Date"].map((item) => [item, blank])),
    "",
    "## Capabilities",
    "",
    ...table(["Case", "What it shows", "Status", "Outcome", "Why"], CASE_IDS.map((id) => [id, SCENARIOS.find((scenario) => scenario.id === id)!.title, "unverified", "not-run", blank])),
    "",
    "## Measurements",
    "",
    "Write `not exposed` for a value the transport does not give. Never write zero for it.",
    "",
    ...table(["Case", "Startup", "Total", "Memory", "Tokens in/out"], CASE_IDS.map((id) => [id, blank, blank, blank, blank])),
    "",
    "## Limitations",
    "",
    `- ${blank}`,
    "",
    "## Replay",
    "",
    "One command per case. Prefer an offline replay of recorded evidence.",
    "",
    "```sh",
    "node src/cli.ts replay results/<driver>/evidence.json --case <case>",
    "node src/cli.ts run --driver <path to driver> --live --case <case>",
    "```",
    "",
  ].join("\n")}`
}
