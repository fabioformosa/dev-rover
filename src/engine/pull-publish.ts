import type { DevRoverConfig } from "../config/index.ts"
import { reviewHeader } from "./presentation.ts"
import { shortSha } from "./pull.ts"
import { fencedText } from "./verdict.ts"
import type {
  AgreedFinding, Finding, ForgeFile, ForgePort, ForgePull, ForgeReview, GatePort, PullAgreement, PullRecord, StorePort,
} from "./types.ts"

/** The machine marker work item 51 reads to recognise dev-rover's own comments. Fixed English. */
export const REVIEW_MARKER = "<!-- dev-rover:review -->"
/** The header every published text carries. Fixed English. */
export const REVIEW_HEADER = reviewHeader()

/**
 * Where one finding goes: an inline comment on a line of the reviewed head, or the review body with
 * its location. A range is reduced to its last line, a form GitHub accepts without a second range
 * check that could fail halfway.
 */
export type FindingTarget = { kind: "inline"; path: string; line: number } | { kind: "summary"; location?: string }

const LOCATION = /^(.*):(\d+)(?:-(\d+))?$/
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/**
 * The anchor a finding's `location` resolves to, against the changed files of the read: the path must
 * be one of them and the line must be on the right side of a hunk of its patch. Anything else is the
 * summary — the forge is never asked to judge an anchor.
 */
export function anchorOf(files: readonly ForgeFile[], finding: Finding): FindingTarget {
  const location = finding.location
  const parsed = location === undefined ? undefined : parseLocation(location)
  if (parsed === undefined) return location === undefined ? { kind: "summary" } : { kind: "summary", location }
  const file = files.find((candidate) => candidate.path === parsed.path)
  if (file === undefined) return { kind: "summary", location: `${parsed.path}:${parsed.line}` }
  const lines = rightSideLines(file.patch)
  if (!lines.has(parsed.line)) return { kind: "summary", location: `${parsed.path}:${parsed.line}` }
  return { kind: "inline", path: parsed.path, line: parsed.line }
}

/** The summary target of a finding, named by its location whether or not that location is anchorable. */
function summaryTarget(finding: Finding): FindingTarget {
  if (finding.location === undefined) return { kind: "summary" }
  const parsed = parseLocation(finding.location)
  return { kind: "summary", location: parsed === undefined ? finding.location : `${parsed.path}:${parsed.line}` }
}

/** `<path>:<line>`, or `<path>:<a>-<b>` reduced to `b`; undefined when the text is not a location. */
export function parseLocation(location: string): { path: string; line: number } | undefined {
  const match = LOCATION.exec(location.trim())
  if (!match) return undefined
  const path = match[1]!
  const line = Number(match[3] ?? match[2])
  if (path.length === 0 || !Number.isSafeInteger(line) || line < 1) return undefined
  return { path, line }
}

/** The line numbers a patch shows on the reviewed head's right side: context lines and additions. */
function rightSideLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>()
  if (patch === undefined) return lines
  const rows = patch.split(/\r?\n/)
  let next: number | undefined
  for (const [index, row] of rows.entries()) {
    const header = HUNK.exec(row)
    if (header) {
      next = Number(header[1])
      continue
    }
    if (next === undefined) continue
    // The split's trailing empty row is not a line of the hunk.
    if (row === "" && index === rows.length - 1) continue
    if (row.startsWith("\\") || row.startsWith("-")) continue
    // A context row may lose its leading space in tooling output: an empty row is still a line.
    lines.add(next)
    next++
  }
  return lines
}

/** One finding's published text: the marker and header first, then the finding's own words. */
export function findingText(finding: Finding, rewrite?: string, signature?: string): string {
  const body = rewrite ?? (finding.detail === undefined ? finding.title : `${finding.title}\n\n${finding.detail}`)
  return `${REVIEW_MARKER}\n${reviewHeader(signature)}\n\n${body}`
}

/** One unanchored finding, as the summary lists it, with the text it is published under. */
export interface SummaryEntry {
  location?: string
  text: string
}

/**
 * The review body: the marker and header, the opening line, and every unanchored finding under the
 * sentence that says it could not be anchored. dev-rover's own prose follows `pr.language`.
 */
export function summaryBody(input: { headSha: string; unanchored: SummaryEntry[]; language: string; signature?: string }): string {
  const texts = publishTexts(input.language)
  const lines = [REVIEW_MARKER, reviewHeader(input.signature), "", texts.summaryOpening(shortSha(input.headSha))]
  if (input.unanchored.length > 0) {
    lines.push("", texts.summaryUnanchored)
    for (const entry of input.unanchored) {
      lines.push("")
      if (entry.location !== undefined) lines.push(`**\`${safe(entry.location)}\`**`, "")
      lines.push(entry.text)
    }
  }
  return lines.join("\n")
}

/** One numbered finding of the offer: the exact text and where it would go. */
export function publishOffer(input: { number: number; headSha: string; files: readonly ForgeFile[]; findings: readonly Finding[]; language: string; signature?: string }): string {
  const texts = publishTexts(input.language)
  const lines = [texts.offerTitle, "", texts.offerIntro(shortSha(input.headSha)), ""]
  for (const [index, finding] of input.findings.entries()) {
    const target = anchorOf(input.files, finding)
    const where = target.kind === "inline" ? texts.offerInline(target.path, target.line) : texts.offerSummary(target.location)
    lines.push(`${index + 1}. ${where}`, "", fencedText(findingText(finding, undefined, input.signature)), "")
  }
  lines.push(texts.offerInstructions(input.number))
  return lines.join("\n")
}

/**
 * The confirmation: the second render, of the final texts only, each with where it goes. The gate
 * shows it; the post sends exactly these.
 */
export function publishConfirmation(input: {
  number: number
  headSha: string
  entries: ReadonlyArray<{ target: FindingTarget; text: string }>
  language: string
}): string {
  const texts = publishTexts(input.language)
  const lines = [texts.confirmationTitle(input.number), "", texts.confirmationHead(shortSha(input.headSha)), texts.confirmationIntro]
  for (const entry of input.entries) {
    lines.push("", entry.target.kind === "inline"
      ? texts.confirmationInline(entry.target.path, entry.target.line)
      : texts.confirmationSummary, "", fencedText(entry.text))
  }
  return lines.join("\n")
}

/** What the human answered: the findings to publish, optionally with their own text for one of them. */
export type PublishSelection =
  | { kind: "selected"; numbers: number[]; rewrites: Map<number, string>; summaryOnly: boolean }
  | { kind: "error"; message: string }

/** A rewrite may open after a number, a comma or a space; further rewrites start on their own line. */
const FIRST_REWRITE = /(?:^|[\s,])(\d+)[ \t]*:[ \t]?/
const NEXT_REWRITE = /^[ \t]*(\d+)[ \t]*:[ \t]?/gm
const SUMMARY_ONLY = /^summary\s+only$/i

/**
 * The answer: the numbers to publish, in any order, each optionally replaced by `<n>: <text>`, or
 * `summary only`. A rewrite selects its finding too, so `2: <text>` alone is a valid answer.
 */
export function parseSelection(answer: string, count: number): PublishSelection {
  const trimmed = answer.trim()
  if (trimmed.length === 0) return { kind: "error", message: "No finding was named: answer with the numbers to publish, or `summary only`." }
  if (SUMMARY_ONLY.test(trimmed)) {
    return { kind: "selected", numbers: Array.from({ length: count }, (_, index) => index + 1), rewrites: new Map(), summaryOnly: true }
  }
  const first = FIRST_REWRITE.exec(trimmed)
  const numbers: number[] = []
  const problem = collectNumbers(first ? trimmed.slice(0, first.index) : trimmed, count, numbers)
  if (problem !== undefined) return { kind: "error", message: problem }
  let rewrites = new Map<number, string>()
  if (first !== null) {
    const parsed = collectRewrites(trimmed.slice(first.index + first[0].length), Number(first[1]), count, numbers)
    if (!("rewrites" in parsed)) return { kind: "error", message: parsed.message }
    rewrites = parsed.rewrites
  }
  if (numbers.length === 0) return { kind: "error", message: "No finding was selected: answer with the numbers to publish, or `summary only`." }
  numbers.sort((a, b) => a - b)
  return { kind: "selected", numbers, rewrites, summaryOnly: false }
}

/** The numbers an answer's head names, added in order; the first one that names no finding stops it. */
function collectNumbers(head: string, count: number, numbers: number[]): string | undefined {
  for (const token of head.split(/[\s,]+/).filter(Boolean)) {
    if (!/^\d+$/.test(token)) return `"${token}" is not a finding number: answer with numbers such as 1,2, or \`summary only\`.`
    const problem = addNumber(numbers, Number(token), count)
    if (problem !== undefined) return problem
  }
  return undefined
}

/** One number's place in the selection, or why it has none. */
function addNumber(numbers: number[], value: number, count: number): string | undefined {
  if (!Number.isSafeInteger(value) || value < 1 || value > count) return `Finding ${value} does not exist: the review kept ${count}.`
  if (!numbers.includes(value)) numbers.push(value)
  return undefined
}

/** The `<n>: <text>` rewrites of an answer, each selecting its finding; the first problem stops it. */
function collectRewrites(section: string, first: number, count: number, numbers: number[]): { rewrites: Map<number, string> } | { message: string } {
  const markers = [...section.matchAll(NEXT_REWRITE)].map((match) => ({
    number: Number(match[1]),
    index: match.index!,
    length: match[0].length,
  }))
  // The first segment is the text of the first rewrite; a marker at the very start belongs to it.
  const segments = [{ number: first, start: 0, end: section.length }, ...markers.map((marker, index) => ({
    number: marker.number,
    start: marker.index + marker.length,
    end: markers[index + 1]?.index ?? section.length,
  }))]
  const rewrites = new Map<number, string>()
  for (const segment of segments) {
    const problem = addNumber(numbers, segment.number, count)
    if (problem !== undefined) return { message: problem }
    if (rewrites.has(segment.number)) return { message: `Finding ${segment.number} is replaced twice: keep one text.` }
    const text = section.slice(segment.start, segment.end).replace(/\n$/, "")
    if (text.trim().length === 0) return { message: `The replacement for finding ${segment.number} is empty: give it a text, or leave the finding out.` }
    rewrites.set(segment.number, text)
  }
  return { rewrites }
}

/** The fixed prose of a publication, in the language `pr.language` names. */
export interface PublishTexts {
  offerTitle: string
  offerIntro: (head: string) => string
  offerInline: (path: string, line: number) => string
  offerSummary: (location?: string) => string
  offerInstructions: (number: number) => string
  confirmationTitle: (number: number) => string
  confirmationHead: (head: string) => string
  confirmationIntro: string
  confirmationInline: (path: string, line: number) => string
  confirmationSummary: string
  summaryOpening: (head: string) => string
  summaryUnanchored: string
  published: (reviewId: number, head: string, inline: number, summary: number) => string
  alreadyPublished: (reviewId: string | number, head: string) => string
  declined: string
  staleReview: (reviewed: string, head: string) => string
  noReview: string
  noMustFix: string
  closed: (number: number, state: "closed" | "merged") => string
  failed: (message: string) => string
  refusedInline: (anchors: string) => string
  noPublish: string
}

const ENGLISH: PublishTexts = {
  offerTitle: "**Publish the findings**",
  offerIntro: (head) => `The review of head \`${head}\` kept these MUST-FIX findings. Each is numbered with the exact text that would be published, and where it would go.`,
  offerInline: (path, line) => `**inline** \`${path}:${line}\``,
  offerSummary: (location) => `**in the review body**${locationSuffix(location)}`,
  offerInstructions: (number) =>
    `Answer with \`/dev-rover pr ${number} publish <numbers>\` — for example \`1,3\` — and add \`<n>: <text>\` to replace that finding with your own words. \`summary only\` puts every finding in the review body. Nothing is published until you confirm the final texts.`,
  confirmationTitle: (number) => `**Publish the review on pull request #${number}**`,
  confirmationHead: (head) => `- **Head** \`${head}\``,
  confirmationIntro: "These are the exact texts: the confirmation posts them and nothing else.",
  confirmationInline: (path, line) => `- **Inline comment** \`${path}:${line}\``,
  confirmationSummary: "- **In the review body**",
  summaryOpening: (head) => `Automated review of head \`${head}\`.`,
  summaryUnanchored: "These findings could not be anchored to a line of this change:",
  published: (reviewId, head, inline, summary) =>
    `**Published** — review \`${reviewId}\` on head \`${head}\`: ${count(inline, "inline comment")} and ${count(summary, "finding")} in the review body.`,
  alreadyPublished: (reviewId, head) => `**Already published** — the findings of head \`${head}\` are in review \`${reviewId}\`: nothing was posted.`,
  declined: "The publication was not confirmed: nothing was posted and the record is unchanged.",
  staleReview: (reviewed, head) => `The review covered head \`${reviewed}\`, but the pull request is now at \`${head}\`: run a new review before publishing.`,
  noReview: "No review of the live head is recorded: review it first, then publish its findings.",
  noMustFix: "The review of the live head kept no MUST-FIX finding: there is nothing to publish.",
  closed: (number, state) => `Pull request #${number} is ${state}: there is nothing to publish.`,
  failed: (message) => `**The review was not posted.** ${message}\n\nNothing was recorded and the call was not retried: a new attempt needs a new confirmation.`,
  refusedInline: (anchors) =>
    `GitHub refused the review on the inline comments (${anchors}): nothing was published. Run the command again with \`summary only\` to put every finding in the review body.`,
  noPublish: "The configured forge cannot publish a review: its module implements no publishReview.",
}

const ITALIAN: PublishTexts = {
  offerTitle: "**Pubblica le segnalazioni**",
  offerIntro: (head) => `La review dell'head \`${head}\` ha mantenuto queste segnalazioni MUST-FIX. Ognuna è numerata con il testo esatto che sarebbe pubblicato e con il punto in cui finirebbe.`,
  offerInline: (path, line) => `**inline** \`${path}:${line}\``,
  offerSummary: (location) => `**nel corpo della review**${locationSuffix(location)}`,
  offerInstructions: (number) =>
    `Rispondi con \`/dev-rover pr ${number} publish <numeri>\` — per esempio \`1,3\` — e aggiungi \`<n>: <testo>\` per sostituire quella segnalazione con parole tue. \`summary only\` mette ogni segnalazione nel corpo della review. Nulla viene pubblicato finché non confermi i testi finali.`,
  confirmationTitle: (number) => `**Pubblica la review sulla pull request #${number}**`,
  confirmationHead: (head) => `- **Head** \`${head}\``,
  confirmationIntro: "Questi sono i testi esatti: la conferma pubblica questi e nient'altro.",
  confirmationInline: (path, line) => `- **Commento inline** \`${path}:${line}\``,
  confirmationSummary: "- **Nel corpo della review**",
  summaryOpening: (head) => `Review automatica dell'head \`${head}\`.`,
  summaryUnanchored: "Queste segnalazioni non hanno potuto essere ancorate a una riga di questa modifica:",
  published: (reviewId, head, inline, summary) =>
    `**Pubblicata** — review \`${reviewId}\` sull'head \`${head}\`: ${count(inline, "commento inline", "commenti inline")} e ${count(summary, "segnalazione", "segnalazioni")} nel corpo della review.`,
  alreadyPublished: (reviewId, head) => `**Già pubblicata** — le segnalazioni dell'head \`${head}\` sono nella review \`${reviewId}\`: non è stato pubblicato nulla.`,
  declined: "La pubblicazione non è stata confermata: nulla è stato pubblicato e il record è invariato.",
  staleReview: (reviewed, head) => `La review copriva l'head \`${reviewed}\`, ma la pull request ora è a \`${head}\`: esegui una nuova review prima di pubblicare.`,
  noReview: "Non è registrata alcuna review dell'head corrente: prima riesaminala, poi pubblica le sue segnalazioni.",
  noMustFix: "La review dell'head corrente non ha mantenuto alcuna segnalazione MUST-FIX: non c'è nulla da pubblicare.",
  closed: (number, state) => `La pull request #${number} è ${state === "merged" ? "unita" : "chiusa"}: non c'è nulla da pubblicare.`,
  failed: (message) => `**La review non è stata pubblicata.** ${message}\n\nNulla è stato registrato e la chiamata non è stata ripetuta: un nuovo tentativo richiede una nuova conferma.`,
  refusedInline: (anchors) =>
    `GitHub ha rifiutato la review sui commenti inline (${anchors}): nulla è stato pubblicato. Esegui di nuovo il comando con \`summary only\` per mettere ogni segnalazione nel corpo della review.`,
  noPublish: "Il forge configurato non sa pubblicare una review: il suo modulo non implementa publishReview.",
}

/** The prose catalogue of a `pr.language`; an unknown language falls back to English, never to silence. */
export function publishTexts(language: string): PublishTexts {
  return language.toLowerCase().startsWith("it") ? ITALIAN : ENGLISH
}

/** The line a re-read prints on a head whose findings are already published: it names the review. */
export function publishedOnLine(input: { record: PullRecord; headSha: string; language: string }): string | undefined {
  if (input.record.postedReviewId === undefined || input.record.postedHead !== input.headSha) return undefined
  return publishTexts(input.language).alreadyPublished(input.record.postedReviewId, shortSha(input.headSha))
}

/** The offer a re-read prints when the live head has must-fix findings that are not published yet. */
export function publishOfferFor(input: {
  record: PullRecord
  number: number
  headSha: string
  files: readonly ForgeFile[]
  findings: readonly Finding[]
  language: string
  signature?: string
}): string | undefined {
  if (input.record.postedReviewId !== undefined && input.record.postedHead === input.headSha) return undefined
  if (input.findings.length === 0) return undefined
  return publishOffer({ number: input.number, headSha: input.headSha, files: input.files, findings: input.findings, language: input.language, ...(input.signature !== undefined ? { signature: input.signature } : {}) })
}

export interface PullPublishDeps {
  config: DevRoverConfig
  forge: ForgePort
  gate: GatePort
  store: StorePort
}

export interface PullPublishInput {
  /** The read this slice needs: the pull request's state, head and changed files. */
  pull: Pick<ForgePull, "number" | "state" | "merged" | "headSha" | "files">
  record: PullRecord
  /** The human's answer after `publish`: the numbers and rewrites, `summary only`, or nothing for the offer. */
  answer: string
}

export interface PullPublishResult {
  text: string
  /** True when the review was posted and the record was written. */
  wrote: boolean
  /** True when the publish step completed: an offer rendered, an already-published line, or the post succeeded. */
  completed?: boolean
}

/**
 * Every stop before the offer: a pull request that is closed or merged, a head whose findings are
 * already published, and a record whose review is not of the live head.
 */
function publishStop(texts: PublishTexts, pull: PullPublishInput["pull"], record: PullRecord): PullPublishResult | undefined {
  if (pull.merged || pull.state === "closed") {
    return { text: texts.closed(pull.number, pull.merged ? "merged" : "closed"), wrote: false, completed: false }
  }
  if (record.postedReviewId !== undefined && record.postedHead === pull.headSha) {
    return { text: texts.alreadyPublished(record.postedReviewId, shortSha(pull.headSha)), wrote: false, completed: true }
  }
  if (record.review !== undefined && record.headSha === pull.headSha && record.lastReviewedHead === pull.headSha && record.review.headSha === pull.headSha) return undefined
  const reviewed = record.review?.headSha ?? record.lastReviewedHead
  return { text: reviewed === undefined ? texts.noReview : texts.staleReview(shortSha(reviewed), shortSha(pull.headSha)), wrote: false, completed: false }
}

/** The selected findings, in report order, with their exact text and where each goes. */
function agreedEntries(
  files: readonly ForgeFile[],
  mustFix: readonly Finding[],
  selection: Extract<PublishSelection, { kind: "selected" }>,
  signature: string,
): Array<{ finding: Finding; target: FindingTarget; text: string }> {
  return selection.numbers.map((number) => {
    const finding = mustFix[number - 1]!
    return {
      finding,
      // `summary only` overrides every anchor: the human asked for one body and no inline comment.
      target: selection.summaryOnly ? summaryTarget(finding) : anchorOf(files, finding),
      text: findingText(finding, selection.rewrites.get(number), signature),
    }
  })
}

/**
 * Publishes the agreed findings as one review on the live head. Every stop before the post writes
 * nothing; the record is written once, only after the forge returned the review, and never retried.
 */
export async function publishFindings(deps: PullPublishDeps, { pull, record, answer }: PullPublishInput): Promise<PullPublishResult> {
  const texts = publishTexts(deps.config.pr.language)
  const signature = deps.config.pr["dev-rover-signature"]
  const stop = publishStop(texts, pull, record)
  if (stop !== undefined) return stop
  const mustFix = record.review!.findings.filter((finding) => finding.severity === "MUST-FIX")
  if (mustFix.length === 0) return { text: texts.noMustFix, wrote: false, completed: false }
  if (answer.trim().length === 0) {
    return {
      text: publishOffer({ number: pull.number, headSha: pull.headSha, files: pull.files, findings: mustFix, language: deps.config.pr.language, signature }),
      wrote: false,
      completed: true,
    }
  }
  const selection = parseSelection(answer, mustFix.length)
  if (selection.kind === "error") return { text: selection.message, wrote: false, completed: false }
  const entries = agreedEntries(pull.files, mustFix, selection, signature)
  const inline = entries.flatMap((entry) => entry.target.kind === "inline"
    ? [{ path: entry.target.path, line: entry.target.line, body: entry.text }]
    : [])
  const summaryEntries = entries.flatMap((entry) => entry.target.kind === "summary"
    ? [{ ...(entry.target.location !== undefined ? { location: entry.target.location } : {}), text: entry.text }]
    : [])
  const forge = deps.forge
  const approved = await deps.gate.approve({
    action: "publish",
    taskId: `#${pull.number}`,
    summary: publishConfirmation({
      number: pull.number,
      headSha: pull.headSha,
      entries: entries.map(({ target, text }) => ({ target, text })),
      language: deps.config.pr.language,
    }),
  })
  if (!approved) return { text: texts.declined, wrote: false, completed: false }
  const body = summaryBody({ headSha: pull.headSha, unanchored: summaryEntries, language: deps.config.pr.language, signature })
  let published: ForgeReview
  try {
    // A script forge defines every method the port lists, so a module that omits this one answers
    // `undefined` from the call: the missing capability is named here, never a TypeError later.
    const result = await forge.publishReview?.({ number: pull.number, headSha: pull.headSha, body, comments: inline })
    if (result === undefined) return { text: texts.noPublish, wrote: false, completed: false }
    published = result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/\b422\b/.test(message) && inline.length > 0) return { text: `${texts.refusedInline(anchorsOf(inline))}\n\n${message}`, wrote: false, completed: false }
    return { text: texts.failed(message), wrote: false, completed: false }
  }
  const agreed: PullAgreement = {
    headSha: pull.headSha,
    findings: entries.map((entry): AgreedFinding => ({
      severity: entry.finding.severity,
      title: entry.finding.title,
      ...(entry.finding.detail !== undefined ? { detail: entry.finding.detail } : {}),
      ...(entry.finding.location !== undefined ? { location: entry.finding.location } : {}),
      text: entry.text,
      anchor: entry.target.kind === "inline" ? `inline ${entry.target.path}:${entry.target.line}` : "summary",
    })),
  }
  const saved: PullRecord = {
    ...record,
    agreed,
    postedReviewId: published.reviewId,
    postedCommentIds: published.commentIds,
    postedHead: pull.headSha,
  }
  await deps.store.savePull(saved)
  return { text: texts.published(published.reviewId, shortSha(pull.headSha), inline.length, summaryEntries.length), wrote: true, completed: true }
}

/** Count with its noun, for English (one word) and Italian (two). */
function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Forge-controlled text inside a code span: one line, no backtick can close the span. */
function safe(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("`", "'")
}

/** A code span around forge-controlled text, safe to place inside a rendered line. */
function codeSpan(text: string): string {
  return `\`${safe(text)}\``
}

/** The location a summary target names, as a code span, or nothing when it names none. */
function locationSuffix(location?: string): string {
  return location === undefined ? "" : ` ${codeSpan(location)}`
}

/** The anchors of the inline comments, as the refusal names them. */
function anchorsOf(comments: ReadonlyArray<{ path: string; line: number }>): string {
  return comments.map((comment) => codeSpan(`${comment.path}:${comment.line}`)).join(", ")
}
