import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { coverageRequested, formatReuseLine, safeSnapshot, snapshotUnchanged, tailOf } from "./check-cache.ts"
import { createTaskInputContext, lookupTaskFacet, recordTaskFacet, type TaskInputContext } from "./check-inputs.ts"
import { acquireSlotSync, childSlotEnvironment, type AcquiredSlot } from "./slot-pool.ts"

/**
 * Runs one canonical check facet as a documented npm script would, consulting and recording the
 * content-keyed green-result cache and taking a machine-wide slot while the command runs.
 *
 * `node scripts/check-facet.ts typecheck|lint|test-web|test-e2e-web`
 */

export const FACET_COMMANDS: Readonly<Record<"typecheck" | "lint" | "test-web" | "test-e2e-web", string>> = {
  typecheck: "tsc --noEmit && tsc -p web/tsconfig.json --noEmit",
  lint: "eslint --config tooling/sonar/eslint.config.js .",
  "test-web": "vitest run --config vitest.web.config.ts",
  "test-e2e-web": "node scripts/e2e-build.ts && playwright test --config playwright.config.ts",
}

export type ScriptFacet = keyof typeof FACET_COMMANDS

/**
 * Fixed argv steps for each facet: spawned without a shell, so CLI arguments are passed verbatim
 * and can never be interpreted as shell syntax.
 */
const FACET_STEPS: Readonly<Record<ScriptFacet, readonly (readonly string[])[]>> = {
  typecheck: [["tsc", "--noEmit"], ["tsc", "-p", "web/tsconfig.json", "--noEmit"]],
  lint: [["eslint", "--config", "tooling/sonar/eslint.config.js", "."]],
  "test-web": [["vitest", "run", "--config", "vitest.web.config.ts"]],
  "test-e2e-web": [["node", "scripts/e2e-build.ts"], ["playwright", "test", "--config", "playwright.config.ts"]],
}

export type FacetCommandSteps = Partial<Record<ScriptFacet, readonly (readonly string[])[]>>

export interface RunFacetOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  args?: readonly string[]
  log?: (line: string) => void
  write?: (text: string) => void
  writeError?: (text: string) => void
  /** Override for tests: replaces the fixed command steps of a facet with fixture argv steps. */
  commands?: FacetCommandSteps
}

export interface RunFacetResult {
  readonly status: number
  readonly reused: boolean
  readonly durationMs: number
}

export function isScriptFacet(value: string | undefined): value is ScriptFacet {
  return value !== undefined && Object.hasOwn(FACET_COMMANDS, value)
}

function facetEnvironment(env: NodeJS.ProcessEnv, root: string, slot: AcquiredSlot): NodeJS.ProcessEnv {
  const childEnv = childSlotEnvironment(env, slot)
  const searchPath = [path.join(root, "node_modules", ".bin"), path.join(root, "tooling", "sonar", "node_modules", ".bin")].join(path.delimiter)
  const inheritedPath = env.PATH ?? env.Path
  if (env.PATH) childEnv.PATH = `${searchPath}${path.delimiter}${env.PATH}`
  else if (inheritedPath) childEnv.Path = `${searchPath}${path.delimiter}${inheritedPath}`
  else childEnv.PATH = searchPath
  return childEnv
}

function commandForStep(step: readonly string[], root: string): { command: string; args: string[] } {
  const [program, ...rest] = step
  if (program === undefined) return { command: "", args: [] }
  if (program === process.execPath) return { command: program, args: rest }
  if (program === "node") return { command: process.execPath, args: rest }
  // Workspaces may be hoisted to the checkout root or stay under tooling/sonar/node_modules, so every
  // CLI entry point is resolved from the JS file directly (spawning a bare name fails on Windows).
  const sonarModules = path.join(root, "tooling", "sonar", "node_modules")
  const rootModules = path.join(root, "node_modules")
  const scripts: Record<string, readonly string[]> = {
    tsc: [path.join(rootModules, "typescript", "bin", "tsc"), path.join(sonarModules, "typescript", "bin", "tsc")],
    eslint: [path.join(sonarModules, "eslint", "bin", "eslint.js"), path.join(rootModules, "eslint", "bin", "eslint.js")],
    vitest: [path.join(rootModules, "vitest", "vitest.mjs"), path.join(sonarModules, "vitest", "vitest.mjs")],
    playwright: [path.join(rootModules, "@playwright", "test", "cli.js"), path.join(sonarModules, "@playwright", "test", "cli.js")],
  }
  const target = scripts[program]?.find((candidate) => existsSync(candidate))
  if (target !== undefined) return { command: process.execPath, args: [target, ...rest] }
  return { command: program, args: rest }
}

/**
 * Resolves a facet's fixed argv step to a concrete executable and arguments, using the same
 * workspace-aware tool lookup as the runner. Exported so selected local gates run the identical
 * lint and Vitest entry points as the documented full facets.
 */
export function resolveFacetStep(step: readonly string[], root: string): { command: string; args: string[] } {
  return commandForStep(step, root)
}

function facetSteps(facet: ScriptFacet, args: readonly string[], options: RunFacetOptions): readonly (readonly string[])[] {
  const steps = (options.commands?.[facet] ?? FACET_STEPS[facet]).map((step) => [...step])
  if (args.length > 0 && steps.length > 0) {
    // `npm run lint -- <files>` lints those files instead of the repository root target.
    if (facet === "lint" && steps[steps.length - 1]!.at(-1) === ".") steps[steps.length - 1]!.pop()
    steps[steps.length - 1]!.push(...args)
  }
  return steps
}

function runCommand(facet: ScriptFacet, args: readonly string[], root: string, childEnv: NodeJS.ProcessEnv, write: (text: string) => void, writeError: (text: string) => void, options: RunFacetOptions): { status: number | null; output: string } {
  let status: number | null = 0
  let output = ""
  for (const step of facetSteps(facet, args, options)) {
    if (step.length === 0) continue
    const { command, args: argv } = commandForStep(step, root)
    const result = spawnSync(command, argv, {
      cwd: root,
      env: childEnv,
      shell: false,
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["inherit", "pipe", "pipe"],
      windowsHide: true,
    })
    if (result.stdout) write(result.stdout)
    if (result.stderr) writeError(result.stderr)
    if (result.error && result.status === null) writeError(`${result.error.message}\n`)
    output += `${result.stdout ?? ""}${result.stderr ?? ""}`
    status = result.status
    if (status !== 0) break
  }
  return { status, output }
}

export function runFacet(facet: ScriptFacet, options: RunFacetOptions = {}): RunFacetResult {
  const root = options.root ?? process.cwd()
  const env = options.env ?? process.env
  const log = options.log ?? ((line: string) => console.log(line))
  const write = options.write ?? ((text: string) => process.stdout.write(text))
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(text))
  const args = options.args ?? []
  const started = Date.now()
  const coverage = coverageRequested(env, args)
  let snapshot = coverage ? undefined : safeSnapshot(root)
  let context: TaskInputContext | undefined = snapshot !== undefined ? createTaskInputContext(root, snapshot) : undefined
  if (context !== undefined) {
    const hit = lookupTaskFacet({ root, facet, context, args, env })
    if (hit) {
      log(formatReuseLine(facet, hit))
      return { status: 0, reused: true, durationMs: Date.now() - started }
    }
  }
  const slot = acquireSlotSync({ root, checkId: facet, env, log })
  if (!coverage && snapshot === undefined) {
    snapshot = safeSnapshot(root)
    if (snapshot !== undefined) context = createTaskInputContext(root, snapshot)
  }
  const runStarted = Date.now()
  let outcome: { status: number | null; output: string }
  try {
    outcome = runCommand(facet, args, root, facetEnvironment(env, root, slot), write, writeError, options)
  } finally {
    slot.release()
  }
  const durationMs = Date.now() - runStarted
  if (outcome.status === 0 && !coverage && snapshot !== undefined && context !== undefined && snapshotUnchanged(root, snapshot)) {
    recordTaskFacet({ root, facet, context, args, durationMs, outputTail: tailOf(outcome.output), env })
  }
  return { status: outcome.status ?? 1, reused: false, durationMs }
}

function main(): never {
  const [facet, ...rest] = process.argv.slice(2)
  if (!isScriptFacet(facet)) {
    console.error(`usage: node scripts/check-facet.ts <${Object.keys(FACET_COMMANDS).join("|")}>`)
    process.exit(2)
  }
  const result = runFacet(facet, { args: rest })
  process.exit(result.status)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  main()
}
