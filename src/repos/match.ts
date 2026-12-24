/**
 * Matching the repository names written in a work item against the repositories found on disk.
 * Deterministic and explainable: exact, then the candidate name ending with the mentioned tokens
 * (so any organization prefix is accepted without configuration), then typos. Never a substring,
 * which is how `onboarding-service` would otherwise become `onboarding-ui`.
 */

export interface MatchTarget {
  /** Canonical name used in routes and work items. */
  name: string
  /** Other names this target answers to: folder name, aliases. */
  names?: string[]
}

export type MatchRule = "alias" | "exact" | "suffix" | "typo"

export interface MatchHit<T extends MatchTarget> {
  target: T
  score: number
  rule: MatchRule
  /** The name of the target that matched. */
  name: string
}

export type MatchResult<T extends MatchTarget> =
  | { status: "matched"; hit: MatchHit<T> }
  | { status: "ambiguous"; candidates: MatchHit<T>[] }
  | { status: "missing"; nearest: Array<{ target: T; distance: number }> }

export interface MatchOptions {
  /** Mention -> canonical name, configured explicitly: wins over every rule. */
  aliases?: Record<string, string>
  /** Typos allowed per mention. Beyond one edit a different repository is more likely than a typo. */
  maxEdits?: number
}

/** Lowercase, separators unified: `s_Foo.Bar/` and `s-foo-bar` are the same name. */
export function normalize(value: string): string {
  return value
    .trim()
    .replace(/\.git$/i, "")
    .toLowerCase()
    .replace(/[\s_./\\]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

export function tokens(value: string): string[] {
  return normalize(value).split("-").filter(Boolean)
}

/** Resolves one mention against the discovered repositories. */
export function matchRepo<T extends MatchTarget>(mention: string, targets: readonly T[], options: MatchOptions = {}): MatchResult<T> {
  const wanted = normalize(mention)
  if (!wanted) return { status: "missing", nearest: [] }
  const maxEdits = options.maxEdits ?? 1

  const alias = aliasHit(mention, wanted, targets, options.aliases)
  if (alias) return { status: "matched", hit: alias }

  const hits = targets.flatMap((target) => bestHit(wanted, target, maxEdits))
  for (const rule of ["exact", "suffix", "typo"] as const) {
    const result = decide(hits.filter((hit) => hit.rule === rule))
    if (result) return result
  }

  return { status: "missing", nearest: nearest(wanted, targets) }
}

/** Reads configured aliases by own property only, so Object.prototype keys like `constructor` are never aliases. */
export function aliasTarget(aliases: Record<string, string> | undefined, ...mentions: string[]): string | undefined {
  if (!aliases) return undefined
  for (const mention of mentions) {
    if (Object.hasOwn(aliases, mention) && typeof aliases[mention] === "string") return aliases[mention]
  }
  return undefined
}

/** The target an alias points to, before any rule runs. */
function aliasHit<T extends MatchTarget>(mention: string, wanted: string, targets: readonly T[], aliases?: Record<string, string>): MatchHit<T> | undefined {
  const alias = aliasTarget(aliases, mention, wanted)
  if (!alias) return undefined
  const target = targets.find((candidate) => namesOf(candidate).some((name) => normalize(name) === normalize(alias)))
  return target ? { target, score: 1, rule: "alias", name: target.name } : undefined
}

/** The best-scored name of one target, as a single hit when there is one. */
function bestHit<T extends MatchTarget>(wanted: string, target: T, maxEdits: number): MatchHit<T>[] {
  let best: MatchHit<T> | undefined
  for (const name of namesOf(target)) {
    const scored = scoreName(wanted, name, maxEdits)
    if (scored && (!best || scored.score > best.score)) best = { target, ...scored, name }
  }
  return best ? [best] : []
}

/** The result of a tier of hits: one winner, an ambiguity at the top score, or none. */
function decide<T extends MatchTarget>(tier: MatchHit<T>[]): MatchResult<T> | undefined {
  if (tier.length === 0) return undefined
  const top = Math.max(...tier.map((hit) => hit.score))
  const best = tier.filter((hit) => hit.score === top).sort((a, b) => a.target.name.localeCompare(b.target.name))
  return best.length === 1 ? { status: "matched", hit: best[0]! } : { status: "ambiguous", candidates: best }
}

/** The targets closest to the mention, by whole name and by tokens. */
function nearest<T extends MatchTarget>(wanted: string, targets: readonly T[]): Array<{ target: T; distance: number }> {
  return targets
    .map((target) => ({
      target,
      distance: Math.min(...namesOf(target).map((name) => Math.min(editDistance(wanted, normalize(name)), tokenDistance(tokens(wanted), tokens(name))))),
    }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
}

function namesOf(target: MatchTarget): string[] {
  const names = [target.name, ...(target.names ?? [])]
  const seen = new Set<string>()
  return names.filter((name) => {
    const key = normalize(name)
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function scoreName(wanted: string, candidate: string, maxEdits: number): { score: number; rule: MatchRule } | undefined {
  const name = normalize(candidate)
  if (!name) return undefined
  if (name === wanted) return { score: 1, rule: "exact" }

  const wantedTokens = tokens(wanted)
  const candidateTokens = tokens(name)
  // At most one leading token may be ignored: an organizational prefix (`s-`, `cosmica-`). More
  // means the mention is a generic tail ("service") that many repositories share.
  const ignored = candidateTokens.length - wantedTokens.length
  if (ignored === 1 && endsWith(candidateTokens, wantedTokens)) {
    return { score: 0.95, rule: "suffix" }
  }

  // A typo: the last tokens line up, with at most `maxEdits` edits in total.
  if (ignored >= 0 && ignored <= 1) {
    const tail = candidateTokens.slice(candidateTokens.length - wantedTokens.length)
    const edits = wantedTokens.reduce((sum, token, index) => sum + editDistance(token, tail[index] ?? ""), 0)
    if (edits > 0 && edits <= maxEdits) return { score: 0.85, rule: "typo" }
  }
  return undefined
}

function endsWith(tokens: string[], tail: string[]): boolean {
  if (tail.length > tokens.length) return false
  const offset = tokens.length - tail.length
  return tail.every((token, index) => tokens[offset + index] === token)
}

function tokenDistance(a: string[], b: string[]): number {
  return a.reduce((sum, token, index) => sum + editDistance(token, b[index] ?? ""), 0) + Math.abs(a.length - b.length)
}

/** Damerau-Levenshtein, capped: a long pair is never a typo of a short one. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 2) return Math.abs(a.length - b.length)
  const rows = a.length + 1
  const columns = b.length + 1
  const table: number[][] = Array.from({ length: rows }, (_, i) => [i, ...new Array<number>(columns - 1).fill(0)])
  for (let j = 0; j < columns; j++) table[0]![j] = j
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < columns; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      table[i]![j] = Math.min(table[i - 1]![j]! + 1, table[i]![j - 1]! + 1, table[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        table[i]![j] = Math.min(table[i]![j]!, table[i - 2]![j - 2]! + 1)
      }
    }
  }
  return table[a.length]![b.length]!
}
