import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { createFakeDriver, isDefect } from "../drivers/fake.ts"
import { CASE_IDS, isCaseId, type CaseId, type Driver } from "./contract.ts"
import { parseEvidence, renderResults, renderTemplate, type CaseResult, type Evidence } from "./results.ts"
import { EXPERIMENT_ROOT, fixtureHash, judge, runCases } from "./run.ts"
import { SCENARIOS } from "./scenarios.ts"

const USAGE = `Usage, from experiments/agent-runtime:
  node src/cli.ts list
  node src/cli.ts run [--driver fake|<module>] [--case <id>]... [--out <directory>] [--live] [--defect <name>]
  node src/cli.ts replay <evidence.json> [--case <id>]...
  node src/cli.ts template

A driver module exports \`driver\` (see src/contract.ts). A driver that uses a real agent needs --live.
Exit codes: 0 no failure, 1 a failure or a replay that differs, 2 wrong usage.`

class UsageError extends Error {}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      driver: { type: "string", default: "fake" },
      case: { type: "string", multiple: true },
      out: { type: "string" },
      live: { type: "boolean", default: false },
      defect: { type: "string" },
    },
  })
  const [command, ...rest] = positionals
  const cases = values.case?.map(caseId)
  switch (command) {
    case "list":
      for (const scenario of SCENARIOS) console.log(`${scenario.id.padEnd(22)}${scenario.title}`)
      return 0
    case "template":
      process.stdout.write(renderTemplate())
      return 0
    case "run": {
      const driver = await loadDriver(values.driver, values.defect)
      if (driver.live && !values.live) throw new UsageError(`driver "${driver.id}" uses a real agent: add --live to allow it`)
      return run(driver, values.driver, cases, values.out)
    }
    case "replay":
      if (rest.length !== 1) throw new UsageError("replay needs one evidence file")
      return replay(rest[0]!, cases)
    default:
      throw new UsageError(command ? `unknown command "${command}"` : "a command is needed")
  }
}

function caseId(value: string): CaseId {
  if (!isCaseId(value)) throw new UsageError(`unknown case "${value}": use one of ${CASE_IDS.join(", ")}`)
  return value
}

async function loadDriver(name: string, defect?: string): Promise<Driver> {
  if (name === "fake") {
    if (defect !== undefined && !isDefect(defect)) throw new UsageError(`unknown defect "${defect}"`)
    return createFakeDriver(defect)
  }
  if (defect !== undefined) throw new UsageError("--defect is only for the fake driver")
  const module = await import(pathToFileURL(path.resolve(name)).href) as { driver?: Driver }
  if (!module.driver) throw new UsageError(`${name} does not export "driver"`)
  return module.driver
}

async function run(driver: Driver, driverArgument: string, cases: CaseId[] | undefined, out: string | undefined): Promise<number> {
  const directory = out === undefined ? undefined : path.resolve(out)
  const save = (evidence: Evidence) => {
    if (directory === undefined) return
    mkdirSync(directory, { recursive: true })
    const file = path.join(directory, "evidence.json")
    writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`)
    writeFileSync(path.join(directory, "results.md"), renderResults(evidence, publicPath(file), driverArgument === "fake" ? "fake" : publicPath(path.resolve(driverArgument))))
  }
  const evidence = await runCases(driver, {
    ...(cases ? { cases } : {}),
    onResult: (result, soFar) => {
      print(result)
      save(soFar)
    },
  })
  if (directory !== undefined) console.log(`written: ${directory}`)
  return evidence.cases.some((result) => result.outcome === "fail" || result.outcome === "error") ? 1 : 0
}

/** Relative to the experiment, or just the name: a page must not carry a path of this machine. */
function publicPath(file: string): string {
  const relative = path.relative(EXPERIMENT_ROOT, file)
  return relative.startsWith("..") || path.isAbsolute(relative) ? path.basename(file) : relative.replaceAll("\\", "/")
}

function replay(file: string, cases: CaseId[] | undefined): number {
  const evidence = parseEvidence(readFileSync(file, "utf8"))
  if (evidence.environment.fixtureHash !== fixtureHash()) console.log("note: the scenarios or fixtures changed since this recording")
  const selected = evidence.cases.filter((result) => result.observation && (!cases || cases.includes(result.id)))
  if (selected.length === 0) throw new UsageError("the evidence has no recorded observation for this selection")
  let differs = false
  for (const recorded of selected) {
    const scenario = SCENARIOS.find((candidate) => candidate.id === recorded.id)!
    const verdict = judge(scenario, recorded.observation!, recorded.claim.support)
    print({ ...recorded, ...verdict })
    if (verdict.outcome !== recorded.outcome) {
      differs = true
      console.log(`  recorded as ${recorded.outcome}`)
    }
  }
  return differs || selected.some((result) => result.outcome === "fail") ? 1 : 0
}

function print(result: CaseResult): void {
  console.log(`${result.outcome.padEnd(13)}${result.id.padEnd(22)}${result.support}${result.reason ? ` - ${result.reason}` : ""}`)
  if (result.cleanup) console.log(`  not cleaned up: ${result.cleanup}`)
  for (const check of result.checks) if (check.status !== "pass") console.log(`  ${check.status} ${check.id}: ${check.detail}`)
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  const usage = error instanceof UsageError || (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")
  console.error(usage ? `${(error as Error).message}\n\n${USAGE}` : error)
  process.exitCode = usage ? 2 : 1
}
