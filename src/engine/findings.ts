import type { LineRange } from "./integrity.ts"
import type { DroppedFinding, Finding, ReviewReport, ReviewTally, WorkerRole } from "./types.ts"

/**
 * The finding rules the run and the pull-request review share: what a coordinator may do with a
 * reviewer's finding, how a re-opened note is read, and how a review is counted and printed. The
 * engine keeps the run state and the git delta; this module keeps the rules themselves.
 */

/**
 * The coordinator may merge or add findings, but it cannot lower or silently drop a reviewer's
 * MUST-FIX: it stands when the coordinator keeps a MUST-FIX at the same location (same file and
 * line), or when its `dropped` ledger lists it with a role, a title and a reason. Anything else is
 * restored, with its reviewer as `source`: a dropped MUST-FIX never disappears untraced.
 */
export function mergeReviewFindings(
  findings: Finding[],
  reviews: Array<{ role: WorkerRole; report: ReviewReport }>,
  dropped: DroppedFinding[],
): { findings: Finding[]; drops: DroppedFinding[] } {
  const merged = [...findings]
  for (const { role, report } of reviews) {
    for (const finding of report.findings) {
      if (finding.severity !== "MUST-FIX") continue
      if (merged.some((kept) => kept.severity === "MUST-FIX" && sameLocation(kept.location, finding.location))) continue
      if (dropped.some((drop) => sameDrop(drop, role, finding))) continue
      merged.push({ ...finding, source: finding.source ?? role })
    }
  }
  return { findings: merged, drops: dropped }
}

/** The coordinator's entry names this reviewer's finding: same role, same title as a reviewer rewrites it. */
function sameDrop(drop: DroppedFinding, role: WorkerRole, finding: Finding): boolean {
  return drop.role.trim().toLowerCase() === role.toLowerCase() && normalizedTitle(drop.title) === normalizedTitle(finding.title)
}

/**
 * A MUST-FIX the reviewer re-opened on an accepted note is demoted when no changed line range of
 * the delta since the remembered review, on the previous head's side, covers the note's line: its
 * severity then stands. A range that covers it, a location with no line, an unreadable diff or an
 * unknown head keeps the reviewer's MUST-FIX: the reviewer's word stands.
 */
export function demoteReopenedNotes(findings: Finding[], previous: Finding[] | undefined, ranges: ReadonlyMap<string, LineRange[]> | undefined): { findings: Finding[]; demoted: Finding[] } {
  if (!previous || !ranges) return { findings, demoted: [] }
  const demoted: Finding[] = []
  const output = findings.map((finding) => {
    if (finding.severity !== "MUST-FIX") return finding
    const note = previous.find((known) => known.severity !== "MUST-FIX"
      && sameFile(known.location, finding.location)
      && normalizedTitle(known.title) === normalizedTitle(finding.title))
    if (!note) return finding
    const path = findingPath(note.location)
    const line = findingLine(note.location)
    // A note without a line names no line the delta could cover: the reviewer's MUST-FIX stands.
    if (!path || line === undefined) return finding
    if ((ranges.get(path) ?? []).some(([start, end]) => line >= start && line <= end)) return finding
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

/** The line a finding points at, when its location names one. */
export function findingLine(location: string | undefined): number | undefined {
  const match = /:(\d+)(?::\d+)?$/.exec(locationPath(location) ?? "")
  return match ? Number(match[1]) : undefined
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
  const check = finding.needsCheck?.trim() ? `\n   check: ${finding.needsCheck.trim()}` : ""
  return `[${finding.severity}] ${finding.title}${where}${detail}${check}`
}
