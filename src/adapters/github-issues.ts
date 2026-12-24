import type { CreateInput, CreatedItem, Marker, Task, TrackerPort } from "../engine/types.ts"
import { acceptanceCriteria, templateFor } from "../template/index.ts"
import type { ScriptContext } from "./registry.ts"
import { parseMarker, withData } from "./tracker-ops.ts"

type Issue = {
  number: number
  title?: string
  body?: string | null
  state?: string
  html_url?: string
  /** The type as the MCP sends it today; `type` is the older shape, kept as a fallback. */
  issue_type?: string | { name?: string } | null
  type?: string | { name?: string } | null
  labels?: Array<string | { name?: string }>
  parent?: { number?: number; repository?: string }
  repository?: string
  url?: string
}

/** The issue type: `issue_type` first, then the older `type`, as a plain string or `{ name }`. */
function issueType(issue: Issue): string | undefined {
  return typeName(issue.issue_type) ?? typeName(issue.type)
}

function typeName(value: string | { name?: string } | null | undefined): string | undefined {
  const name = typeof value === "string" ? value : value?.name
  return name || undefined
}

function labelNames(issue: Issue): string[] {
  return (issue.labels ?? []).map((label) => typeof label === "string" ? label : label.name ?? "").filter(Boolean)
}

/** `options.milestones`: the milestone titles a capture names, each with the number `issue_write` wants. */
function milestoneNumbers(value: unknown): Record<string, number> {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("github-issues: options.milestones must be an object of milestone title to number")
  }
  const milestones: Record<string, number> = {}
  for (const [title, number] of Object.entries(value)) {
    if (!title.trim()) throw new Error("github-issues: options.milestones has an empty title")
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
      throw new Error(`github-issues: options.milestones["${title}"] must be a positive milestone number`)
    }
    milestones[title] = number
  }
  return milestones
}

/** Required MCP tools, checked by doctor without calling GitHub. */
export const GITHUB_ISSUES_TOOLS = ["issue_read", "issue_write", "add_issue_comment", "issue_dependency_read", "issue_dependency_write"] as const

/** How to enable the issue-dependency tools the official GitHub MCP server hides by default. */
export const GITHUB_ISSUES_MCP_SETUP = 'Enable the `issues` toolset and the `issue_dependencies` feature. For a remote GitHub MCP server, add `"X-MCP-Features": "issue_dependencies"` to its `headers` in `opencode.json(c)`; if that header already exists, append `issue_dependencies` to its comma-separated list. For a local server, set `GITHUB_FEATURES=issue_dependencies` (or add the feature to the existing list).'

/** The capture fields this adapter consumes: any other key would be asked and then dropped. */
export const GITHUB_ISSUES_CAPTURE_FIELDS = ["assignee", "milestone"] as const

/** A script preset because paginated dependencies must also be read for every child. */
export default function githubIssues(options: Record<string, unknown>, context: ScriptContext): TrackerPort {
  const { owner, repo, server = "github", state_labels: configured, milestones: declared } = options
  if (typeof owner !== "string" || !owner || typeof repo !== "string" || !repo || typeof server !== "string" || !server) {
    throw new Error("github-issues requires options.owner, options.repo and options.server")
  }
  const milestones = milestoneNumbers(declared)
  if (!configured || typeof configured !== "object" || Array.isArray(configured)) throw new Error("github-issues requires options.state_labels")
  const labels = configured as Record<string, string>
  if (Object.entries(labels).some(([key, value]) => !key || key === "done" || typeof value !== "string" || !value)
    || new Set(Object.values(labels)).size !== Object.values(labels).length) {
    throw new Error("github-issues: state_labels must contain distinct nonempty labels, excluding done")
  }
  if (!context.callTool) throw new Error("github-issues requires the GitHub MCP server")
  const callTool = context.callTool
  const coordinate = { owner, repo }
  const number = (id: string) => {
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error(`github-issues: invalid issue number "${id}"`)
    return Number(id)
  }
  /** The number `issue_write` wants: the answer itself when numeric, otherwise the declared title. */
  const milestone = (title: string) => {
    if (/^[1-9]\d*$/.test(title) && Number.isSafeInteger(Number(title))) return Number(title)
    const found = milestones[title]
    if (found === undefined) {
      const known = Object.keys(milestones)
      const named = known.length > 0 ? ` (known: ${known.join(", ")})` : ""
      throw new Error(`github-issues: unknown milestone "${title}": declare it in options.milestones${named}`)
    }
    return found
  }
  async function call(tool: string, args: Record<string, unknown>): Promise<any> {
    const value = await callTool(server as string, tool, { ...coordinate, ...args })
    if (typeof value !== "string") return value
    try { return JSON.parse(value) } catch { throw new Error(`github-issues: ${tool} did not return JSON: ${value}`) }
  }
  const PER_PAGE = 100
  /**
   * issue_read and issue_dependency_read may wrap their payload in an object alongside the method
   * name (`{ parent }`), or send the bare payload; get_parent still wraps, while get_comments and
   * get_sub_issues may send a bare array.
   */
  function payload(method: string, result: any): any {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(`github-issues: issue_read#${method} returned an unexpected payload`)
    }
    return result
  }
  /** A list call answers either a bare array or the named field of an envelope. */
  function listFrom(result: any, field?: string): unknown {
    if (Array.isArray(result)) return result
    return field ? result?.[field] : result
  }
  async function pages(tool: string, args: Record<string, unknown>, field?: string): Promise<any[]> {
    const all: any[] = []
    for (let page = 1; ; page++) {
      const result = await call(tool, { ...args, page, perPage: PER_PAGE })
      const items = listFrom(result, field)
      if (!Array.isArray(items)) {
        const method = typeof args.method === "string" ? `#${args.method}` : ""
        const location = field ? ` in "${field}"` : ""
        throw new Error(`github-issues: ${tool}${method} did not return a list${location}`)
      }
      all.push(...items)
      if (lastPage(result, items.length, all.length)) return all
    }
  }
  function lastPage(result: any, pageLength: number, total: number): boolean {
    return pageLength < PER_PAGE
      || (typeof result.totalCount === "number" && total >= result.totalCount)
      || Boolean(result.pageInfo && !result.pageInfo.hasNextPage)
  }
  async function read(id: string): Promise<Issue> {
    const result = payload("get", await call("issue_read", { method: "get", issue_number: number(id) }))
    const issue = (result.issue ?? result) as Issue | undefined
    if (!issue || typeof issue !== "object" || typeof issue.number !== "number") {
      throw new Error(`github-issues: could not read issue #${id}`)
    }
    const parent = payload("get_parent", await call("issue_read", { method: "get_parent", issue_number: number(id) }))
    return { ...issue, parent: parent.parent ?? undefined }
  }
  function status(issue: Issue): string {
    if (issue.state?.toLowerCase() === "closed") return "done"
    const matched = Object.entries(labels).filter(([, label]) => labelNames(issue).includes(label))
    if (matched.length > 1) throw new Error(`github-issues: issue #${issue.number} has multiple state labels`)
    return matched[0]?.[0] ?? "draft"
  }
  async function task(issue: Issue): Promise<Task> {
    const blockers = await pages("issue_dependency_read", { method: "get_blocked_by", issue_number: issue.number }, "issues") as Issue[]
    for (const blocker of blockers) {
      if (blocker.repository && blocker.repository.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
        throw new Error(`github-issues: cross-repository dependency ${blocker.repository}#${blocker.number} is not supported`)
      }
    }
    if (issue.parent?.repository && issue.parent.repository.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
      throw new Error(`github-issues: cross-repository parent ${issue.parent.repository} is not supported`)
    }
    const type = issueType(issue)
    const description = issue.body ?? ""
    return {
      id: String(issue.number), title: issue.title ?? "", status: status(issue), description,
      acceptanceCriteria: acceptanceCriteria(templateFor(context.templates, type), description),
      ...(issue.html_url ? { url: issue.html_url } : {}),
      ...(type ? { type } : {}),
      ...(issue.parent?.number ? { parent: String(issue.parent.number) } : {}),
      ...(blockers.length ? { blockedBy: blockers.map((item) => String(item.number)) } : {}),
    }
  }
  return {
    async fetch(id) { return task(await read(id)) },
    async children(id) {
      const children = await pages("issue_read", { method: "get_sub_issues", issue_number: number(id) }, "sub_issues") as Issue[]
      for (const child of children) {
        if (child.html_url) {
          const parts = new URL(child.html_url).pathname.split("/").filter(Boolean)
          if (`${parts[0]}/${parts[1]}`.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
            throw new Error(`github-issues: cross-repository sub-issue ${child.html_url} is not supported`)
          }
        }
      }
      return Promise.all(children.map(async (child) => task(await read(String(child.number)))))
    },
    async create(input: CreateInput): Promise<CreatedItem> {
      const result = await call("issue_write", {
        method: "create", title: input.title, body: input.description,
        ...(input.type ? { type: input.type } : {}),
        ...(input.parent ? { parent_issue_number: number(input.parent) } : {}),
        ...(input.assignee ? { assignees: [input.assignee] } : {}),
        ...(input.milestone ? { milestone: milestone(input.milestone) } : {}),
      })
      // issue_write returns a global database ID, not the repository-local issue number.
      const created = (result?.issue ?? result) as Issue
      const url = created?.url ?? created?.html_url
      const match = typeof url === "string" ? /\/issues\/([1-9]\d*)\/?$/.exec(new URL(url).pathname) : null
      const id = created?.number ? String(created.number) : match?.[1]
      if (!id) throw new Error(`github-issues: created issue number missing from response; issue may have been created at ${url ?? "an unknown URL"}`)
      return { id, status: "draft", ...(url ? { url } : {}) }
    },
    async update(id, input) {
      if (input.parent && String((await read(id)).parent?.number ?? "") !== input.parent) {
        throw new Error("github-issues: changing a parent through update is not supported")
      }
      await call("issue_write", { method: "update", issue_number: number(id), title: input.title, body: input.description })
    },
    async link(from, to) {
      await call("issue_dependency_write", { method: "add", type: "blocking", issue_number: number(from), related_issue_number: number(to) })
    },
    async transition(id, state) {
      const issue = await read(id)
      if (state !== "done" && !labels[state]) throw new Error(`github-issues: no label configured for state "${state}"`)
      const kept = labelNames(issue).filter((label) => !Object.values(labels).includes(label))
      await call("issue_write", {
        method: "update", issue_number: number(id), labels: state === "done" ? kept : [...kept, labels[state]],
        state: state === "done" ? "closed" : "open", ...(state === "done" ? { state_reason: "completed" } : {}),
      })
    },
    async comment(id, marker: Marker, body, data) {
      const result = await call("add_issue_comment", { issue_number: number(id), body: withData(body, data, marker) })
      const url = result?.html_url ?? result?.comment?.html_url
      return typeof url === "string" ? { url } : {}
    },
    async markers(id) {
      const comments = await pages("issue_read", { method: "get_comments", issue_number: number(id) }, "comments")
      return comments.flatMap((comment) => {
        const marker = parseMarker(typeof comment.body === "string" ? comment.body : "")
        return marker ? [marker] : []
      })
    },
  }
}
