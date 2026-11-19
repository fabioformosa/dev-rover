import type { ReleaseConfig } from "../config/index.ts"
import type { Publication, ReleaseInput, ReleasePort } from "../engine/types.ts"
import { shell, tail } from "./exec.ts"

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
export class CommandRelease implements ReleasePort {
  private operations: { check?: Operation; preview?: Operation; publish: Operation }
  private cwd: (repo: string) => string
  private signal: AbortSignal | undefined

  constructor(options: Record<string, unknown>, repoDir: (repo: string) => string, signal?: AbortSignal) {
    const operation = (name: string, required: boolean): Operation | undefined => {
      const value = options[name]
      if (value === undefined && !required) return undefined
      if (typeof value === "string") return { run: value }
      if (typeof value === "object" && value !== null && typeof (value as Operation).run === "string") return value as Operation
      throw new Error(`release adapter "command": options.${name} must be a command, or { "run": "<command>" }`)
    }
    const check = operation("check", false)
    const preview = operation("preview", false)
    this.operations = { publish: operation("publish", true)!, ...(check ? { check } : {}), ...(preview ? { preview } : {}) }
    this.cwd = repoDir
    this.signal = signal
  }

  async check(input: Omit<ReleaseInput, "workspace">): Promise<string | undefined> {
    if (!this.operations.check) return undefined
    const result = await this.call(this.operations.check, this.cwd(input.repo), input)
    return result.code === 0 ? undefined : tail(`${result.stdout}\n${result.stderr}`, 10) || `exit ${result.code}`
  }

  /** Empty when the release logic offers no preview. */
  async preview(input: ReleaseInput): Promise<string> {
    if (!this.operations.preview) return ""
    const result = await this.call(this.operations.preview, input.workspace.path, input)
    return result.code === 0 ? result.stdout.trim() : `the preview failed (exit ${result.code}): ${tail(result.stderr || result.stdout, 10)}`
  }

  async publish(input: ReleaseInput & { sha: string }): Promise<Publication> {
    const result = await this.call(this.operations.publish, input.workspace.path, input)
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

/** Each repository can bring its own release logic: the port picks the adapter of the repository. */
export class ReleaseByRepo implements ReleasePort {
  private adapterOf: (repo: string) => ReleasePort | undefined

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

export function releaseAdapter(config: ReleaseConfig, repoDir: (repo: string) => string, signal?: AbortSignal): ReleasePort | undefined {
  switch (config.adapter) {
    case "none":
      return undefined
    case "command":
      return new CommandRelease(config.options, repoDir, signal)
    default:
      throw new Error(`release adapter "${config.adapter}" is not available in this version: use "command" or "none"`)
  }
}
