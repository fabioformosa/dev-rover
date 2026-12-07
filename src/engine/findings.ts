import type { Finding, ReviewReport, ReviewTally, WorkerRole } from "./types.ts"

/**
 * The finding rules the run and the pull-request review share: what a coordinator may do with a
 * reviewer's finding, how a re-opened note is read, and how a review is counted and printed. The
 * engine keeps the run state and the git delta; this module keeps the rules themselves.
 */

/**
 * The coordinator may merge or add findings, but it cannot lower a reviewer's MUST-FIX: when it
 * keeps a finding in the same file with a lower severity, the engine keeps the reviewer's. A
 * finding the coordinator drops entirely stays dropped: it judged it contradicted by the code.
 */
export function keepReviewerMustFix(findings: Finding[], reviews: Array<{ role: WorkerRole; report: ReviewReport }>): Finding[] {
  const merged = [...findings]
  for (const { report } of reviews) {
    for (const finding of report.findings) {
      if (finding.severity !== "MUST-FIX") continue
      const same = merged.filter((kept) => sameFile(kept.location, finding.location))
      if (same.some((kept) => kept.severity === "MUST-FIX" && sameLocation(kept.location, finding.location))) continue
      if (same.length > 0) merged.push(finding)
    }
  }
  return merged
}

/**
 * A MUST-FIX the reviewer re-opened on an accepted note, on a file the delta did not touch: the
 * note's severity stands. A file the delta touched keeps the reviewer's MUST-FIX, and a delta that
 * could not be read (`touched` undefined) demotes nothing: the reviewer's word stands.
 */
export function demoteReopenedNotes(findings: Finding[], previous: Finding[] | undefined, touched: ReadonlySet<string> | undefined): { findings: Finding[]; demoted: Finding[] } {
  if (!previous || !touched) return { findings, demoted: [] }
  const demoted: Finding[] = []
  const output = findings.map((finding) => {
    if (finding.severity !== "MUST-FIX") return finding
    const path = findingPath(finding.location)
    if (!path || touched.has(path)) return finding
    const note = previous.find((known) => known.severity !== "MUST-FIX"
      && sameFile(known.location, finding.location)
      && normalizedTitle(known.title) === normalizedTitle(finding.title))
    if (!note) return finding
    const back = { ...finding, severity: note.severity }
    demoted.push(back)
    return back
  })
  return { findings: output, demoted }
}

/** The repository-relative path of a finding: "repo: src/x.ts:12" and "src/x.ts:12" agree. */
export function locationPath(location: string | undefined): string | undefined {
  if (!location) return undefined
  const raw = location.replaceAll("\\", "/").trim()
  // A multi-repository run prefixes the location with "<repo>: "; the repository name may hold a slash.
  const prefix = raw.indexOf(": ")
  const path = (prefix >= 0 ? raw.slice(prefix + 2) : raw).trim()
  return path || undefined
}

/** The file a finding points at, without its line. */
export function findingPath(location: string | undefined): string | undefined {
  return locationPath(location)?.replace(/:\d+(?::\d+)?$/, "").trim()
}

/** Two findings point at the same file. */
export function sameFile(a: string | undefined, b: string | undefined): boolean {
  const left = findingPath(a)
  return left !== undefined && left === findingPath(b)
}

/** A title compared as a reviewer rewrites it: case, quotes and whitespace do not change the note. */
export function normalizedTitle(title: string): string {
  return title.toLowerCase().replace(/[`"'“”‘’]/g, "").replace(/\s+/g, " ").trim()
}

/** Two findings point at the same line, or at the same file when neither names one. */
export function sameLocation(a: string | undefined, b: string | undefined): boolean {
  const left = locationPath(a)
  return left !== undefined && left === locationPath(b)
}

/** The verdict and the findings of a review, counted. Without a verdict, MUST-FIX findings decide. */
export function tallyOf(findings: Finding[], verdict?: "GO" | "NO-GO"): ReviewTally {
  const mustFix = findings.filter((finding) => finding.severity === "MUST-FIX").length
  return { verdict: verdict ?? (mustFix > 0 ? "NO-GO" : "GO"), mustFix, notes: findings.length - mustFix }
}

export function describeTally(tally: ReviewTally): string {
  return `${tally.verdict} · ${tally.mustFix} MUST-FIX · ${tally.notes} ${tally.notes === 1 ? "note" : "notes"}`
}

export function describeFinding(finding: Finding): string {
  const where = finding.location ? ` — ${finding.location}` : ""
  const detail = finding.detail ? `\n   ${finding.detail}` : ""
  return `[${finding.severity}] ${finding.title}${where}${detail}`
}
