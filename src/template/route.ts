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

const ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/
const TAG = /\[([^\]]*)\]/g
const AFTER = /\(\s*after\s+([^)]*)\)/i
const REPO = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const TAGS = new Set(["release"])

export function parseRoute(content: string): { legs: Leg[]; problems: string[] } {
  const legs: Leg[] = []
  const problems: string[] = []
  const owner = new Map<string, number>()
  const items = content.replace(/\r\n?/g, "\n").split("\n").flatMap((line) => {
    const match = ITEM.exec(line)
    return match ? [match[1]!] : []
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
    const afterMatch = AFTER.exec(fullHead)
    let after: number[] | undefined
    if (afterMatch) {
      const words = afterMatch[1]!.split(",").map((word) => word.trim()).filter(Boolean)
      after = words.map(Number)
      if (words.length === 0 || after.some((m) => !Number.isInteger(m))) problems.push(`leg ${n}: "(after …)" lists the numbers of earlier legs, e.g. (after 1, 2)`)
      else if (after.some((m) => m < 1 || m >= n)) problems.push(`leg ${n}: it can only come after earlier legs (1 to ${n - 1})`)
    }
    const head = fullHead.replace(AFTER, "")
    const tags = [...head.matchAll(TAG)].map((match) => match[1]!.trim().toLowerCase())
    const unknown = tags.filter((tag) => !TAGS.has(tag))
    if (unknown.length > 0) problems.push(`leg ${n}: unknown tag ${unknown.map((t) => `[${t}]`).join(", ")}; known: [release]`)
    const repos = head.replace(TAG, "").split(",").map((repo) => repo.replace(/[`*]/g, "").trim()).filter(Boolean)
    if (repos.length === 0) problems.push(`leg ${n}: names no repository`)
    for (const repo of repos) {
      if (!REPO.test(repo)) problems.push(`leg ${n}: "${repo}" is not a repository name`)
      const first = owner.get(repo)
      if (first !== undefined) problems.push(`leg ${n}: ${repo} is already in leg ${first}; a repository is merged in one leg only`)
      else owner.set(repo, n)
    }
    if (!summary) problems.push(`leg ${n}: say what the leg delivers after the colon`)
    legs.push({ repos, release: tags.includes("release"), summary, ...(after && after.every((m) => Number.isInteger(m)) ? { after } : {}) })
  })
  return { legs, problems }
}
