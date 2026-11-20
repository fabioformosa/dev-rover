import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { exec } from "../adapters/exec.ts"
import { DRIVE_LAYERS, type CheckConfig, type DriveLayer } from "../config/index.ts"

/** The checks a repository already declares, read from its build files. Nothing is invented. */
export function detectChecks(dir: string): CheckConfig[] {
  const packageFile = path.join(dir, "package.json")
  if (existsSync(packageFile)) {
    const scripts = (JSON.parse(readFileSync(packageFile, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}
    return ["build", "typecheck", "lint", "test"].filter((name) => scripts[name]).map((name) => ({ id: name, run: name === "test" ? "npm test" : `npm run ${name}` }))
  }
  const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew"
  if (existsSync(path.join(dir, "gradlew")) || existsSync(path.join(dir, "gradlew.bat"))) {
    return [{ id: "compile", run: `${gradlew} compileJava compileTestJava` }, { id: "test", run: `${gradlew} test` }]
  }
  if (existsSync(path.join(dir, "pom.xml"))) return [{ id: "verify", run: "mvn -q verify" }]
  if (existsSync(path.join(dir, "Makefile"))) return [{ id: "test", run: "make test" }]
  return []
}

export async function detectMainBranch(dir: string): Promise<string | undefined> {
  const remote = await exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir })
  if (remote.code === 0) return remote.stdout.trim().replace(/^origin\//, "")
  const current = await exec("git", ["branch", "--show-current"], { cwd: dir })
  return current.code === 0 && current.stdout.trim() ? current.stdout.trim() : undefined
}

/**
 * A starting configuration for a project without one: work items as markdown files, no CI, the
 * checks found in the build files. Existing files are never overwritten.
 */
export async function initProject(dir: string): Promise<string[]> {
  const notes: string[] = []
  const file = path.join(dir, ".dev-rover", "config.jsonc")
  if (existsSync(file)) {
    notes.push(`${file} already exists: left as it is`)
  } else {
    const checks = detectChecks(dir)
    const main = await detectMainBranch(dir)
    const config = {
      $schema: "https://dev-rover.dev/config.schema.json",
      tracker: { adapter: "local-md", options: { dir: "tasks", prefix: "DR" } },
      ci: { adapter: "none" },
      vcs: { ...(main ? { main_branch: main } : {}), worktrees: "../worktrees" },
      checks,
      policy: { human_review_point: "before-merge" },
    }
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `// dev-rover configuration of the project, committed. See docs/design.md §5.\n${JSON.stringify(config, null, 2)}\n`)
    notes.push(`wrote ${file}`)
    notes.push(checks.length > 0 ? `checks found: ${checks.map((c) => `${c.id} (${c.run})`).join(", ")}` : "no checks found in the build files: add them to \"checks\"")
    if (!main) notes.push("main branch not found: set vcs.main_branch")
  }
  const ignore = path.join(dir, ".gitignore")
  const local = ".dev-rover/config.local.jsonc"
  const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8") : ""
  if (!ignored.split(/\r?\n/).includes(local)) {
    appendFileSync(ignore, `${ignored && !ignored.endsWith("\n") ? "\n" : ""}${local}\n`)
    notes.push(`added ${local} to .gitignore`)
  }
  return notes
}

/** The repository file of one repository of the catalog: its checks and main branch. */
export async function initRepo(dir: string): Promise<string[]> {
  const file = path.join(dir, ".dev-rover", "repo.jsonc")
  if (existsSync(file)) return [`${file} already exists: left as it is`]
  if (!existsSync(dir)) return [`${dir} does not exist`]
  const checks = detectChecks(dir)
  const main = await detectMainBranch(dir)
  const repo = { $schema: "https://dev-rover.dev/repo.schema.json", ...(main ? { vcs: { main_branch: main } } : {}), checks }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `// dev-rover facts of this repository, committed with it.\n${JSON.stringify(repo, null, 2)}\n`)
  return [`wrote ${file}`, checks.length > 0 ? `checks found: ${checks.map((c) => c.id).join(", ")}` : "no checks found: add them to \"checks\""]
}

/** A model OpenCode offers, as init reads it to propose the drive modes. */
export interface OfferedModel {
  providerID: string
  /** The provider's model ID. */
  id: string
  /** The efforts the model accepts (its variants). */
  variants: string[]
  /** USD per million tokens, input plus output; absent or 0 when the provider does not say. */
  cost?: number
}

/** The efforts a layer prefers, in order, among the variants a model offers. */
const EFFORTS: Record<DriveLayer, string[]> = {
  eco: ["low", "minimal", "medium"],
  cruise: ["medium", "high"],
  expedition: ["high", "xhigh", "max"],
}

/**
 * A first mapping of the layers to "provider/model#effort", from the models of the session's
 * provider: by price when the provider tells it (the cheapest for eco, the dearest for
 * expedition), otherwise the session's model at a growing effort. A proposal: the human edits it.
 */
export function proposeDriveModes(models: OfferedModel[], session?: { providerID: string; id: string }): Record<DriveLayer, string> | undefined {
  const provider = session?.providerID ?? mostFrequent(models.map((m) => m.providerID))
  const candidates = models.filter((m) => m.providerID === provider)
  if (candidates.length === 0) return undefined
  const priced = candidates.filter((m) => (m.cost ?? 0) > 0).sort((a, b) => a.cost! - b.cost!)
  const own = candidates.find((m) => m.id === session?.id) ?? candidates[0]!
  const pick: Record<DriveLayer, OfferedModel> = priced.length >= 2 && priced[0]!.cost !== priced.at(-1)!.cost
    ? { eco: priced[0]!, cruise: priced[Math.floor((priced.length - 1) / 2)]!, expedition: priced.at(-1)! }
    : { eco: own, cruise: own, expedition: own }
  const proposal = {} as Record<DriveLayer, string>
  for (const layer of DRIVE_LAYERS) {
    const model = pick[layer]
    const effort = EFFORTS[layer].find((e) => model.variants.includes(e))
    proposal[layer] = `${model.providerID}/${model.id}${effort ? `#${effort}` : ""}`
  }
  return proposal
}

function mostFrequent(values: string[]): string | undefined {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/**
 * The models of the drive modes belong to the user (they depend on the subscription): written to
 * the user configuration when it does not exist yet, otherwise only proposed.
 */
export function initDriveModes(userConfigPath: string, proposal: Record<DriveLayer, string> | undefined): string[] {
  if (!proposal) return ["no model offered by OpenCode: map drive_mode.eco, .cruise and .expedition to \"provider/model#effort\" by hand"]
  const driveMode = { default: "eco", ...proposal }
  const listed = DRIVE_LAYERS.map((layer) => `${layer} ${proposal[layer]}`).join(", ")
  if (!existsSync(userConfigPath)) {
    mkdirSync(path.dirname(userConfigPath), { recursive: true })
    const config = { $schema: "https://dev-rover.dev/config.schema.json", drive_mode: driveMode }
    writeFileSync(userConfigPath, `// Your dev-rover configuration, for every project. drive_mode: the most each drive mode may use,\n// as "provider/model#effort" with the provider's model ID. Proposed by /dev-rover init: check it.\n${JSON.stringify(config, null, 2)}\n`)
    return [`wrote ${userConfigPath} with the drive modes: ${listed} (default eco; a run chooses with --drive-mode)`]
  }
  if (/"drive_mode"\s*:/.test(readFileSync(userConfigPath, "utf8"))) return [`drive modes already in ${userConfigPath}: left as they are`]
  return [`${userConfigPath} has no drive modes; add, and check:\n\n\`\`\`jsonc\n"drive_mode": ${JSON.stringify(driveMode, null, 2)}\n\`\`\``]
}
