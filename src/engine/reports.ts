import type { Finding, ReviewReport, WorkReport } from "./types.ts"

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
  }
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
    }
  })
  return { ...base, ...(value.verdict ? { verdict: value.verdict } : {}), findings }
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
