import type { Publication, ReleaseInput, ReleasePort } from "../engine/types.ts"
import { WorkerPlacementError } from "../engine/sessions.ts"
import { shell, tail } from "./exec.ts"
import { runOperation, type Invoker, type Operation as OperationSpec } from "./operations.ts"

interface Operation {
  run: string
  timeout?: number
}

/**
 * Release logic as shell commands, one per operation, run in the repository's worktree. Each gets
 * the input as JSON on stdin: repository, leg, commit, main branch and the parameters, untouched.
 *
 * - `check` (optional): exit 0 = it can be released; otherwise its output is the reason;
 * - `preview` (optional): its output is shown at the leg's gate;
 * - `publish`: answers the publication as JSON on stdout
 *   (`{ "status": "published", "summary": "…", "artifacts": [{ "name": "…", "version": "…" }] }`);
 *   a non-zero exit is a failed publication.
 */
/** Option keys CommandRelease reads from release.options. */
export const COMMAND_RELEASE_OPTIONS = {
  publish: "publish",
  check: "check",
  preview: "preview",
} as const

export const COMMAND_RELEASE_OPTION_KEYS: readonly string[] = Object.values(COMMAND_RELEASE_OPTIONS)

/** Option keys SkillRelease reads from release.options. */
export const SKILL_RELEASE_OPTIONS = {
  skill: "skill",
  model: "model",
  timeout: "timeout",
  check: "check",
  preview: "preview",
} as const

export const SKILL_RELEASE_OPTION_KEYS: readonly string[] = Object.values(SKILL_RELEASE_OPTIONS)

/** Option keys OperationRelease reads from release.options. */
export const RELEASE_OPERATION_OPTIONS = {
  operations: "operations",
} as const

export const RELEASE_OPERATION_OPTION_KEYS: readonly string[] = Object.values(RELEASE_OPERATION_OPTIONS)

export class CommandRelease implements ReleasePort {
  private readonly operations: { check?: Operation; preview?: Operation; publish: Operation }
  private readonly cwd: (repo: string) => string
  private readonly signal: AbortSignal | undefined

  constructor(options: Record<string, unknown>, repoDir: (repo: string) => string, signal?: AbortSignal) {
    const operation = (name: string, required: boolean): Operation | undefined => {
      const value = options[name]
      if (value === undefined && !required) return undefined
      if (typeof value === "string") return { run: value }
      if (typeof value === "object" && value !== null && typeof (value as Operation).run === "string") return value as Operation
      throw new Error(`release adapter "command": options.${name} must be a command, or { "run": "<command>" }`)
    }
    const check = operation(COMMAND_RELEASE_OPTIONS.check, false)
    const preview = operation(COMMAND_RELEASE_OPTIONS.preview, false)
    this.operations = { publish: operation(COMMAND_RELEASE_OPTIONS.publish, true)!, ...(check ? { check } : {}), ...(preview ? { preview } : {}) }
    this.cwd = repoDir
    this.signal = signal
  }

  async check(input: Omit<ReleaseInput, "workspace">): Promise<string | undefined> {
    if (!this.operations.check) return undefined
    const result = await this.call(this.operations.check, this.cwd(input.repo), input)
    if (result.cleanupFailed) return result.cleanupDiagnostic ?? "containment cleanup failed"
    return result.code === 0 ? undefined : tail(`${result.stdout}\n${result.stderr}`, 10) || `exit ${result.code}`
  }

  /** Empty when the release logic offers no preview. */
  async preview(input: ReleaseInput): Promise<string> {
    if (!this.operations.preview) return ""
    const result = await this.call(this.operations.preview, input.workspace.path, input)
    if (result.cleanupFailed) return `the preview failed: ${result.cleanupDiagnostic ?? "containment cleanup failed"}`
    return result.code === 0 ? result.stdout.trim() : `the preview failed (exit ${result.code}): ${tail(result.stderr || result.stdout, 10)}`
  }

  async publish(input: ReleaseInput & { sha: string }): Promise<Publication> {
    const result = await this.call(this.operations.publish, input.workspace.path, input)
    if (result.cleanupFailed) return { status: "failed", summary: result.cleanupDiagnostic ?? "containment cleanup failed", artifacts: [] }
    if (result.code !== 0) return { status: "failed", summary: tail(`${result.stdout}\n${result.stderr}`, 15) || `exit ${result.code}`, artifacts: [] }
    try {
      const value = JSON.parse(result.stdout) as Partial<Publication>
      if (value.status !== "published" && value.status !== "failed") throw new Error("status must be published or failed")
      return { ...value, status: value.status, summary: String(value.summary ?? ""), artifacts: Array.isArray(value.artifacts) ? value.artifacts : [] }
    } catch (error) {
      return { status: "failed", summary: `the release command did not answer a publication as JSON (${String(error)}): ${tail(result.stdout, 5)}`, artifacts: [] }
    }
  }

  private call(operation: Operation, cwd: string, input: object) {
    return shell(operation.run, { cwd, input: JSON.stringify(input), timeout: operation.timeout ?? 60 * 60_000, ...(this.signal ? { signal: this.signal } : {}) })
  }
}

/** One operation of a release skill, run by an LLM session that nobody watches. */
export interface SkillRun {
  skill: string
  operation: "check" | "preview" | "publish"
  /** Where the session works: the repository for `check`, the leg's worktree for the others. */
  directory: string
  /** What the skill is asked to release, with the commit for `publish`. */
  input: Omit<ReleaseInput, "workspace"> & { sha?: string }
  /** "provider/model#variant"; the model of the main session when absent. */
  model?: string
  /** Milliseconds. */
  timeout: number
  title: string
}

/** Runs a skill in a fresh session and returns its answer (parsed JSON when it is JSON). Throws when the session does not answer. */
export interface SkillRunner {
  runSkill(run: SkillRun): Promise<unknown>
}

/**
 * Release logic that needs judgment (a changelog to write, a version to choose), delegated to a skill
 * of the team, e.g. `pnb-library-release`. dev-rover opens a session with the skill, hands it the
 * operation and the input, and reads back a JSON answer:
 *
 * - `check` (default on): `{ "ok": true }` or `{ "ok": false, "reason": "…" }`; nothing is written;
 * - `preview` (default on): `{ "preview": "version, changelog…" }`, shown at the leg's gate; nothing is written;
 * - `publish`: the publication (`{ "status": "published", "summary": "…", "artifacts": [{ "name": "…", "version": "…" }] }`).
 */
export class SkillRelease implements ReleasePort {
  private readonly skill: string
  private readonly model: string | undefined
  private readonly timeout: number
  private readonly withCheck: boolean
  private readonly withPreview: boolean
  private readonly runner: SkillRunner | undefined
  private readonly repoDir: (repo: string) => string

  constructor(options: Record<string, unknown>, runner: SkillRunner | undefined, repoDir: (repo: string) => string) {
    const skill = options[SKILL_RELEASE_OPTIONS.skill]
    const model = options[SKILL_RELEASE_OPTIONS.model]
    const timeout = options[SKILL_RELEASE_OPTIONS.timeout]
    if (typeof skill !== "string" || !skill) throw new Error(`release adapter "skill": options.skill must name the skill, e.g. "pnb-library-release"`)
    if (model !== undefined && typeof model !== "string") throw new Error(`release adapter "skill": options.model must be "provider/model#variant"`)
    if (timeout !== undefined && (typeof timeout !== "number" || timeout <= 0)) throw new Error(`release adapter "skill": options.timeout is in minutes`)
    this.skill = skill
    this.model = model as string | undefined
    this.timeout = ((timeout as number | undefined) ?? 60) * 60_000
    this.withCheck = options[SKILL_RELEASE_OPTIONS.check] !== false
    this.withPreview = options[SKILL_RELEASE_OPTIONS.preview] !== false
    this.runner = runner
    this.repoDir = repoDir
  }

  async check(input: Omit<ReleaseInput, "workspace">): Promise<string | undefined> {
    if (!this.withCheck) return undefined
    try {
      const answer = await this.ask("check", this.repoDir(input.repo), input) as { ok?: unknown; reason?: unknown }
      if (answer?.ok === true) return undefined
      if (answer?.ok === false) return typeof answer.reason === "string" && answer.reason ? answer.reason : "the release skill refuses, without a reason"
      return `the release skill ${this.skill} did not answer the check as { "ok": … }`
    } catch (error) {
      if (error instanceof WorkerPlacementError) throw error
      return `the release skill ${this.skill} could not check: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  async preview(input: ReleaseInput): Promise<string> {
    if (!this.withPreview) return ""
    try {
      const answer = await this.ask("preview", input.workspace.path, withoutWorkspace(input)) as { preview?: unknown }
      return typeof answer?.preview === "string" ? answer.preview : `the release skill ${this.skill} did not answer the preview as { "preview": "…" }`
    } catch (error) {
      if (error instanceof WorkerPlacementError) throw error
      return `the preview failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  async publish(input: ReleaseInput & { sha: string }): Promise<Publication> {
    try {
      const value = await this.ask("publish", input.workspace.path, withoutWorkspace(input)) as Partial<Publication>
      if (value?.status !== "published" && value?.status !== "failed") {
        return { status: "failed", summary: `the release skill ${this.skill} did not answer a publication: ${JSON.stringify(value).slice(0, 300)}`, artifacts: [] }
      }
      return { ...value, status: value.status, summary: String(value.summary ?? ""), artifacts: Array.isArray(value.artifacts) ? value.artifacts : [] }
    } catch (error) {
      if (error instanceof WorkerPlacementError) throw error
      return { status: "failed", summary: `the release skill ${this.skill} did not finish: ${error instanceof Error ? error.message : String(error)}`, artifacts: [] }
    }
  }

  private ask(operation: SkillRun["operation"], directory: string, input: SkillRun["input"]): Promise<unknown> {
    if (!this.runner) throw new Error("this OpenCode cannot open the session the release skill needs")
    return this.runner.runSkill({
      skill: this.skill, operation, directory, input, timeout: this.timeout,
      title: `dev-rover · ${input.taskId} · release ${operation} ${input.repo}`,
      ...(this.model ? { model: this.model } : {}),
    })
  }
}

function withoutWorkspace<T extends ReleaseInput>(input: T): Omit<T, "workspace"> {
  // eslint-disable-next-line sonarjs/no-unused-vars -- Destructuring deliberately excludes the workspace from the transmitted input.
  const { workspace: _, ...rest } = input
  return rest
}

/**
 * Release logic described as configuration (an "mcp" adapter or a preset of one). Scope: taskId,
 * repo, leg, mainBranch, params, worktree (path), sha (publish only), options.
 * - `check` (optional): `{ ok, reason? }`; `preview` (optional): text, or `{ preview }`;
 * - `publish`: the publication, `{ status, summary, artifacts, url?, notes? }`.
 */
export class OperationRelease implements ReleasePort {
  private readonly operations: Record<string, OperationSpec>
  private readonly options: Record<string, unknown>
  private readonly invoker: Invoker
  private readonly adapter: string
  private readonly repoDir: (repo: string) => string

  constructor(input: { adapter: string; options: Record<string, unknown>; invoker: Invoker; repoDir: (repo: string) => string }) {
    const operations = input.options[RELEASE_OPERATION_OPTIONS.operations] as Record<string, OperationSpec> | undefined
    if (!operations?.publish) throw new Error(`release adapter "${input.adapter}": options.operations.publish is missing`)
    this.operations = operations
    this.options = input.options
    this.invoker = input.invoker
    this.adapter = input.adapter
    this.repoDir = input.repoDir
  }

  async check(input: Omit<ReleaseInput, "workspace">): Promise<string | undefined> {
    if (!this.operations.check) return undefined
    try {
      const answer = (await this.run("check", input, this.repoDir(input.repo))) as { ok?: unknown; reason?: unknown } | undefined
      if (answer?.ok === true) return undefined
      return typeof answer?.reason === "string" && answer.reason ? answer.reason : `the release logic of ${this.adapter} refuses, without a reason`
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  async preview(input: ReleaseInput): Promise<string> {
    if (!this.operations.preview) return ""
    try {
      const answer = await this.run("preview", { ...withoutWorkspace(input), worktree: input.workspace.path }, input.workspace.path)
      if (typeof answer === "string") return answer
      if (typeof (answer as { preview?: unknown })?.preview === "string") return (answer as { preview: string }).preview
      return JSON.stringify(answer)
    } catch (error) {
      return `the preview failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  async publish(input: ReleaseInput & { sha: string }): Promise<Publication> {
    try {
      const value = (await this.run("publish", { ...withoutWorkspace(input), worktree: input.workspace.path }, input.workspace.path)) as Partial<Publication> | undefined
      if (value?.status !== "published" && value?.status !== "failed") return { status: "failed", summary: `release adapter "${this.adapter}" did not answer a publication: ${JSON.stringify(value).slice(0, 300)}`, artifacts: [] }
      return { ...value, status: value.status, summary: String(value.summary ?? ""), artifacts: Array.isArray(value.artifacts) ? value.artifacts : [] }
    } catch (error) {
      return { status: "failed", summary: error instanceof Error ? error.message : String(error), artifacts: [] }
    }
  }

  private run(name: string, input: object, cwd: string): Promise<unknown> {
    return runOperation(name, this.operations[name]!, { ...input, options: this.options }, this.invoker, cwd)
  }
}

/** Each repository can bring its own release logic: the port picks the adapter of the repository. */
export class ReleaseByRepo implements ReleasePort {
  private readonly adapterOf: (repo: string) => ReleasePort | undefined

  constructor(adapterOf: (repo: string) => ReleasePort | undefined) {
    this.adapterOf = adapterOf
  }

  async check(input: Omit<ReleaseInput, "workspace">): Promise<string | undefined> {
    return this.adapterOf(input.repo)?.check?.(input)
  }

  async preview(input: ReleaseInput): Promise<string> {
    return (await this.adapterOf(input.repo)?.preview?.(input)) ?? ""
  }

  async publish(input: ReleaseInput & { sha: string }): Promise<Publication> {
    const adapter = this.adapterOf(input.repo)
    if (!adapter) return { status: "failed", summary: `no release adapter is configured for ${input.repo}`, artifacts: [] }
    return adapter.publish(input)
  }
}
