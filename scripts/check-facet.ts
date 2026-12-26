import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { cacheFlags, coverageRequested, formatReuseLine, lookupFacet, recordFacet, safeSnapshot, snapshotUnchanged, tailOf, type CheckCacheHit, type TreeSnapshot } from "./check-cache.ts"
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

export interface RunFacetOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  args?: readonly string[]
  log?: (line: string) => void
  write?: (text: string) => void
  writeError?: (text: string) => void
}

export interface RunFacetResult {
  readonly status: number
  readonly reused: boolean
  readonly durationMs: number
}

export function isScriptFacet(value: string | undefined): value is ScriptFacet {
  return value !== undefined && Object.hasOwn(FACET_COMMANDS, value)
}

function facetFlags(env: NodeJS.ProcessEnv, args: readonly string[]): string {
  const base = cacheFlags(env)
  return args.length === 0 ? base : `${base}\0args:${JSON.stringify(args)}`
}

function cachedHit(facet: ScriptFacet, root: string, env: NodeJS.ProcessEnv, snapshot: TreeSnapshot, flags: string): CheckCacheHit | undefined {
  return lookupFacet({ root, facet, fingerprint: snapshot.content, flags, env })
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

function quoteArgument(argument: string): string {
  return /\s/.test(argument) ? `"${argument.replaceAll('"', '\\"')}"` : argument
}

function facetCommand(facet: ScriptFacet, args: readonly string[]): string {
  const command = FACET_COMMANDS[facet]
  return args.length === 0 ? command : `${command} ${args.map(quoteArgument).join(" ")}`
}

function runCommand(facet: ScriptFacet, args: readonly string[], root: string, childEnv: NodeJS.ProcessEnv, write: (text: string) => void, writeError: (text: string) => void): { status: number | null; output: string } {
  const result = spawnSync(facetCommand(facet, args), {
    cwd: root,
    env: childEnv,
    shell: true,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["inherit", "pipe", "pipe"],
    windowsHide: true,
  })
  if (result.stdout) write(result.stdout)
  if (result.stderr) writeError(result.stderr)
  if (result.error && result.status === null) writeError(`${result.error.message}\n`)
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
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
  const flags = facetFlags(env, args)
  let snapshot = coverage ? undefined : safeSnapshot(root)
  if (snapshot !== undefined) {
    const hit = cachedHit(facet, root, env, snapshot, flags)
    if (hit) {
      log(formatReuseLine(facet, hit))
      return { status: 0, reused: true, durationMs: Date.now() - started }
    }
  }
  const slot = acquireSlotSync({ root, checkId: facet, env, log })
  snapshot ??= coverage ? undefined : safeSnapshot(root)
  const runStarted = Date.now()
  let outcome: { status: number | null; output: string }
  try {
    outcome = runCommand(facet, args, root, facetEnvironment(env, root, slot), write, writeError)
  } finally {
    slot.release()
  }
  const durationMs = Date.now() - runStarted
  if (outcome.status === 0 && !coverage && snapshot !== undefined && snapshotUnchanged(root, snapshot)) {
    recordFacet({ root, facet, fingerprint: snapshot.content, durationMs, outputTail: tailOf(outcome.output), flags, env })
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
  main()
}
