import { readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { directionsDisplayPath, type DirectionsEntry } from "../directions/index.ts"
import { formatBlock, formatLine, MONO, STATE } from "../plugin/format.ts"
import type { PlanBrief, PlanDraft, PlanValidation } from "./plan.ts"

/** One block of automatic exchanges: at the cap the human is asked whether to continue. */
export const AUTO_PLAN_EXCHANGE_BLOCK = 25

export const QUESTION_CATEGORIES = ["ordinary", "contract", "data", "security", "shared-environment", "irreversible"] as const
export type QuestionCategory = (typeof QUESTION_CATEGORIES)[number]

export const SENSITIVE_CATEGORIES: ReadonlySet<QuestionCategory> = new Set([
  "contract", "data", "security", "shared-environment", "irreversible",
])

export interface DirectionCitation {
  kind: "direction"
  /** Path of one loaded directions file, as displayed (project-relative) or absolute. */
  path: string
  quote: string
}

export interface CodeCitation {
  kind: "code"
  /** Repository-relative path of an existing file. */
  path: string
  /** Optional repository name or path; when absent the repository holding the file is found. */
  repo?: string
  startLine: number
  endLine: number
  excerpt: string
}

export interface ContainerCitation {
  kind: "container"
  /** `parent.description`, `parent.acceptanceCriteria`, or `parent.brief`. */
  path: string
  quote: string
}

export type Citation = DirectionCitation | CodeCitation | ContainerCitation

export interface AutoPlanAnswer {
  answer: string
  reversibility: "reversible" | "irreversible" | "uncertain"
  citations: Citation[]
}

export interface AutoPlanQuestion {
  question: string
  category: QuestionCategory
}

export interface AutoPlanParent {
  id: string
  title: string
  description: string
  acceptanceCriteria: string[]
}

export interface AutoPlanRepository {
  name: string
  path: string
}

export interface AutoPlanVerification {
  projectDir: string
  /** Every repository root a code citation may name, including the project root. */
  repos: readonly AutoPlanRepository[]
}

export type BlockingReason = "sensitive" | "invalid-answer" | "cap"

export interface AutoPlanPendingQuestion {
  question: string
  reason: BlockingReason
  category?: string
  detail?: string
}

export interface AutoPlanDecision {
  question: string
  answer: string
}

export type AutoPlanStatus = "active" | "draft-ready" | "failed" | "stopped"

/** Persisted state of one automatic plan, keyed to the work item and the plan session. */
export interface AutoPlanRecord {
  version: 1
  taskId: string
  planSessionId: string
  questionerSessionId: string
  answererSessionId: string
  /** Accepted exchanges (question plus answer or human resolution) in the current block. */
  exchanges: number
  /** Cap of the current block: 25, 50, … */
  cap: number
  decisions: AutoPlanDecision[]
  openQuestions: string[]
  pending?: AutoPlanPendingQuestion
  status: AutoPlanStatus
  draft?: PlanDraft
  error?: string
  brief: PlanBrief
  directions: DirectionsEntry[]
  parent?: AutoPlanParent
  startedAt: string
  updatedAt: string
}

export type AutoPlanLogEntry =
  | { at: string; type: "question"; question: string; category: QuestionCategory }
  | { at: string; type: "answer"; question: string; answer: string; reversibility: string; citations: Citation[] }
  | { at: string; type: "answer-rejected"; question: string; attempt: number; reason: string }
  | { at: string; type: "human-question"; question: string; reason: BlockingReason; category?: string; detail?: string }
  | { at: string; type: "human-answer"; question: string; answer: string }
  | { at: string; type: "human-open"; question: string }
  | { at: string; type: "draft-rejected"; problems: string[]; attempt: number }
  | { at: string; type: "draft"; draft: PlanDraft }
  | { at: string; type: "error"; message: string }
  | { at: string; type: "stopped"; message: string }

type AutoPlanLogEntryInput = AutoPlanLogEntry extends infer Entry
  ? Entry extends { at: string } ? Omit<Entry, "at"> : never
  : never

export type AutoPlanTranscriptBlock =
  | { kind: "question"; question: string; category: QuestionCategory }
  | { kind: "answer"; question: string; answer: string; citations: Citation[] }
  | { kind: "human"; question: string; answer?: string; leftOpen?: boolean }

type HumanTranscriptBlock = Extract<AutoPlanTranscriptBlock, { kind: "human" }>

function applyHumanResponse(
  blocks: AutoPlanTranscriptBlock[],
  entry: Extract<AutoPlanLogEntry, { type: "human-answer" | "human-open" }>,
): void {
  const pending = blocks.findLast((block): block is HumanTranscriptBlock =>
    block.kind === "human" && block.question === entry.question && block.answer === undefined && block.leftOpen !== true)
  if (pending) {
    if (entry.type === "human-answer") pending.answer = entry.answer
    else pending.leftOpen = true
    return
  }
  if (entry.type === "human-answer") blocks.push({ kind: "human", question: entry.question, answer: entry.answer })
  else blocks.push({ kind: "human", question: entry.question, leftOpen: true })
}

/**
 * The dialogue selection used for the terminal exchange count: every recorded question, answer
 * with its citations, and human intervention in recorded order. Retried rejections, drafts and
 * lifecycle entries are not dialogue and stay out of the selection.
 */
export function buildAutoPlanTranscript(entries: readonly AutoPlanLogEntry[]): AutoPlanTranscriptBlock[] {
  const blocks: AutoPlanTranscriptBlock[] = []
  for (const entry of entries) {
    if (entry.type === "question") blocks.push({ kind: "question", question: entry.question, category: entry.category })
    else if (entry.type === "answer") blocks.push({ kind: "answer", question: entry.question, answer: entry.answer, citations: entry.citations })
    else if (entry.type === "human-question") blocks.push({ kind: "human", question: entry.question })
    else if (entry.type === "human-answer" || entry.type === "human-open") applyHumanResponse(blocks, entry)
  }
  return blocks
}

/** Accepted exchanges in the recorded dialogue: one per answered question and one per human intervention. */
export function countAutoPlanExchanges(entries: readonly AutoPlanLogEntry[]): number {
  return buildAutoPlanTranscript(entries).filter((block) => block.kind === "answer" || block.kind === "human").length
}

/** One short terminal line naming the work item and its accepted exchange count. */
export function renderAutoPlanSummary(entries: readonly AutoPlanLogEntry[], taskId: string): string {
  const count = countAutoPlanExchanges(entries)
  return formatLine(MONO.plan, "automatic plan", `${taskId} · ${count} accepted exchange${count === 1 ? "" : "s"}`)
}

/** The one short failure line shown when the automatic plan transcript cannot be read. */
export function renderAutoPlanTranscriptFailure(taskId: string, reason: string): string {
  return formatBlock(STATE.blocked, "transcript", `${taskId} automatic plan`, `the transcript could not be shown: ${reason}`)
}

export interface AutoPlanStorePort {
  loadAutoPlan(taskId: string, planSessionId: string): Promise<AutoPlanRecord | undefined>
  saveAutoPlan(record: AutoPlanRecord): Promise<void>
  loadAutoPlanLog(taskId: string, planSessionId: string): Promise<AutoPlanLogEntry[]>
  appendAutoPlanLog(taskId: string, planSessionId: string, entry: AutoPlanLogEntry): Promise<void>
}

/** The two stable child sessions of an opted-in plan: one questioner, one answerer, for the whole work item. */
export interface AutoPlanChildPort {
  askQuestioner(prompt: string): Promise<string>
  askAnswerer(prompt: string): Promise<string>
}

export interface AutoPlanToolInput {
  answer?: string
  leaveOpen?: boolean
}

export type AutoPlanToolResult =
  | { status: "question"; question: string; reason: BlockingReason; category?: string; detail?: string }
  | { status: "draft"; draft: PlanDraft }
  | { status: "stopped"; message: string }
  | { status: "error"; error: string }

export class AutoPlanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AutoPlanError"
  }
}

/** The plan session was interrupted while a child turn was running: the dialogue stops as a failure. */
export class AutoPlanInterruptedError extends Error {
  constructor(message = "the plan was stopped") {
    super(message)
    this.name = "AutoPlanInterruptedError"
  }
}

/** Extracts one JSON object from a child answer: bare JSON, a fenced block, or its outermost object. */
export function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  const candidates = [trimmed, ...[...trimmed.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => m[1]!).reverse()]
  const first = trimmed.indexOf("{")
  const last = trimmed.lastIndexOf("}")
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

export type QuestionerTurn =
  | { kind: "question"; question: AutoPlanQuestion }
  | { kind: "draft"; draft: Record<string, unknown>; confidence: unknown }
  | { kind: "invalid"; reason: string }

/** Parses the questioner's structured answer: one ordinary question or one final draft. */
export function parseQuestionerTurn(raw: string): QuestionerTurn {
  const value = extractJsonObject(raw)
  if (!value) return { kind: "invalid", reason: "the reply is not a JSON object" }
  const question = typeof value.question === "string" ? value.question.trim() : ""
  const draft = value.draft
  if (value.type === "question") {
    if (!question) return { kind: "invalid", reason: "a question needs a non-empty \"question\" string" }
    if (!QUESTION_CATEGORIES.includes(value.category as QuestionCategory)) {
      return { kind: "invalid", reason: `category must be one of ${QUESTION_CATEGORIES.join(", ")}` }
    }
    return { kind: "question", question: { question, category: value.category as QuestionCategory } }
  }
  if (value.type === "draft") {
    if (typeof draft !== "object" || draft === null || Array.isArray(draft)) {
      return { kind: "invalid", reason: "a draft turn needs a JSON object in \"draft\"" }
    }
    return { kind: "draft", draft: draft as Record<string, unknown>, confidence: value.confidence }
  }
  return { kind: "invalid", reason: 'the reply needs "type": "question" or "type": "draft"' }
}

const CONTAINER_SOURCES = ["parent.description", "parent.acceptanceCriteria", "parent.brief"] as const

function normalized(text: string): string {
  return text.replace(/\r\n?/g, "\n")
}

function parentSources(parent: AutoPlanParent | undefined): Record<(typeof CONTAINER_SOURCES)[number], string> | undefined {
  if (!parent) return undefined
  return {
    "parent.description": normalized(parent.description),
    "parent.acceptanceCriteria": normalized(parent.acceptanceCriteria.join("\n")),
    "parent.brief": normalized(JSON.stringify(parent)),
  }
}

function verifyDirectionCitation(citation: DirectionCitation, verification: AutoPlanVerification & { directions: readonly DirectionsEntry[] }): string | undefined {
  if (typeof citation.path !== "string" || citation.path.trim() === "") return "a direction citation needs a file path"
  if (typeof citation.quote !== "string" || citation.quote.trim() === "") return "a direction citation needs a non-empty quote"
  const wanted = citation.path.trim()
  const entry = verification.directions.find((candidate) => {
    const display = directionsDisplayPath(candidate.path, verification.projectDir)
    return wanted === display || path.resolve(verification.projectDir, wanted) === path.resolve(candidate.path)
  })
  if (!entry) return `direction file "${wanted}" is not one of the plan's loaded directions`
  if (!normalized(entry.content).includes(citation.quote.trim())) {
    return `the quote is not present in direction file "${wanted}"`
  }
  return undefined
}

type CodeRootVerdict = { ok: true } | { skip: true } | { ok: false; reason: string }

function verifyCodeCitationInRoot(citation: CodeCitation, relative: string, rootPath: string): CodeRootVerdict {
  let realRoot: string
  try {
    realRoot = realpathSync.native(rootPath)
  } catch {
    return { skip: true }
  }
  let realFile: string
  try {
    realFile = realpathSync.native(path.join(realRoot, relative))
  } catch {
    return { skip: true }
  }
  const withinRoot = path.relative(realRoot, realFile)
  if (withinRoot.startsWith("..") || path.isAbsolute(withinRoot)) {
    return { ok: false, reason: `the code citation "${relative}" resolves outside its repository` }
  }
  let isFile: boolean
  try {
    isFile = statSync(realFile).isFile()
  } catch {
    return { ok: false, reason: `the code citation "${relative}" cannot be read` }
  }
  if (!isFile) return { ok: false, reason: `the code citation "${relative}" is not a regular file` }
  let content: string
  try {
    content = readFileSync(realFile, "utf8")
  } catch {
    return { ok: false, reason: `the code citation "${relative}" cannot be read` }
  }
  const lines = normalized(content).split("\n")
  if (citation.endLine > lines.length) {
    return { ok: false, reason: `line range ${citation.startLine}-${citation.endLine} exceeds ${relative} (${lines.length} lines)` }
  }
  const range = lines.slice(citation.startLine - 1, citation.endLine).join("\n")
  if (!range.includes(citation.excerpt.trim())) {
    return { ok: false, reason: `the excerpt is not in ${relative}:${citation.startLine}-${citation.endLine}` }
  }
  return { ok: true }
}

function verifyCodeCitation(citation: CodeCitation, verification: AutoPlanVerification): string | undefined {
  if (typeof citation.path !== "string" || citation.path.trim() === "") return "a code citation needs a repository-relative path"
  if (typeof citation.excerpt !== "string" || citation.excerpt.trim() === "") return "a code citation needs a non-empty excerpt"
  if (!Number.isInteger(citation.startLine) || !Number.isInteger(citation.endLine) || citation.startLine < 1 || citation.endLine < citation.startLine) {
    return "a code citation needs a valid line range (startLine >= 1, endLine >= startLine)"
  }
  const relative = citation.path.trim().replaceAll("\\", "/")
  if (path.isAbsolute(relative) || relative.split("/").includes("..")) return "a code citation path must stay inside its repository"
  const roots = citation.repo !== undefined
    ? verification.repos.filter((repo) => repo.name === citation.repo || path.resolve(repo.path) === path.resolve(String(citation.repo)))
    : verification.repos
  if (roots.length === 0) return `unknown repository "${citation.repo}" for the code citation`
  for (const root of roots) {
    const verdict = verifyCodeCitationInRoot(citation, relative, root.path)
    if ("skip" in verdict) continue
    if (!verdict.ok) return verdict.reason
    return undefined
  }
  return `code file "${relative}" does not exist in the repositories of the plan`
}

function verifyContainerCitation(citation: ContainerCitation, parent: AutoPlanParent | undefined): string | undefined {
  if (typeof citation.path !== "string" || citation.path.trim() === "") return "a container citation needs a path"
  if (typeof citation.quote !== "string" || citation.quote.trim() === "") return "a container citation needs a non-empty quote"
  const sources = parentSources(parent)
  if (!sources) return "there is no parent container indication to cite"
  const key = citation.path.trim()
  if (!Object.hasOwn(sources, key)) return `container path must be one of ${CONTAINER_SOURCES.join(", ")}`
  const source = sources[key as (typeof CONTAINER_SOURCES)[number]]!
  if (!source.includes(citation.quote.trim())) return `the quote is not present in "${citation.path}"`
  return undefined
}

/** Verifies one citation resolves to real text in the named source. */
export function verifyCitation(
  raw: unknown,
  verification: AutoPlanVerification & { directions: readonly DirectionsEntry[]; parent?: AutoPlanParent },
): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "a citation must be a JSON object"
  const citation = raw as Partial<Citation> & Record<string, unknown>
  if (citation.kind === "direction") return verifyDirectionCitation(citation as DirectionCitation, verification)
  if (citation.kind === "code") return verifyCodeCitation(citation as CodeCitation, verification)
  if (citation.kind === "container") return verifyContainerCitation(citation as ContainerCitation, verification.parent)
  return 'citation kind must be "direction", "code" or "container"'
}

export type VerifiedAnswer =
  | { ok: true; value: AutoPlanAnswer }
  | { ok: false; reason: string }

/** Accepts an answerer reply only when reversible, cited, and every citation resolves. */
export function verifyAnswer(
  raw: string,
  verification: AutoPlanVerification & { directions: readonly DirectionsEntry[]; parent?: AutoPlanParent },
): VerifiedAnswer {
  const value = extractJsonObject(raw)
  if (!value) return { ok: false, reason: "the reply is not a JSON object" }
  const answer = typeof value.answer === "string" ? value.answer.trim() : ""
  if (!answer) return { ok: false, reason: 'the answer needs a non-empty "answer" string' }
  const reversibility = value.reversibility
  if (reversibility !== "reversible") {
    return { ok: false, reason: `reversibility must be exactly "reversible", got ${JSON.stringify(reversibility)}` }
  }
  if (!Array.isArray(value.citations) || value.citations.length === 0) {
    return { ok: false, reason: "the answer needs at least one citation" }
  }
  for (const citation of value.citations) {
    const problem = verifyCitation(citation, verification)
    if (problem) return { ok: false, reason: problem }
  }
  return { ok: true, value: { answer, reversibility: "reversible", citations: value.citations as Citation[] } }
}

function protocolQuestioner(): string {
  return [
    "Lead every reply with a short readable block for the human, then put the protocol JSON in one fenced ```json block at the end.",
    "On a question turn the readable block states the question and its category, for example: Question (ordinary): <the question>.",
    "On a draft turn the readable block states the draft title, for example: Draft: <the draft title>.",
    "The fenced json block holds one JSON object, unchanged:",
    '{"type":"question","question":"...","category":"ordinary|contract|data|security|shared-environment|irreversible"}',
    'or {"type":"draft","confidence":95,"draft":{"title":"...","sections":{"Section":"..."},"repos":["."],"mentions":["..."]}}.',
    'Follow the interview-me skill: interview until about 95% confidence before drafting. "confidence" is an integer from 0 to 100, and a draft is accepted only with confidence 95 or higher and at least one recorded exchange; for an already detailed work item ask a restatement or confirmation question first.',
    "A category other than ordinary (contract, data, security, shared-environment, irreversible) stops for the human immediately.",
    "When you write the draft, write every recorded human decision in Context and every open question in Open questions.",
  ].join("\n")
}

function protocolAnswerer(): string {
  return [
    "Lead every reply with a short readable block for the human, then put the protocol JSON in one fenced ```json block at the end.",
    "The readable block echoes the question, states the answer and lists its sources (citations): Question: <the question>, Answer: <the answer>, then Sources: with one line per citation.",
    "The fenced json block holds one JSON object, unchanged:",
    '{"answer":"...","reversibility":"reversible|irreversible|uncertain","citations":[...]}',
    'A citation is {"kind":"direction","path":"...","quote":"..."},',
    '{"kind":"code","repo":"...","path":"src/file.ts","startLine":1,"endLine":2,"excerpt":"..."} or',
    '{"kind":"container","path":"parent.description|parent.acceptanceCriteria","quote":"..."}.',
    'Reversibility must be exactly "reversible": the choice can later be changed without undoing contracts, data, security, a shared environment, or an irreversible action.',
    "Cite at least one real loaded direction, existing code excerpt, or written parent container indication; every citation is verified.",
  ].join("\n")
}

export function questionerPrompt(input: {
  record: AutoPlanRecord
  brief: PlanBrief
  projectDir: string
  /** For a retry: the reason the previous answer was not accepted. */
  rejection?: string
  /** For a draft refused by the confidence/exchange gate: the reason to keep interviewing. */
  draftRefusal?: string
  lastAnswer?: AutoPlanAnswer | { question: string; answer: string }
}): string {
  const { record, brief, projectDir } = input
  return [
    `Auto-plan questioner · ${record.taskId}.`,
    "You are the questioner of an automatic dev-rover plan. Ask one concrete question at a time until the work item is fully specified, then write the final draft.",
    "Follow the interview-me skill for the interview. Ground every question in the loaded directions, the repository code and the parent container's written indications.",
    protocolQuestioner(),
    ...(input.draftRefusal ? [`Your draft was refused: ${input.draftRefusal}. Continue interviewing and reply in this same session with a question, or with a draft again only once the confidence and exchange requirements are met.`] : []),
    ...(input.rejection ? [`Your previous reply was rejected: ${input.rejection}. Reply again in this same session with a valid JSON turn.`] : []),
    ...(input.lastAnswer ? [`Latest answered question: ${JSON.stringify(input.lastAnswer)}`] : []),
    "Context, as data:",
    JSON.stringify({
      taskId: record.taskId,
      projectDir,
      brief,
      directions: record.directions.map((entry) => ({ scope: entry.scope, target: entry.target, path: directionsDisplayPath(entry.path, projectDir), content: entry.content })),
      parent: record.parent,
      decisions: record.decisions,
      openQuestions: record.openQuestions,
      exchanges: record.exchanges,
      cap: record.cap,
    }, null, 2),
  ].join("\n\n")
}

export function answererPrompt(input: {
  record: AutoPlanRecord
  question: string
  projectDir: string
  repos: readonly AutoPlanRepository[]
  rejection?: string
}): string {
  const { record, question, projectDir } = input
  return [
    `Auto-plan answerer · ${record.taskId}.`,
    "You are the answerer of an automatic dev-rover plan. Answer the ordinary question with a reversible decision and at least one verified citation.",
    protocolAnswerer(),
    ...(input.rejection ? [`Your previous answer was rejected: ${input.rejection}. Answer the same question again in this same session with a valid JSON answer.`] : []),
    "Context, as data:",
    JSON.stringify({
      taskId: record.taskId,
      projectDir,
      question,
      directions: record.directions.map((entry) => ({ scope: entry.scope, target: entry.target, path: directionsDisplayPath(entry.path, projectDir), content: entry.content })),
      repos: input.repos,
      parent: record.parent,
      decisions: record.decisions,
      openQuestions: record.openQuestions,
    }, null, 2),
  ].join("\n\n")
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function findSectionKey(sections: Record<string, unknown>, title: string): string | undefined {
  const wanted = title.trim().toLowerCase()
  return Object.keys(sections).find((key) => key.trim().toLowerCase() === wanted)
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /\w/.test(char)
}

/** Whether the text appears as a whole phrase, not embedded inside a longer word ("no" vs "cannot"). */
function containsWholeText(content: string, needle: string): boolean {
  const text = needle.trim()
  if (!text) return false
  let from = 0
  for (;;) {
    const index = content.indexOf(text, from)
    if (index === -1) return false
    const before = index > 0 ? content[index - 1] : undefined
    const after = index + text.length < content.length ? content[index + text.length] : undefined
    const leftOk = !isWordChar(before) || !isWordChar(text[0])
    const rightOk = !isWordChar(after) || !isWordChar(text[text.length - 1])
    if (leftOk && rightOk) return true
    from = index + 1
  }
}

function applyDecisions(
  sections: Record<string, unknown>,
  decisions: readonly AutoPlanDecision[],
  format: "markdown" | "html",
): void {
  if (decisions.length === 0) return
  const found = findSectionKey(sections, "Context")
  if (found !== undefined && typeof sections[found] !== "string") return
  const key = found ?? "Context"
  const current = typeof sections[key] === "string" ? sections[key] : ""
  const additions = decisions
    .map((decision) => ({ decision, line: `Human decision — ${decision.question}: ${decision.answer}` }))
    .filter(({ line }) => !containsWholeText(current, line) && !(format === "html" && containsWholeText(current, escapeHtml(line))))
  let content = current
  for (const { line } of additions) {
    const item = format === "html" ? `<p>${escapeHtml(line)}</p>` : `- ${line}`
    const separator = format === "html" ? "\n" : "\n\n"
    content = content.trim() === "" ? item : `${content.trimEnd()}${separator}${item}`
  }
  sections[key] = content
}

function openQuestionItem(question: string, format: "markdown" | "html"): string {
  return format === "html" ? `<ul><li>${escapeHtml(question)}</li></ul>` : `- ${question}`
}

function applyOpenQuestions(
  sections: Record<string, unknown>,
  openQuestions: readonly string[],
  format: "markdown" | "html",
): void {
  if (openQuestions.length === 0) return
  const found = findSectionKey(sections, "Open questions")
  if (found !== undefined && typeof sections[found] !== "string") return
  const key = found ?? "Open questions"
  let content = typeof sections[key] === "string" ? sections[key] : ""
  for (const question of openQuestions) {
    if (containsWholeText(content, question)) continue
    const separator = content.trim() ? "\n" : ""
    content = `${content.trimEnd()}${separator}${openQuestionItem(question, format)}`
  }
  sections[key] = content
}

/**
 * Guarantees the draft records the human's binding decisions in Context and left-open questions in
 * Open questions, without duplicating them when the questioner already wrote them. Non-string
 * section values are passed through untouched so draft validation reports their wrong type.
 */
export function applyRecordedResolutions(
  draft: Record<string, unknown>,
  decisions: readonly AutoPlanDecision[],
  openQuestions: readonly string[],
  format: "markdown" | "html",
): Record<string, unknown> {
  const raw = draft.sections
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return draft
  const sections: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
  applyDecisions(sections, decisions, format)
  applyOpenQuestions(sections, openQuestions, format)
  return { ...draft, sections }
}

export interface AdvanceAutoPlanInput {
  store: AutoPlanStorePort
  taskId: string
  planSessionId: string
  children: AutoPlanChildPort
  verification: AutoPlanVerification
  brief: PlanBrief
  validateDraft: (raw: unknown) => PlanValidation
  input?: AutoPlanToolInput
}

interface DecisionRef {
  question: string
  answer: string
}

interface TurnOutcome {
  result?: AutoPlanToolResult
  lastAnswer?: DecisionRef
}

interface AutoPlanContext {
  input: AdvanceAutoPlanInput
  record: AutoPlanRecord
  log: (entry: AutoPlanLogEntryInput) => Promise<void>
  save: () => Promise<void>
  fail: (message: string) => Promise<AutoPlanToolResult>
  askQuestioner: (prompt: string) => Promise<string>
  askAnswerer: (prompt: string) => Promise<string>
  verification: AutoPlanVerification & { directions: readonly DirectionsEntry[]; parent?: AutoPlanParent }
}

function contextLog(
  store: AutoPlanStorePort,
  taskId: string,
  planSessionId: string,
): (entry: AutoPlanLogEntryInput) => Promise<void> {
  return async (entry) => {
    await store.appendAutoPlanLog(taskId, planSessionId, { ...entry, at: new Date().toISOString() } as AutoPlanLogEntry)
  }
}

function createContext(input: AdvanceAutoPlanInput, record: AutoPlanRecord): AutoPlanContext {
  const { store, taskId, planSessionId, children } = input
  const log = contextLog(store, taskId, planSessionId)
  const save = async () => {
    record.updatedAt = new Date().toISOString()
    await store.saveAutoPlan(record)
  }
  const fail = async (message: string): Promise<AutoPlanToolResult> => {
    record.status = "failed"
    record.error = message
    await log({ type: "error", message })
    await save()
    return { status: "error", error: message }
  }
  const askQuestioner = async (prompt: string): Promise<string> => {
    try {
      return await children.askQuestioner(prompt)
    } catch (error) {
      if (error instanceof AutoPlanInterruptedError) throw error
      throw new AutoPlanError(`the questioner session failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const askAnswerer = async (prompt: string): Promise<string> => {
    try {
      return await children.askAnswerer(prompt)
    } catch (error) {
      if (error instanceof AutoPlanInterruptedError) throw error
      throw new AutoPlanError(`the answerer session failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    input,
    record,
    log,
    save,
    fail,
    askQuestioner,
    askAnswerer,
    verification: {
      projectDir: input.verification.projectDir,
      repos: input.verification.repos,
      directions: record.directions,
      parent: record.parent,
    },
  }
}

async function loadAdvanceRecord(
  store: AutoPlanStorePort,
  taskId: string,
  planSessionId: string,
): Promise<AutoPlanRecord> {
  const record = await store.loadAutoPlan(taskId, planSessionId)
  if (!record) throw new AutoPlanError(`no automatic plan is in progress for ${taskId} in this session`)
  return record
}

function readyResult(record: AutoPlanRecord): AutoPlanToolResult | undefined {
  if (record.status === "draft-ready" && record.draft) return { status: "draft", draft: record.draft }
  if (record.status === "failed") return { status: "error", error: record.error ?? "the automatic plan failed" }
  if (record.status === "stopped") return { status: "stopped", message: record.error ?? "the automatic plan was stopped" }
  return undefined
}

async function resolveCapPending(
  ctx: AutoPlanContext,
  question: string,
  toolInput: AutoPlanToolInput,
): Promise<TurnOutcome> {
  const answer = toolInput.answer?.trim() ?? ""
  if (!answer) return { result: pendingResult(ctx.record) }
  await ctx.log({ type: "human-answer", question, answer })
  if (/^(continue|yes|y)\b/i.test(answer)) {
    ctx.record.cap += AUTO_PLAN_EXCHANGE_BLOCK
    ctx.record.pending = undefined
    await ctx.save()
    return {}
  }
  const message = `Automatic planning stopped at ${ctx.record.exchanges} exchanges on the human's request.`
  ctx.record.status = "stopped"
  ctx.record.error = message
  await ctx.log({ type: "stopped", message })
  await ctx.save()
  return { result: { status: "stopped", message } }
}

async function resolveOpenPending(ctx: AutoPlanContext, question: string): Promise<TurnOutcome> {
  await ctx.log({ type: "human-open", question })
  ctx.record.openQuestions.push(question)
  ctx.record.pending = undefined
  ctx.record.exchanges++
  await ctx.save()
  return {}
}

async function resolveAnswerPending(
  ctx: AutoPlanContext,
  question: string,
  toolInput: AutoPlanToolInput,
): Promise<TurnOutcome> {
  const answer = toolInput.answer?.trim() ?? ""
  if (!answer) return { result: pendingResult(ctx.record) }
  await ctx.log({ type: "human-answer", question, answer })
  ctx.record.decisions.push({ question, answer })
  ctx.record.pending = undefined
  ctx.record.exchanges++
  await ctx.save()
  return { lastAnswer: { question, answer } }
}

async function resolvePending(ctx: AutoPlanContext): Promise<TurnOutcome> {
  const pending = ctx.record.pending
  if (!pending) return {}
  const toolInput = ctx.input.input ?? {}
  if (pending.reason === "cap") return resolveCapPending(ctx, pending.question, toolInput)
  if (toolInput.leaveOpen === true) return resolveOpenPending(ctx, pending.question)
  return resolveAnswerPending(ctx, pending.question, toolInput)
}

async function requestCapContinuation(ctx: AutoPlanContext): Promise<AutoPlanToolResult> {
  const question = `Reached ${ctx.record.cap} exchanges. Continue with another block of ${AUTO_PLAN_EXCHANGE_BLOCK} or stop?`
  ctx.record.pending = { question, reason: "cap" }
  await ctx.log({ type: "human-question", question, reason: "cap" })
  await ctx.save()
  return pendingResult(ctx.record)
}

async function nextQuestionerTurn(
  ctx: AutoPlanContext,
  lastAnswer: DecisionRef | undefined,
  draftRefusal?: string,
): Promise<Exclude<QuestionerTurn, { kind: "invalid" }>> {
  let rejection: string | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await ctx.askQuestioner(questionerPrompt({
      record: ctx.record, brief: ctx.input.brief, projectDir: ctx.verification.projectDir,
      ...(draftRefusal ? { draftRefusal } : {}),
      ...(rejection ? { rejection } : {}),
      ...(lastAnswer ? { lastAnswer } : {}),
    }))
    const turn = parseQuestionerTurn(reply)
    if (turn.kind !== "invalid") return turn
    rejection = turn.reason
    if (attempt === 1) throw new AutoPlanError(`the questioner produced malformed output twice: ${turn.reason}`)
  }
  throw new AutoPlanError("the questioner produced no valid turn")
}

/** The protocol requirements a draft turn must satisfy before validation: confidence >= 95 and one recorded exchange. */
function draftGateProblems(record: AutoPlanRecord, confidence: unknown): string[] {
  const problems: string[] = []
  if (confidence === undefined) {
    problems.push('a draft turn needs "confidence": an integer from 0 to 100')
  } else if (typeof confidence !== "number" || !Number.isInteger(confidence) || confidence < 0 || confidence > 100) {
    problems.push(`"confidence" must be an integer from 0 to 100, got ${JSON.stringify(confidence)}`)
  } else if (confidence < 95) {
    problems.push(`"confidence" ${confidence} is below the 95 required to draft: keep interviewing`)
  }
  if (record.exchanges < 1) {
    problems.push("a draft needs at least one recorded exchange before it can be accepted: ask a question and record its answer first")
  }
  return problems
}

async function askCorrectedDraft(
  ctx: AutoPlanContext,
  problems: string[],
): Promise<Extract<QuestionerTurn, { kind: "draft" }>> {
  const prompt = [
    questionerPrompt({ record: ctx.record, brief: ctx.input.brief, projectDir: ctx.verification.projectDir }),
    `The final draft was rejected with these problems: ${problems.join("; ")}.`,
    "Fix exactly these problems and reply with the full corrected draft JSON object.",
  ].join("\n\n")
  let retryReason: string | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await ctx.askQuestioner(prompt)
    const retried = parseQuestionerTurn(reply)
    if (retried.kind === "draft") return retried
    retryReason = retried.kind === "invalid" ? retried.reason : "the reply was not a draft"
    if (attempt === 1) throw new AutoPlanError(`the questioner produced malformed output twice: ${retryReason}`)
  }
  throw new AutoPlanError("the questioner produced no valid corrected draft")
}

async function acceptDraft(ctx: AutoPlanContext, draft: PlanDraft): Promise<AutoPlanToolResult> {
  ctx.record.status = "draft-ready"
  ctx.record.draft = draft
  await ctx.log({ type: "draft", draft })
  await ctx.save()
  return { status: "draft", draft }
}

type CompleteDraftOutcome =
  | { kind: "result"; result: AutoPlanToolResult }
  | { kind: "refused"; reason: string }

async function completeDraft(ctx: AutoPlanContext, draft: Record<string, unknown>): Promise<CompleteDraftOutcome> {
  const candidate = applyRecordedResolutions(
    draft, ctx.record.decisions, ctx.record.openQuestions,
    ctx.input.brief.descriptionFormat,
  )
  const validation = ctx.input.validateDraft(candidate)
  if (validation.ok) return { kind: "result", result: await acceptDraft(ctx, validation.plan.draft) }
  await ctx.log({ type: "draft-rejected", problems: validation.problems, attempt: 1 })
  const corrected = await askCorrectedDraft(ctx, validation.problems)
  const gateProblems = draftGateProblems(ctx.record, corrected.confidence)
  if (gateProblems.length > 0) return { kind: "refused", reason: gateProblems.join("; ") }
  const fixed = applyRecordedResolutions(
    corrected.draft, ctx.record.decisions, ctx.record.openQuestions, ctx.input.brief.descriptionFormat,
  )
  const second = ctx.input.validateDraft(fixed)
  if (!second.ok) {
    await ctx.log({ type: "draft-rejected", problems: second.problems, attempt: 2 })
    return { kind: "result", result: await ctx.fail(`the draft is still invalid after one retry: ${second.problems.join("; ")}`) }
  }
  return { kind: "result", result: await acceptDraft(ctx, second.plan.draft) }
}

async function collectVerifiedAnswer(
  ctx: AutoPlanContext,
  question: string,
): Promise<{ accepted?: AutoPlanAnswer; rejection?: string }> {
  let rejection: string | undefined
  for (let attempt = 1; attempt <= 2; attempt++) {
    const reply = await ctx.askAnswerer(answererPrompt({
      record: ctx.record, question, projectDir: ctx.verification.projectDir,
      repos: ctx.verification.repos,
      ...(rejection ? { rejection } : {}),
    }))
    const verified = verifyAnswer(reply, ctx.verification)
    if (verified.ok) return { accepted: verified.value }
    rejection = verified.reason
    await ctx.log({ type: "answer-rejected", question, attempt, reason: verified.reason })
  }
  return { rejection }
}

async function answerOrdinaryQuestion(ctx: AutoPlanContext, question: string): Promise<TurnOutcome> {
  const { accepted, rejection } = await collectVerifiedAnswer(ctx, question)
  if (!accepted) {
    const detail = `The automatic answer was rejected: ${rejection}`
    ctx.record.pending = { question, reason: "invalid-answer", ...(rejection ? { detail } : {}) }
    await ctx.log({ type: "human-question", question, reason: "invalid-answer", detail: rejection ?? "invalid answer" })
    await ctx.save()
    return { result: pendingResult(ctx.record) }
  }
  await ctx.log({
    type: "answer", question, answer: accepted.answer,
    reversibility: accepted.reversibility, citations: accepted.citations,
  })
  ctx.record.exchanges++
  await ctx.save()
  return { lastAnswer: { question, answer: accepted.answer } }
}

async function handleQuestion(ctx: AutoPlanContext, question: AutoPlanQuestion): Promise<TurnOutcome> {
  const { question: text, category } = question
  await ctx.log({ type: "question", question: text, category })
  if (SENSITIVE_CATEGORIES.has(category)) {
    ctx.record.pending = { question: text, reason: "sensitive", category }
    await ctx.log({ type: "human-question", question: text, reason: "sensitive", category })
    await ctx.save()
    return { result: pendingResult(ctx.record) }
  }
  return answerOrdinaryQuestion(ctx, text)
}

type DraftTurn = Extract<QuestionerTurn, { kind: "draft" }>

type DraftTurnOutcome =
  | { kind: "result"; result: AutoPlanToolResult }
  | { kind: "refused"; reason: string; attempt: number }

async function handleDraftTurn(ctx: AutoPlanContext, turn: DraftTurn, refusedDrafts: number): Promise<DraftTurnOutcome> {
  if (ctx.record.pending) return { kind: "result", result: pendingResult(ctx.record) }
  const gateProblems = draftGateProblems(ctx.record, turn.confidence)
  if (gateProblems.length > 0) return { kind: "refused", reason: gateProblems.join("; "), attempt: refusedDrafts + 1 }
  const completed = await completeDraft(ctx, turn.draft)
  if (completed.kind === "result") return { kind: "result", result: completed.result }
  return { kind: "refused", reason: completed.reason, attempt: refusedDrafts + 1 }
}

function refusedDraftsError(reason: string): AutoPlanError {
  return new AutoPlanError(`the questioner produced two consecutive refused drafts (refused twice with no question in between): ${reason}`)
}

async function driveAutoPlan(
  ctx: AutoPlanContext,
  lastAnswer: DecisionRef | undefined,
): Promise<AutoPlanToolResult> {
  let latestAnswer = lastAnswer
  let refusedDrafts = 0
  let draftRefusal: string | undefined
  for (;;) {
    if (ctx.record.exchanges >= ctx.record.cap) return requestCapContinuation(ctx)

    const turn = await nextQuestionerTurn(ctx, latestAnswer, draftRefusal)
    draftRefusal = undefined
    if (turn.kind === "draft") {
      const outcome = await handleDraftTurn(ctx, turn, refusedDrafts)
      if (outcome.kind === "result") return outcome.result
      await ctx.log({ type: "draft-rejected", problems: [outcome.reason], attempt: outcome.attempt })
      if (outcome.attempt >= 2) throw refusedDraftsError(outcome.reason)
      refusedDrafts = outcome.attempt
      draftRefusal = outcome.reason
      continue
    }

    refusedDrafts = 0
    const outcome = await handleQuestion(ctx, turn.question)
    if (outcome.result) return outcome.result
    latestAnswer = outcome.lastAnswer
  }
}

/**
 * Advances one opted-in plan until it needs the human (one blocking question) or has a validated
 * draft. The same two child sessions are used on every call; persisted state and the ordered log
 * survive pauses and failures.
 */
export async function advanceAutoPlan(input: AdvanceAutoPlanInput): Promise<AutoPlanToolResult> {
  const record = await loadAdvanceRecord(input.store, input.taskId, input.planSessionId)
  const ready = readyResult(record)
  if (ready) return ready

  const ctx = createContext(input, record)
  try {
    let lastAnswer: DecisionRef | undefined
    // A blocking question from an earlier call: resolve it before anything else.
    if (record.pending) {
      const resolved = await resolvePending(ctx)
      if (resolved.result) return resolved.result
      lastAnswer = resolved.lastAnswer
    }
    return await driveAutoPlan(ctx, lastAnswer)
  } catch (error) {
    if (error instanceof AutoPlanInterruptedError) {
      await ctx.fail(error.message)
      throw error
    }
    if (error instanceof AutoPlanError) return ctx.fail(error.message)
    throw error
  }
}

function pendingResult(record: AutoPlanRecord): AutoPlanToolResult {
  const pending = record.pending!
  return {
    status: "question",
    question: pending.question,
    reason: pending.reason,
    ...(pending.category ? { category: pending.category } : {}),
    ...(pending.detail ? { detail: pending.detail } : {}),
  }
}

/**
 * Ends one automatic plan as stopped with its reason and one terminal log entry, when the flow itself
 * did not record the stop (a declined approval gate). A record already stopped or failed keeps its
 * terminal entry.
 */
export async function stopAutoPlanRecord(
  store: AutoPlanStorePort,
  taskId: string,
  planSessionId: string,
  reason: string,
): Promise<void> {
  const record = await store.loadAutoPlan(taskId, planSessionId)
  if (!record || record.status === "stopped" || record.status === "failed") return
  const now = new Date().toISOString()
  record.status = "stopped"
  record.error = reason
  record.updatedAt = now
  await store.saveAutoPlan(record)
  await store.appendAutoPlanLog(taskId, planSessionId, { at: now, type: "stopped", message: reason })
}

/** The opening record of an opted-in plan, before the first exchange. */
export function newAutoPlanRecord(input: {
  taskId: string
  planSessionId: string
  questionerSessionId: string
  answererSessionId: string
  brief: PlanBrief
  directions: DirectionsEntry[]
  parent?: AutoPlanParent
}): AutoPlanRecord {
  const now = new Date().toISOString()
  return {
    version: 1,
    taskId: input.taskId,
    planSessionId: input.planSessionId,
    questionerSessionId: input.questionerSessionId,
    answererSessionId: input.answererSessionId,
    exchanges: 0,
    cap: AUTO_PLAN_EXCHANGE_BLOCK,
    decisions: [],
    openQuestions: [],
    status: "active",
    brief: input.brief,
    directions: input.directions,
    ...(input.parent ? { parent: input.parent } : {}),
    startedAt: now,
    updatedAt: now,
  }
}
