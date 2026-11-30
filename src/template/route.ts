/**
 * The route of a work item: the legs it is developed in, in order. A leg is a set of repositories
 * merged together; the next leg starts once it is merged, green on main and, when it is marked
 * `[release]`, published. One list item per leg, in the section marked `<!-- dev-rover: route -->`:
 *
 *   1. billing-model [release]: adds the currency to the shared invoice model
 *   2. billing-service, web-portal: show and export the currency
 */
export interface Leg {
  /** Catalog keys of the repositories merged together in this leg. */
  repos: string[]
  /** Its repositories are published through the release port for the legs after it. */
  release: boolean
  /** What this leg delivers, for the worker and the status board. */
  summary: string
  /**
   * The legs (1-based) that must be done before this one starts: `(after 1, 2)`. Without it a leg
   * waits for the one before it, so a route reads as a chain unless it says otherwise.
   */
  after?: number[]
}

export const ROUTE_FORMAT = "<repo>[, <repo>…] [release] [(after <n>[, <n>…])]: <what the leg delivers>"

/** The legs (0-based) a leg waits for. */
export function dependsOn(legs: Leg[], index: number): number[] {
  const leg = legs[index]!
  if (leg.after) return leg.after.map((n) => n - 1)
  return index > 0 ? [index - 1] : []
}

const ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(\S.*)$/
const AFTER = /\(\s*after(?=\s)([^)]*)\)/i
const REPO = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const TAGS = new Set(["release"])

/** The `[...]` tags of a head, without their brackets: a tag may hold any character but `]`. */
function tagsOf(text: string): string[] {
  const found: string[] = []
  let at = text.indexOf("[")
  while (at !== -1) {
    const close = text.indexOf("]", at + 1)
    if (close === -1) break
    found.push(text.slice(at + 1, close))
    at = text.indexOf("[", close + 1)
  }
  return found
}

/** A head without its `[...]` tags. */
function withoutTags(text: string): string {
  let out = ""
  let at = 0
  for (;;) {
    const open = text.indexOf("[", at)
    if (open === -1) return out + text.slice(at)
    const close = text.indexOf("]", open + 1)
    if (close === -1) return out + text.slice(at)
    out += text.slice(at, open)
    at = close + 1
  }
}

/** The `(after …)` of a leg, with its numbers; a malformed one is still a problem. */
function parseAfter(fullHead: string, n: number, problems: string[]): number[] | undefined {
  const match = AFTER.exec(fullHead)
  if (!match) return undefined
  const words = match[1]!.split(",").map((word) => word.trim()).filter(Boolean)
  const after = words.map(Number)
  if (words.length === 0 || after.some((m) => !Number.isInteger(m))) {
    problems.push(`leg ${n}: "(after …)" lists the numbers of earlier legs, e.g. (after 1, 2)`)
  } else if (after.some((m) => m < 1 || m >= n)) {
    problems.push(`leg ${n}: it can only come after earlier legs (1 to ${n - 1})`)
  }
  return after
}

/** The repositories and tags of a leg's head, checking both. */
function parseHead(fullHead: string, n: number, owner: Map<string, number>, problems: string[]): { repos: string[]; tags: string[] } {
  const head = fullHead.replace(AFTER, "")
  const tags = tagsOf(head).map((tag) => tag.trim().toLowerCase())
  const unknown = tags.filter((tag) => !TAGS.has(tag))
  if (unknown.length > 0) {
    const labels = unknown.map((tag) => `[${tag}]`).join(", ")
    problems.push(`leg ${n}: unknown tag ${labels}; known: [release]`)
  }
  const repos = withoutTags(head).split(",").map((repo) => repo.replace(/[`*]/g, "").trim()).filter(Boolean)
  if (repos.length === 0) problems.push(`leg ${n}: names no repository`)
  for (const repo of repos) claimRepo(repo, n, owner, problems)
  return { repos, tags }
}

function claimRepo(repo: string, n: number, owner: Map<string, number>, problems: string[]): void {
  if (!REPO.test(repo)) problems.push(`leg ${n}: "${repo}" is not a repository name`)
  const first = owner.get(repo)
  if (first !== undefined) problems.push(`leg ${n}: ${repo} is already in leg ${first}; a repository is merged in one leg only`)
  else owner.set(repo, n)
}

export function parseRoute(content: string): { legs: Leg[]; problems: string[] } {
  const legs: Leg[] = []
  const problems: string[] = []
  const owner = new Map<string, number>()
  const items = content.replace(/\r\n?/g, "\n").split("\n").flatMap((line) => {
    const match = ITEM.exec(line)
    return match ? [match[1]!.trimEnd()] : []
  })
  if (items.length === 0) problems.push(`must list the legs in order, one per item: "${ROUTE_FORMAT}"`)

  items.forEach((raw, index) => {
    const n = index + 1
    // Trackers that round-trip markdown often escape the brackets.
    const text = raw.replace(/\\([[\]()])/g, "$1")
    const colon = text.indexOf(":")
    if (colon === -1) {
      problems.push(`leg ${n}: expected "${ROUTE_FORMAT}"`)
      return
    }
    const fullHead = text.slice(0, colon)
    const summary = text.slice(colon + 1).trim()
    const after = parseAfter(fullHead, n, problems)
    const { repos, tags } = parseHead(fullHead, n, owner, problems)
    if (!summary) problems.push(`leg ${n}: say what the leg delivers after the colon`)
    legs.push({ repos, release: tags.includes("release"), summary, ...(after && after.every((m) => Number.isInteger(m)) ? { after } : {}) })
  })
  return { legs, problems }
}
