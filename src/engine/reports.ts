import type { DroppedFinding, Finding, Proof, ReviewReport, WorkReport } from "./types.ts"

export class MalformedReportError extends Error {}

const SEVERITIES = new Set(["MUST-FIX", "NOTE-SMALL", "NOTE-LARGE"])

/** Workers answer with JSON; anything else is treated as a failed assignment, never interpreted. */
export function parseWorkReport(raw: unknown): WorkReport {
  const value = asObject(raw)
  if (value.status !== "DONE" && value.status !== "BLOCKED") throw new MalformedReportError("status must be DONE or BLOCKED")
  if (typeof value.summary !== "string") throw new MalformedReportError("summary must be a string")
  if (value.blocker !== undefined && typeof value.blocker !== "string") throw new MalformedReportError("blocker must be a string")
  if (value.action !== undefined && typeof value.action !== "string") throw new MalformedReportError("action must be a string")
  if (value.repos !== undefined && (!Array.isArray(value.repos) || !value.repos.every((repo) => typeof repo === "string"))) {
    throw new MalformedReportError("repos must be an array of repository names")
  }
  return {
    status: value.status,
    summary: value.summary,
    ...(value.blocker ? { blocker: value.blocker } : {}),
    ...(value.action ? { action: value.action } : {}),
    ...(Array.isArray(value.repos) ? { repos: (value.repos as string[]).map((repo) => repo.trim()).filter(Boolean) } : {}),
    // A report without proofs is accepted: the brief then reads every criterion as unproven.
    ...(value.proofs !== undefined ? { proofs: parseProofs(value.proofs) } : {}),
    ...(value.answers !== undefined ? { answers: parseAnswers(value.answers) } : {}),
  }
}

/** One answer per change-request finding, keyed by its source: only `comment:<id>` sources are answers. */
function parseAnswers(raw: unknown): NonNullable<WorkReport["answers"]> {
  if (!Array.isArray(raw)) throw new MalformedReportError("answers must be an array")
  return raw.map((item, index) => {
    const answer = asObject(item)
    if (typeof answer.source !== "string" || !/^comment:\d+$/.test(answer.source.trim())) {
      throw new MalformedReportError(`answers[${index}].source must be comment:<id>`)
    }
    if (typeof answer.addressed !== "boolean") throw new MalformedReportError(`answers[${index}].addressed must be true or false`)
    if (typeof answer.what !== "string" || !answer.what.trim()) {
      throw new MalformedReportError(`answers[${index}].what must say what changed, or why the comment was not addressed`)
    }
    return { source: answer.source.trim(), addressed: answer.addressed, what: answer.what.trim() }
  })
}

/** One proof per acceptance criterion: `{ criterion, test, mutation }`, or `{ criterion, none }`. */
function parseProofs(raw: unknown): Proof[] {
  if (!Array.isArray(raw)) throw new MalformedReportError("proofs must be an array")
  return raw.map((item, index): Proof => {
    const proof = asObject(item)
    const criterion = proof.criterion
    if (typeof criterion !== "number" || !Number.isInteger(criterion) || criterion < 1) {
      throw new MalformedReportError(`proofs[${index}].criterion must be a positive integer`)
    }
    if (proof.none !== undefined) {
      if (typeof proof.none !== "string" || !proof.none.trim()) {
        throw new MalformedReportError(`proofs[${index}].none must be the reason no test can prove the criterion`)
      }
      return { criterion, none: proof.none }
    }
    if (typeof proof.test !== "string" || !proof.test.trim()) {
      throw new MalformedReportError(`proofs[${index}] must name its test or say none with a reason`)
    }
    if (typeof proof.mutation !== "string" || !proof.mutation.trim()) {
      throw new MalformedReportError(`proofs[${index}].mutation must say what makes the test fail`)
    }
    return { criterion, test: proof.test, mutation: proof.mutation }
  })
}

export function parseReviewReport(raw: unknown): ReviewReport {
  const base = parseWorkReport(raw)
  const value = asObject(raw)
  if (value.verdict !== undefined && value.verdict !== "GO" && value.verdict !== "NO-GO") {
    throw new MalformedReportError("verdict must be GO or NO-GO")
  }
  if (!Array.isArray(value.findings)) throw new MalformedReportError("findings must be an array")
  const findings = value.findings.map((item, index): Finding => {
    const finding = asObject(item)
    if (typeof finding.severity !== "string" || !SEVERITIES.has(finding.severity)) {
      throw new MalformedReportError(`findings[${index}].severity must be MUST-FIX, NOTE-SMALL or NOTE-LARGE`)
    }
    if (typeof finding.title !== "string") throw new MalformedReportError(`findings[${index}].title must be a string`)
    return {
      severity: finding.severity as Finding["severity"],
      title: finding.title,
      ...(typeof finding.detail === "string" ? { detail: finding.detail } : {}),
      ...(typeof finding.location === "string" ? { location: finding.location } : {}),
      ...(typeof finding.needsCheck === "string" && finding.needsCheck.trim() ? { needsCheck: finding.needsCheck } : {}),
    }
  })
  return {
    ...base,
    ...(value.verdict ? { verdict: value.verdict } : {}),
    findings,
    ...(value.dropped !== undefined ? { dropped: parseDropped(value.dropped) } : {}),
  }
}

/** The coordinator's ledger; an entry without role, title or reason is not a listed drop. */
function parseDropped(raw: unknown): DroppedFinding[] {
  if (!Array.isArray(raw)) throw new MalformedReportError("dropped must be an array")
  const dropped: DroppedFinding[] = []
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.role !== "string" || !entry.role.trim()) continue
    if (typeof entry.title !== "string" || !entry.title.trim()) continue
    if (typeof entry.reason !== "string" || !entry.reason.trim()) continue
    dropped.push({ role: entry.role, title: entry.title, reason: entry.reason })
  }
  return dropped
}

function asObject(raw: unknown): Record<string, unknown> {
  let value = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      throw new MalformedReportError("the report is not JSON")
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MalformedReportError("the report must be a JSON object")
  return value as Record<string, unknown>
}
