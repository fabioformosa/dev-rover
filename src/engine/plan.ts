import type { DevRoverConfig } from "../config/index.ts"
import { matchRepo, normalize, type MatchRule } from "../repos/index.ts"
import { conform, parseRoute, renderWorkItem, splitSections, templateFor, type DescriptionFormat, type Leg, type SectionContent, type Template, type TemplateSection, type Templates } from "../template/index.ts"
import { runStatus } from "./checkpoint.ts"
import { bindSession, checkSession } from "./sessions.ts"
import { DEFAULT_REPO, type GatePort, type Marker, type PlanEvent, type RepoRef, type StorePort, type Task, type TrackerPort } from "./types.ts"
import type { CheckReadiness } from "./check-readiness.ts"
import { trackerMarkerHeader } from "./presentation.ts"
import { isContainer, lastIndexOf, stateName, stateNames } from "./work-items.ts"

/**
 * The plan phase: one work item, refined until a run can develop it without asking anything.
 * The interview runs in the main session, with the human; the engine opens the plan (checks, echo,
 * context from the parent) and closes it (validation against the template, human approval, write,
 * target state, record). Nothing is written in between.
 */
export interface PlanDeps {
  config: DevRoverConfig
  templates: Templates
  tracker: TrackerPort
  gate: GatePort
  store: StorePort
  /** The OpenCode session the command was given in: it must not have hosted another phase. */
  sessionId: string
  /** The repositories the project found on disk: what a Route and a mention can name. */
  repos?: RepoRef[]
  /** Check readiness of a repository the plan names; a blocking repository stops the plan. */
  readiness?: (repo: string) => CheckReadiness
  observe?: (event: PlanEvent) => void
}

type Summary = Pick<Task, "id" | "title" | "status">

export interface PlanBrief {
  task: Task
  template: Template
  /** What the current description lacks against the template; empty when it conforms. */
  conformance: string[]
  /** The work item that holds this one, with its other work items: decisions and boundaries to respect. */
  parent?: { task: Task; siblings: Summary[] }
  blockedBy: Summary[]
  /** Present when a run already started on the work item: the plan is then an amendment. */
  amendment?: { stopReason?: string }
  /** Tracker state the work item is left in, unless it is already in a state run accepts. */
  targetState: string
  /** Language of the work item content. */
  language: string
  /** Format each section's content is written in: the tracker's, so the plan tool writes it that way. */
  descriptionFormat: DescriptionFormat
  /** Repositories a route can name: the ones found under the discovery roots. Empty in a single-repository project. */
  repos: string[]
}

/** What the planner submits when the human is satisfied with the plan. */
export interface PlanDraft {
  title: string
  /** Section title -> content, written in the tracker's description format. */
  sections: Record<string, string>
  /** Every repository the change modifies, without requiring a Route section. */
  repos: string[]
  /** Required for an amendment: the gap it closes and the decisions taken. */
  amendment?: string
  /** Repository names exactly as the work item writes them: resolved here, never guessed. */
  mentions?: string[]
}

export type PlanOutcome =
  | { status: "rejected"; problems: string[] }
  | { status: "not-approved" }
  | { status: "written"; id: string; url?: string; state: string; amendment: boolean }

export class PlanRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PlanRefusedError"
  }
}

export async function startPlan(deps: PlanDeps, id: string): Promise<PlanBrief> {
  const { config, tracker } = deps
  await checkSession(deps.store, deps.sessionId, "plan")
  const markers = await tracker.markers(id)
  const local = await deps.store.load(id)
  const run = local && local.status !== "done" ? local.status : runStatus(markers)
  if (run === "active") throw new PlanRefusedError(`a run on ${id} is active: stop it with /dev-rover stop ${id} before planning it again`)

  const task = await tracker.fetch(id)
  if (await isContainer(config, tracker, task)) {
    throw new PlanRefusedError(`${id} is a ${task.type}: it holds other work items and is never developed. Use /dev-rover explore ${id} to shape it, then plan its work items one by one`)
  }
  const accepted = stateNames(config, config.plan.entry_states)
  if (!accepted.includes(task.status)) {
    throw new PlanRefusedError(`${id} is in "${task.status}"; a plan starts only from: ${accepted.join(", ")}`)
  }

  const template = templateFor(deps.templates, task.type)
  const format = tracker.descriptionFormat ?? "markdown"
  const { preamble, sections } = splitSections(task.description, format)
  const amending = run === "stopped"
  const brief: PlanBrief = {
    task,
    template,
    conformance: [...(preamble ? ["text before the first section"] : []), ...conform(template, sections, format).problems],
    blockedBy: await Promise.all((task.blockedBy ?? []).map((blocker) => summary(tracker, blocker))),
    targetState: stateName(config, config.plan.target_state),
    language: config.tracker.language,
    descriptionFormat: format,
    repos: (deps.repos ?? []).map((repo) => repo.name),
  }
  if (task.parent) {
    const [parent, children] = await Promise.all([tracker.fetch(task.parent), tracker.children(task.parent)])
    brief.parent = { task: parent, siblings: children.filter((child) => child.id !== id).map(pick) }
  }
  if (amending) {
    const stop = markers[lastIndexOf(markers, "Stopped")]
    brief.amendment = stop ? { stopReason: stop.body } : {}
  }

  const record = await bindSession(deps.store, deps.sessionId, "plan")
  record.activePlan = { id, task, amending }
  await deps.store.saveSession(record)
  return brief
}

export interface PreparedPlan {
  draft: PlanDraft
  template: Template
  description: string
  canonicalRepos: string[]
  renames: Array<[string, string]>
  changed: string[]
  readinessNotes: string[]
}

export type PlanValidation =
  | { ok: true; plan: PreparedPlan }
  | { ok: false; problems: string[] }

/**
 * The draft validation every plan shares: parse the draft, conform it to the template, resolve
 * mentions and route repositories, check readiness and the amendment field. It writes nothing and
 * asks no gate: the same checks guard automatic planning before returning a draft and a submission
 * before its approval gate.
 */
export function validatePlanDraft(deps: PlanDeps, task: Task, amending: boolean, raw: unknown): PlanValidation {
  const parsed = parseDraft(raw)
  if ("problems" in parsed) return { ok: false, problems: parsed.problems }
  const { draft } = parsed
  const template = templateFor(deps.templates, task.type)
  const format = deps.tracker.descriptionFormat ?? "markdown"
  const conformed = conform(template, Object.entries(draft.sections).map(([title, content]): SectionContent => ({ title, content })), format)
  const requestedRepos = draft.repos
  const resolved = applyRenames(conformed.sections, resolveMentions(deps, [...(draft.mentions ?? []), ...requestedRepos]))
  const problems = [...conformed.problems, ...resolved.problems]
  const canonical = canonicalRepos(requestedRepos, resolved.renames)
  const route = resolved.sections.find(({ section }) => section.route)
  const parsedRoute = route ? parseRoute(route.content) : undefined
  const routeRepos = parsedRoute ? parsedRoute.legs.flatMap((leg) => leg.repos) : []
  if (parsedRoute) problems.push(...repoProblems(parsedRoute.legs, deps.repos ?? []))
  const readiness = readinessChecks(deps, [...canonical, ...routeRepos])
  problems.push(...readiness.problems)
  if (amending && !draft.amendment) {
    problems.push(`a run already started on ${task.id}: "amendment" must say which gap the plan closes and the decisions taken`)
  }
  if (problems.length > 0) return { ok: false, problems }
  const description = renderWorkItem(resolved.sections, format)
  return {
    ok: true,
    plan: {
      draft,
      template,
      description,
      canonicalRepos: canonical,
      renames: resolved.renames,
      changed: changedSections(task.description, description, format),
      readinessNotes: readiness.notes,
    },
  }
}

export async function submitPlan(deps: PlanDeps, raw: unknown): Promise<PlanOutcome> {
  const { config, tracker } = deps
  const record = await checkSession(deps.store, deps.sessionId, "plan")
  const plan = record?.activePlan
  if (!record || !plan) throw new PlanRefusedError("no plan in progress in this session: start one with /dev-rover plan <ID>")
  const { task, amending } = plan

  const validated = validatePlanDraft(deps, task, amending, raw)
  if (!validated.ok) return { status: "rejected", problems: validated.problems }
  const { draft, template, description, canonicalRepos, renames, changed, readinessNotes } = validated.plan
  const mapping = renames.map(([from, to]) => `${from} → ${to}`)
  const reposNote = `\n\nRepositories to modify: ${canonicalRepos.join(", ")}.`
  const summary = planSummary({
    heading: planHeading(amending, task.id, changed),
    title: draft.title,
    repos: canonicalRepos,
    renames: mapping,
    description,
    notes: readinessNotes,
  })
  const approved = await deps.gate.approve({ action: "plan", taskId: task.id, summary })
  deps.observe?.({ type: "gate", action: "plan", approved })
  if (!approved) return { status: "not-approved" }

  await tracker.update(task.id, { title: draft.title, description })
  let state = task.status
  const repositories = renames.length > 0 ? { repositories: Object.fromEntries(renames) } : {}
  if (amending) {
    // The run keeps its state: resume picks the amendment up as a rework turn.
    const sections = changed.join(", ") || "none"
    await comment(deps, task.id, "Plan amendment", `${draft.amendment}\n\nSections changed: ${sections}.${repositoryNote(mapping)}${reposNote}`, { sections: changed, repos: canonicalRepos, ...repositories })
  } else {
    const target = config.plan.target_state
    if (!stateNames(config, config.tracker.entry_states).includes(state)) {
      state = stateName(config, target)
      await tracker.transition(task.id, state)
      deps.observe?.({ type: "transition", id: task.id, to: target, state })
    }
    const planned = `Planned with the template ${template.name}. Next: \`/dev-rover run ${task.id}\` in a new session.${repositoryNote(mapping)}${reposNote}`
    await comment(deps, task.id, "Planned", planned, { repos: canonicalRepos, ...repositories })
  }

  delete record.activePlan
  await deps.store.saveSession(record)
  deps.observe?.({ type: "planned", id: task.id, amendment: amending })
  return { status: "written", id: task.id, state, amendment: amending, ...(task.url ? { url: task.url } : {}) }
}

/** The repositories the plan names, as canonical names: the project itself, a corrected mention, or as written. */
function canonicalRepos(requested: string[], renames: Array<[string, string]>): string[] {
  const canonical = requested.map((repo) => {
    if (isProjectName(repo)) return DEFAULT_REPO
    return renames.find(([from]) => normalize(from) === normalize(repo))?.[1] ?? repo
  })
  return [...new Set(canonical)]
}

/**
 * The repositories the plan will modify, with or without a Route section, must be able to enter a
 * run. A blocking readiness is a problem, fixed in the repository's main checkout; a custom or
 * disabled check setup is only worth a note.
 */
function readinessChecks(deps: PlanDeps, repos: string[]): { problems: string[]; notes: string[] } {
  const problems: string[] = []
  const notes: string[] = []
  for (const repo of new Set(repos)) {
    // An unknown name is already a problem: the readiness of a repository discovery did not find is undefined.
    if (!knowsRepo(repo, deps.repos ?? [])) continue
    const readiness = deps.readiness?.(repo)
    if (readiness?.blocking) problems.push(readiness.message)
    else if (readiness && (readiness.status === "custom" || readiness.status === "disabled")) notes.push(readiness.message)
  }
  return { problems, notes }
}

/** What the human approves: the plan, the repositories it touches, and how the checks look. */
function planHeading(amending: boolean, taskId: string, changed: string[]): string {
  if (!amending) return `Update ${taskId}`
  return `Amend the plan of ${taskId} (changed: ${changed.join(", ") || "nothing"})`
}

function planSummary(input: { heading: string; title: string; repos: string[]; renames: string[]; description: string; notes: string[] }): string {
  const repositories = `Repositories to modify: ${input.repos.join(", ")}\n\n`
  const renamed = input.renames.length > 0 ? `Repositories renamed: ${input.renames.join(", ")}\n\n` : ""
  const checks = input.notes.length > 0 ? `\n\nChecks:\n\n${input.notes.join("\n\n")}` : ""
  return `${input.heading}: ${input.title}\n\n${repositories}${renamed}${input.description}${checks}`
}

/** Plan records are written even with tracker.comments "none": run and resume depend on them. */
async function comment(deps: PlanDeps, id: string, marker: Marker, body: string, data?: Record<string, unknown>) {
  const header = trackerMarkerHeader(deps.config.tracker["dev-rover-signature"], marker)
  const { url } = await deps.tracker.comment(id, marker, `${header}\n\n${body}`, data)
  deps.observe?.({ type: "comment", id, marker, ...(url ? { url } : {}) })
}

/** Section titles whose content differs, including sections added or removed. */
export function changedSections(before: string, after: string, format: DescriptionFormat = "markdown"): string[] {
  const map = (text: string) => new Map(splitSections(text, format).sections.map((s) => [s.title.trim().toLowerCase(), s] as const))
  const old = map(before)
  const now = map(after)
  const titles = new Map<string, string>()
  for (const [key, section] of [...now, ...old]) if (!titles.has(key)) titles.set(key, section.title)
  return [...titles].filter(([key]) => old.get(key)?.content !== now.get(key)?.content).map(([, title]) => title)
}

/** A route names repositories found under the discovery roots, so that a run can find them. */
function repoProblems(legs: Leg[], repos: RepoRef[]): string[] {
  const problem = unknownReposProblem(legs.flatMap((leg) => leg.repos), repos, "the route", "fix the route")
  return problem ? [problem] : []
}

/** The repositories a plan names must be ones discovery found: a name the run cannot resolve is a question for the human. */
function unknownReposProblem(named: string[], repos: RepoRef[], subject: string, fix: string): string | undefined {
  const unknown = named.filter((repo) => !knowsRepo(repo, repos))
  if (unknown.length === 0) return undefined
  const found = repos.map((repo) => repo.name)
  return `${subject} names repositories that were not found under repos.discovery.roots: ${unknown.join(", ")}; `
    + (found.length > 0 ? `found: ${found.join(", ")}` : "the project found none")
    + `. Clone them, add their root to repos.discovery.roots, or ${fix}`
}

/** The project itself: `"."`, or the words the work item uses for it. */
function isProjectName(repo: string): boolean {
  return repo === DEFAULT_REPO || /^the project$/i.test(repo.trim())
}

/** Whether discovery found this repository: the project itself, a canonical name, or a name it answers to. */
function knowsRepo(repo: string, repos: RepoRef[]): boolean {
  if (isProjectName(repo)) return true
  const name = repo.toLowerCase()
  return repos.some((candidate) => [candidate.name, ...(candidate.names ?? [])].some((known) => known.toLowerCase() === name))
}

/**
 * The repository names the work item writes, resolved against what discovery found. An exact name,
 * an organizational prefix or a configured alias is corrected in the text; a typo, an ambiguity or
 * a name that matches nothing is a question for the human, never an implicit edit.
 */
function resolveMentions(deps: PlanDeps, mentions: string[]): ResolvedMentions {
  const repos = deps.repos ?? []
  const aliases = deps.config.repos?.discovery?.aliases
  const renames: Array<[string, string]> = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const raw of mentions) {
    const mention = raw.trim()
    if (!mention || seen.has(mention.toLowerCase())) continue
    seen.add(mention.toLowerCase())
    // The project itself, in a single-repository setup: a known target, never a typo.
    if (mention === DEFAULT_REPO || /^the project$/i.test(mention)) continue
    const result = matchRepo(mention, repos, aliases ? { aliases } : {})
    if (result.status === "matched") {
      recordMatch(mention, result.hit.rule, result.hit.target.name, renames, problems)
    } else if (result.status === "ambiguous") {
      problems.push(`"${mention}" matches more than one repository: ${result.candidates.map((hit) => hit.target.name).join(", ")}. Ask the human which one, then write its exact name`)
    } else {
      problems.push(noMatchProblem(mention, result.nearest.map(({ target }) => target.name), repos))
    }
  }
  return { renames, problems }
}

/** An exact or corrected name is rewritten; a typo is a question for the human, never an implicit edit. */
function recordMatch(mention: string, rule: MatchRule, name: string, renames: Array<[string, string]>, problems: string[]): void {
  if (rule === "typo") {
    problems.push(`"${mention}" is not the name of a repository under repos.discovery.roots: did you mean "${name}"? Write that name in the work item and submit again`)
  } else if (normalize(mention) !== normalize(name)) {
    renames.push([mention, name])
  }
}

/** Why a mention matched nothing: discovery found no repository at all, or none close to it. */
function noMatchProblem(mention: string, nearest: string[], repos: RepoRef[]): string {
  if (repos.length === 0) return `"${mention}" names a repository, but none was found under repos.discovery.roots: clone it or add its root`
  const closest = nearest.length > 0 ? `; closest: ${nearest.join(", ")}` : ""
  return `"${mention}" matches no repository under repos.discovery.roots${closest}`
}

interface ResolvedMentions {
  renames: Array<[string, string]>
  problems: string[]
}

/** Rewrites the resolved mentions in the sections, on word boundaries, so a canonical name is never rewritten again. */
function applyRenames(sections: Array<{ section: TemplateSection; content: string }>, resolved: ResolvedMentions): { sections: Array<{ section: TemplateSection; content: string }>; renames: Array<[string, string]>; problems: string[] } {
  if (resolved.renames.length === 0) return { sections, renames: [], problems: resolved.problems }
  const next = sections.map(({ section, content }) => ({
    section,
    content: resolved.renames.reduce((text, [from, to]) => text.replace(mentionPattern(from), (match) => sameCase(match, to)), content),
  }))
  return { sections: next, renames: resolved.renames, problems: resolved.problems }
}

function mentionPattern(mention: string): RegExp {
  const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
  return new RegExp(String.raw`(?<![\w-])${escaped}(?![\w-])`, "gi")
}

/** Keeps the capital of the first letter, so a name at the start of a sentence stays a sentence. */
function sameCase(match: string, name: string): string {
  const first = match.charAt(0)
  return first === first.toUpperCase() && first !== first.toLowerCase()
    ? name.charAt(0).toUpperCase() + name.slice(1)
    : name
}

function repositoryNote(mapping: string[]): string {
  return mapping.length > 0 ? `\n\nRepositories renamed in the work item: ${mapping.join(", ")}.` : ""
}

async function summary(tracker: TrackerPort, id: string): Promise<Summary> {
  return pick(await tracker.fetch(id))
}

function pick(task: Task): Summary {
  return { id: task.id, title: task.title, status: task.status }
}

function parseDraft(raw: unknown): { draft: PlanDraft } | { problems: string[] } {
  const value = parseJson(raw)
  if (typeof value === "string") return { problems: [value] }
  const { type, title, sections, repos, amendment, mentions } = value
  const problems: string[] = []
  if (type !== undefined) problems.push("the plan does not change the type of a work item: leave \"type\" out")
  if (typeof title !== "string" || title.trim() === "") problems.push("title must be a non-empty string")
  problems.push(...sectionProblems(sections))
  if (!Array.isArray(repos) || repos.length === 0 || !repos.every((repo) => typeof repo === "string" && repo.trim() !== "")) {
    problems.push("repos must be a non-empty array of repository names: every repository the change modifies, even without a Route section (use \".\" for the project itself)")
  }
  if (amendment !== undefined && (typeof amendment !== "string" || amendment.trim() === "")) problems.push("amendment must be a non-empty string")
  if (mentions !== undefined && (!Array.isArray(mentions) || !mentions.every((mention) => typeof mention === "string"))) {
    problems.push("mentions must be an array of repository names, exactly as the work item writes them")
  }
  if (problems.length > 0) return { problems }
  return {
    draft: {
      title: (title as string).trim(),
      sections: sections as Record<string, string>,
      repos: (repos as string[]).map((repo) => repo.trim()).filter(Boolean),
      ...(typeof amendment === "string" ? { amendment: amendment.trim() } : {}),
      ...(Array.isArray(mentions) ? { mentions: (mentions as string[]).map((mention) => mention.trim()).filter(Boolean) } : {}),
    },
  }
}

function sectionValueType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "an array"
  if (typeof value === "object") return "an object"
  if (typeof value === "number") return "a number"
  if (typeof value === "boolean") return "a boolean"
  return typeof value
}

/** Each section must be an object mapping each title to a string content; every wrong value is named with its type. */
export function sectionProblems(sections: unknown): string[] {
  if (typeof sections !== "object" || sections === null || Array.isArray(sections)) {
    return ["sections must be an object: section title -> content written in the tracker's description format"]
  }
  return Object.entries(sections as Record<string, unknown>)
    .filter(([, content]) => typeof content !== "string")
    .map(([title, content]) => `section ${JSON.stringify(title)} must be a string, not ${sectionValueType(content)}`)
}

/** The parsed object, or the problem as a string. */
// eslint-disable-next-line sonarjs/function-return-type -- Callers distinguish a parsed object from an explanatory validation error.
export function parseJson(raw: unknown): Record<string, unknown> | string {
  let value = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      return "the submission is not JSON"
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "the submission must be a JSON object"
  return value as Record<string, unknown>
}

export function isSections(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && sectionProblems(value).length === 0
}
