import type { DroppedFinding, Finding, Proof, ReviewReport, WorkReport } from "./types.ts"

export class MalformedReportError extends Error {}

const SEVERITIES = new Set(["MUST-FIX", "NOTE-SMALL", "NOTE-LARGE"])

/** The note a dev brief carries when no finding has a pull-request comment source. */
export const OMIT_ANSWERS_NOTE = "The change request names no `comment:<id>` source, so `answers` must be omitted from the report."

/** Whether a change request names at least one pull-request comment source the developer answers. */
export function hasCommentSource(changeRequest: ReadonlyArray<{ source?: string }>): boolean {
  return changeRequest.some((finding) => typeof finding.source === "string" && /^comment:\d+$/.test(finding.source.trim()))
}

export interface ReportParseOptions {
  /** For retry validation: reject an unusable answers or evidence entry, or a non-array, instead of warning. */
  strict?: boolean
}

function isStrict(options: ReportParseOptions | boolean): boolean {
  return typeof options === "boolean" ? options : options.strict === true
}

/**
 * Workers answer with JSON; anything else is treated as a failed assignment, never interpreted.
 * Lenient by default on `answers` and `evidence`: unusable entries are dropped with a warning, every other field stays strict.
 */
export function parseWorkReport(raw: unknown, options: ReportParseOptions | boolean = {}): WorkReport {
  const value = asObject(raw)
  assertWorkFields(value)
  const warnings: string[] = []
  const proofs = value.proofs !== undefined ? parseProofs(value.proofs) : undefined
  const answers = value.answers !== undefined ? parseAnswers(value.answers, isStrict(options), warnings) : undefined
  const evidence = value.evidence !== undefined ? parseEvidence(value.evidence, isStrict(options), warnings) : undefined
  const repos = Array.isArray(value.repos) ? (value.repos as string[]).map((repo) => repo.trim()).filter(Boolean) : undefined
  return {
    status: value.status as WorkReport["status"],
    summary: value.summary as string,
    ...(value.blocker ? { blocker: value.blocker as string } : {}),
    ...(value.action ? { action: value.action as string } : {}),
    ...(repos !== undefined ? { repos } : {}),
    // A report without proofs is accepted: the brief then reads every criterion as unproven.
    ...(proofs !== undefined ? { proofs } : {}),
    ...(answers !== undefined ? { answers } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/** Validates the work-report fields other than answers and evidence; every one of them stays strict. */
function assertWorkFields(value: Record<string, unknown>): void {
  if (value.status !== "DONE" && value.status !== "BLOCKED") throw new MalformedReportError("status must be DONE or BLOCKED")
  if (typeof value.summary !== "string") throw new MalformedReportError("summary must be a string")
  if (value.blocker !== undefined && typeof value.blocker !== "string") throw new MalformedReportError("blocker must be a string")
  if (value.action !== undefined && typeof value.action !== "string") throw new MalformedReportError("action must be a string")
  if (value.repos !== undefined && !isStringList(value.repos)) throw new MalformedReportError("repos must be an array of repository names")
}

function isStringList(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.every((item) => typeof item === "string")
}

/**
 * One answer per change-request finding, keyed by its source: only `comment:<id>` sources are answers.
 * Strict mode rejects any unusable value; lenient mode drops unusable entries and ignores a non-array,
 * recording one warning per dropped entry or ignored value.
 */
function parseAnswers(raw: unknown, strict: boolean, warnings: string[]): NonNullable<WorkReport["answers"]> | undefined {
  if (!Array.isArray(raw)) {
    if (strict) throw new MalformedReportError("answers must be an array")
    warnings.push("answers: ignored because answers must be an array")
    return undefined
  }
  const answers: NonNullable<WorkReport["answers"]> = []
  for (const [index, item] of raw.entries()) {
    const answer = parseAnswerEntry(item, index, strict, warnings)
    if (answer !== undefined) answers.push(answer)
  }
  return answers
}

function parseAnswerEntry(
  item: unknown,
  index: number,
  strict: boolean,
  warnings: string[],
): NonNullable<WorkReport["answers"]>[number] | undefined {
  if (!isRecord(item)) {
    if (strict) throw new MalformedReportError(`answers[${index}] must be an object`)
    warnings.push(`answers[${index}]: dropped because the entry is not an object`)
    return undefined
  }
  const answer = item
  const named = typeof answer.source === "string" ? ` (source ${JSON.stringify(answer.source)})` : ""
  if (typeof answer.source !== "string" || !/^comment:\d+$/.test(answer.source.trim())) {
    if (strict) throw new MalformedReportError(`answers[${index}].source must be comment:<id>`)
    warnings.push(`answers[${index}]${named}: dropped because source must be comment:<id>`)
    return undefined
  }
  if (typeof answer.addressed !== "boolean") {
    if (strict) throw new MalformedReportError(`answers[${index}].addressed must be true or false`)
    warnings.push(`answers[${index}]${named}: dropped because addressed must be true or false`)
    return undefined
  }
  if (typeof answer.what !== "string" || !answer.what.trim()) {
    if (strict) throw new MalformedReportError(`answers[${index}].what must say what changed, or why the comment was not addressed`)
    warnings.push(`answers[${index}]${named}: dropped because what must say what changed, or why the comment was not addressed`)
    return undefined
  }
  return { source: answer.source.trim(), addressed: answer.addressed, what: answer.what.trim() }
}

/**
 * One entry per finding the development turn collected evidence for. Strict mode rejects any
 * unusable value; lenient mode drops unusable entries and ignores a non-array, recording one warning
 * per dropped entry or ignored value.
 */
function parseEvidence(raw: unknown, strict: boolean, warnings: string[]): NonNullable<WorkReport["evidence"]> | undefined {
  if (!Array.isArray(raw)) {
    if (strict) throw new MalformedReportError("evidence must be an array")
    warnings.push("evidence: ignored because evidence must be an array")
    return undefined
  }
  const evidence: NonNullable<WorkReport["evidence"]> = []
  for (const [index, item] of raw.entries()) {
    const entry = parseEvidenceEntry(item, index, strict, warnings)
    if (entry !== undefined) evidence.push(entry)
  }
  return evidence
}

function parseEvidenceEntry(
  item: unknown,
  index: number,
  strict: boolean,
  warnings: string[],
): NonNullable<WorkReport["evidence"]>[number] | undefined {
  if (!isRecord(item)) {
    if (strict) throw new MalformedReportError(`evidence[${index}] must be an object`)
    warnings.push(`evidence[${index}]: dropped because the entry is not an object`)
    return undefined
  }
  const entry = item
  const named = typeof entry.finding === "string" && entry.finding.trim() ? ` (finding ${JSON.stringify(entry.finding.trim())})` : ""
  if (typeof entry.finding !== "string" || !entry.finding.trim()) {
    if (strict) throw new MalformedReportError(`evidence[${index}].finding must name the finding`)
    warnings.push(`evidence[${index}]${named}: dropped because finding must name the finding`)
    return undefined
  }
  if (typeof entry.command !== "string" || !entry.command.trim()) {
    if (strict) throw new MalformedReportError(`evidence[${index}].command must name the command run`)
    warnings.push(`evidence[${index}]${named}: dropped because command must name the command run`)
    return undefined
  }
  if (typeof entry.result !== "string" || !entry.result.trim()) {
    if (strict) throw new MalformedReportError(`evidence[${index}].result must say what the command showed`)
    warnings.push(`evidence[${index}]${named}: dropped because result must say what the command showed`)
    return undefined
  }
  return { finding: entry.finding.trim(), command: entry.command.trim(), result: entry.result.trim() }
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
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

export function parseReviewReport(raw: unknown, options: ReportParseOptions | boolean = {}): ReviewReport {
  const base = parseWorkReport(raw, options)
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
  if (!isRecord(value)) throw new MalformedReportError("the report must be a JSON object")
  return value
}
