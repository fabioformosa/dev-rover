import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { PipelineResolution } from "../adapters/ci-ops.ts"
import { hubRepoFile } from "../config/load.ts"
import { pinRepoSettings } from "../config/pin.ts"
import { DEFAULT_REPO, type LaunchInput, type RepoAnswers } from "../engine/types.ts"
import type { Project } from "./project.ts"
import type { SetupQuestion } from "./setup.ts"

type Ask = (questions: SetupQuestion[]) => Promise<string[][] | undefined>

/** A repository of the run whose settings nothing states: no file sets them and none can be derived. */
export interface MissingSettings {
  repo: string
  /** How the questions name it. */
  label: string
  /** Its name in the project's .dev-rover/repos/; absent for the project itself. */
  hubName?: string
}

/** A repository whose CI pipelines the project's rule did not find as they are. */
export interface PipelineGap extends MissingSettings {
  resolution: PipelineResolution
}

export interface LaunchAnswers extends LaunchInput {
  answers: Record<string, RepoAnswers>
  pin: Record<string, RepoAnswers>
  /** Files of the project to write once the launch is confirmed. */
  hubWrites: Array<{ file: string; text: string }>
  /** For the launch confirmation. */
  lines: string[]
}

export const NO_CHECKS = "No checks"
export const USE_FOUND = "Use the found ones"
const IN_REPOSITORY = "In the repository"
const IN_PROJECT = "In the project"
const THIS_RUN = "This run only"

/**
 * How long the launch may spend asking the CI which pipelines each repository has. The answer is
 * only needed to ask the human for the ones the rule missed: a CI that does not answer must not hold
 * the launch confirmation, which is where the human is waiting.
 */
const PIPELINE_LOOKUP_BUDGET_MS = 30_000

export function emptyAnswers(): LaunchAnswers {
  return { answers: {}, pin: {}, hubWrites: [], lines: [] }
}

/** The repositories of the run that would run no local check without anyone having said so. */
export function missingChecks(project: Project, repos: string[]): MissingSettings[] {
  if (project.config.run.local_checks === "off") return []
  return described(project, repos.filter((repo) => {
    try {
      return project.repoConfig(repo).checks.length === 0 && (project.repoSources(repo).checks ?? "default") === "default"
    } catch {
      return false // an unknown repository: the run refuses the route with its own reason
    }
  }))
}

/** The repositories of the run whose pipelines were found off the rule, or not at all. */
export async function pipelineGaps(project: Project, repos: string[], options: { signal?: AbortSignal; budgetMs?: number } = {}): Promise<PipelineGap[]> {
  const gaps: PipelineGap[] = []
  const deadline = Date.now() + (options.budgetMs ?? PIPELINE_LOOKUP_BUDGET_MS)
  for (const settings of described(project, repos)) {
    if (options.signal?.aborted) break
    const left = deadline - Date.now()
    if (left <= 0) break
    let resolution: PipelineResolution | undefined
    try {
      const config = project.repoConfig(settings.repo)
      if (config.ci.adapter === "none" || config.run.ci.run_on.length === 0) continue
      resolution = await within(project.resolvePipelines(settings.repo), left)
    } catch {
      continue // the CI of that repository is reported by the run, with its own reason
    }
    if (resolution && (resolution.searched.length > 0 || resolution.missing.length > 0)) gaps.push({ ...settings, resolution })
  }
  return gaps
}

/**
 * The answer of a lookup, or undefined when it takes longer than `ms`: a lookup that is not back in
 * time is left out, and its promise (which keeps running) cannot surface an error afterwards.
 */
async function within<T>(lookup: Promise<T>, ms: number): Promise<T | undefined> {
  lookup.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([lookup, expiry])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function described(project: Project, repos: string[]): MissingSettings[] {
  const result: MissingSettings[] = []
  for (const repo of repos) {
    let dir: string
    try {
      dir = path.resolve(project.repoDir(repo))
    } catch {
      continue
    }
    const hubName = repo === DEFAULT_REPO ? undefined : project.discovered.find((hit) => path.resolve(hit.path) === dir)?.name
    result.push({ repo, label: repo === DEFAULT_REPO ? "the project" : repo, ...(hubName ? { hubName } : {}) })
  }
  return result
}

/**
 * Asks, for each repository that states no checks, which command verifies a change ("No checks"
 * included) and where to keep the answer. Undefined when the human dismisses a question.
 */
export async function askChecks(missing: MissingSettings[], projectDir: string, ask: Ask, into = emptyAnswers()): Promise<LaunchAnswers | undefined> {
  for (const settings of missing) {
    const answers = await ask([
      {
        header: "Local checks",
        question: `No build file of ${settings.label} states the command that verifies a change (package.json scripts, Gradle, Maven, a Makefile test target). Type the command dev-rover runs from the repository root before each push, e.g. npm test. Choose “${NO_CHECKS}” if the repository has none.`,
        options: [{ label: NO_CHECKS, description: "Nothing verifies a change locally; CI, if enabled, still does." }],
      },
      keepQuestion("checks", settings),
    ])
    const command = answers?.[0]?.[0]?.trim()
    if (!command) return undefined
    const checks: NonNullable<RepoAnswers["checks"]> = command === NO_CHECKS ? [] : [{ id: "check", run: command }]
    const kept = keep(into, settings, { checks }, answers?.[1]?.[0], projectDir)
    into.lines.push(`Checks of ${settings.label}: ${checks.length ? checks.map((c) => c.run).join(", ") : "none"} (answered now, ${kept})`)
  }
  return into
}

/**
 * Asks, for each repository whose pipelines the rule did not find as they are, which ones to wait
 * for: the ones a search found, or the ones the human names. Undefined when a question is dismissed.
 */
export async function askPipelines(gaps: PipelineGap[], projectDir: string, ask: Ask, into = emptyAnswers()): Promise<LaunchAnswers | undefined> {
  for (const gap of gaps) {
    const { resolution } = gap
    const found = resolution.pipelines === "triggered" ? [] : resolution.pipelines
    const facts = [
      ...(resolution.missing.length ? [`No CI job matches ${resolution.missing.join(", ")}.`] : []),
      ...(resolution.searched.length ? [`dev-rover found ${resolution.searched.join(", ")} by ${gap.label}'s origin.`] : []),
    ]
    const answers = await ask([
      {
        header: "CI pipelines",
        question: `${facts.join(" ")} Which pipelines must be green for ${gap.label}? Type their full names, comma-separated, without the branch.`,
        options: found.length ? [{ label: USE_FOUND, description: found.join(", ") }] : [],
      },
      keepQuestion("pipelines", gap),
    ])
    const answer = answers?.[0]?.[0]?.trim()
    if (!answer) return undefined
    const pipelines = answer === USE_FOUND ? found : answer.split(",").map((name) => name.trim()).filter(Boolean)
    if (pipelines.length === 0) return undefined
    const kept = keep(into, gap, { pipelines }, answers?.[1]?.[0], projectDir)
    into.lines.push(`CI pipelines of ${gap.label}: ${pipelines.join(", ")} (${answer === USE_FOUND ? "found by origin" : "answered now"}, ${kept})`)
  }
  return into
}

function keepQuestion(what: string, { label, hubName }: MissingSettings): SetupQuestion {
  const options: Array<[string, string]> = [
    [IN_REPOSITORY, `Commit .dev-rover/repo.jsonc on the task branch of ${label}: reviewed and merged with the work, so the next runs know it.`],
    ...(hubName ? [[IN_PROJECT, `Write .dev-rover/repos/${hubName}.jsonc in the project, for a repository your team does not own. dev-rover does not commit it.`] as [string, string]] : []),
    [THIS_RUN, "Ask again at the next run."],
  ]
  return { header: "Keep the answer", question: `Where should dev-rover keep the ${what} of ${label}?`, options: options.map(([l, description]) => ({ label: l, description })) }
}

/** Records an answer for the run and, as chosen, for the next runs. Returns how it was kept. */
function keep(into: LaunchAnswers, { repo, hubName }: MissingSettings, values: RepoAnswers, where: string | undefined, projectDir: string): string {
  into.answers[repo] = { ...into.answers[repo], ...values }
  if (where === IN_REPOSITORY) {
    into.pin[repo] = { ...into.pin[repo], ...values }
    return "committed in its .dev-rover/repo.jsonc on the task branch"
  }
  if (where === IN_PROJECT && hubName) {
    const file = hubRepoFile(projectDir, hubName)
    const pending = into.hubWrites.find((write) => write.file === file)
    const base = pending?.text ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined)
    const text = pinRepoSettings(base, { ...(values.checks ? { checks: values.checks } : {}), ...(values.pipelines ? { "ci.options.pipelines": values.pipelines } : {}) })
    if (pending) pending.text = text
    else into.hubWrites.push({ file, text })
    return `kept in .dev-rover/repos/${hubName}.jsonc`
  }
  return "this run only"
}
