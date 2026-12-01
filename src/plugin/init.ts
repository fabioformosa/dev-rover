import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { exec } from "../adapters/exec.ts"
import { DRIVE_LAYERS, type CheckConfig, type DriveLayer } from "../config/index.ts"
import { deriveChecks } from "../config/derive.ts"
import { REPO_SCHEMA, SCHEMA_BASE } from "../config/pin.ts"

export const CONFIG_SCHEMA = `${SCHEMA_BASE}/config.schema.json`
export { REPO_SCHEMA } from "../config/pin.ts"

/** Conventional checks suggested from files in the repository root. Never runs the build. */
export function detectChecks(dir: string): CheckConfig[] {
  return deriveChecks(dir).checks
}

export async function detectMainBranch(dir: string): Promise<string | undefined> {
  const remote = await exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir })
  if (remote.code === 0) return remote.stdout.trim().replace(/^origin\//, "")
  const current = await exec("git", ["branch", "--show-current"], { cwd: dir })
  return current.code === 0 && current.stdout.trim() ? current.stdout.trim() : undefined
}

/** Project settings only: the checks and the main branch are read from the repository at every run. */
export function projectScaffold(_dir: string) {
  return {
    $schema: CONFIG_SCHEMA,
    tracker: { adapter: "local-md", options: { dir: "tasks", prefix: "DR" } },
    ci: { adapter: "none" },
    vcs: { worktrees: "../worktrees" },
    run: { human_review_point: "before-merge" },
  }
}

export function projectConfigText(config: ReturnType<typeof projectScaffold>): string {
  return `// dev-rover configuration of the project, committed. See docs/design.md §5.\n${JSON.stringify(config, null, 2)}\n`
}

export const LOCAL_CONFIG_IGNORE = ".dev-rover/config.local.jsonc"

export function ignoreLocalConfig(contents: string): string {
  if (contents.split(/\r?\n/).includes(LOCAL_CONFIG_IGNORE)) return contents
  const eol = contents.includes("\r\n") ? "\r\n" : "\n"
  return `${contents}${contents && !contents.endsWith("\n") ? eol : ""}${LOCAL_CONFIG_IGNORE}${eol}`
}

/**
 * A starting configuration for a project without one: work items as markdown files, no CI. The
 * checks are not written: a run derives them from the build files. Existing files are never overwritten.
 */
export async function initProject(dir: string): Promise<string[]> {
  const notes: string[] = []
  const file = path.join(dir, ".dev-rover", "config.jsonc")
  if (existsSync(file)) {
    notes.push(`${file} already exists: left as it is`)
  } else {
    const config = projectScaffold(dir)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, projectConfigText(config))
    notes.push(`wrote ${file}`)
    const checks = detectChecks(dir)
    const commands = checks.map((c) => `${c.id} (${c.run})`).join(", ")
    notes.push(checks.length > 0
      ? `checks derived from the build files at every run (not written): ${commands}`
      : "no checks found in the build files: a run asks for them, or set \"checks\" in .dev-rover/repo.jsonc")
  }
  const ignore = path.join(dir, ".gitignore")
  const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8") : ""
  const updated = ignoreLocalConfig(ignored)
  if (updated !== ignored) {
    appendFileSync(ignore, updated.slice(ignored.length))
    notes.push(`added ${LOCAL_CONFIG_IGNORE} to .gitignore`)
  }
  return notes
}

/**
 * The repository file of one repository, for an owner who wants to pin its checks: the derived
 * ones as a starting point to edit. The main branch stays derived from origin.
 */
export async function initRepo(dir: string): Promise<string[]> {
  const file = path.join(dir, ".dev-rover", "repo.jsonc")
  if (existsSync(file)) return [`${file} already exists: left as it is`]
  if (!existsSync(dir)) return [`${dir} does not exist`]
  const checks = detectChecks(dir)
  const repo = { $schema: REPO_SCHEMA, checks }
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `// dev-rover facts of this repository, committed with it.\n${JSON.stringify(repo, null, 2)}\n`)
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
    const suffix = effort ? `#${effort}` : ""
    proposal[layer] = `${model.providerID}/${model.id}${suffix}`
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
    const config = { $schema: CONFIG_SCHEMA, drive_mode: driveMode }
    writeFileSync(userConfigPath, `// Your dev-rover configuration, for every project. drive_mode: the most each drive mode may use,\n// as "provider/model#effort" with the provider's model ID. Proposed by /dev-rover init: check it.\n${JSON.stringify(config, null, 2)}\n`)
    return [`wrote ${userConfigPath} with the drive modes: ${listed} (default eco; a run chooses with --drive-mode)`]
  }
  if (/"drive_mode"\s*:/.test(readFileSync(userConfigPath, "utf8"))) return [`drive modes already in ${userConfigPath}: left as they are`]
  return [`${userConfigPath} has no drive modes; add, and check:\n\n\`\`\`jsonc\n"drive_mode": ${JSON.stringify(driveMode, null, 2)}\n\`\`\``]
}
