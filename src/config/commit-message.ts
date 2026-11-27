/** The placeholders `vcs.commit_message` accepts; any other one is a configuration error. */
export const COMMIT_MESSAGE_PLACEHOLDERS = ["id", "type", "summary"] as const

type Placeholder = (typeof COMMIT_MESSAGE_PLACEHOLDERS)[number]

/** What renders a commit message: the work item as the run froze it, not the tracker's current state. */
export interface CommitMessageTask {
  id: string
  title: string
  /** The tracker's type; an absent or blank one renders as "task". */
  type?: string
}

const PLACEHOLDER = /\{([^{}]*)\}/g
const ALLOWED = new Set<string>(COMMIT_MESSAGE_PLACEHOLDERS)

function isPlaceholder(name: string): name is Placeholder {
  return ALLOWED.has(name)
}

/** Why a template cannot be rendered, naming the placeholders it may use; undefined when it can. */
export function commitMessageProblem(template: string): string | undefined {
  const unknown = [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]!).filter((name) => !isPlaceholder(name)))]
  if (unknown.length === 0) return undefined
  const names = unknown.map((name) => `{${name}}`).join(", ")
  return `${names} ${unknown.length === 1 ? "is not a placeholder" : "are not placeholders"} of vcs.commit_message: use only {id}, {type} and {summary}`
}

/** The subject of every commit of the branch, rendered from the run's work item snapshot. */
export function renderCommitMessage(template: string, task: CommitMessageTask): string {
  const problem = commitMessageProblem(template)
  if (problem) throw new Error(problem)
  const values: Record<Placeholder, string> = {
    id: task.id,
    type: task.type?.trim() || "task",
    summary: task.title,
  }
  return template.replace(PLACEHOLDER, (_whole, name: Placeholder) => values[name])
}
