import type { ForgePort, GatePort, MergeMethod, PullRecord, StorePort, VerdictAction, VerdictRecord } from "./types.ts"
import { ForgePartialVerdictError } from "./types.ts"

/** The actions a forge may declare, in the presentation order the engine preserves. */
export const VERDICT_ACTIONS: readonly VerdictAction[] = ["approve", "request-changes", "comment", "merge", "close"]

/** The merge methods a project may choose from, `merge` (a merge commit) by default. */
export const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"]

/** The warning the confirmation shows when the record holds no review of the confirmed head. */
export const NO_REVIEW_WARNING = "no review on this head"

const ACTION_LABEL: Record<VerdictAction, string> = {
  approve: "approve",
  "request-changes": "request changes",
  comment: "comment",
  merge: "merge",
  close: "close",
}

const ACTION_DESCRIPTION: Record<VerdictAction, string> = {
  approve: "Approve the pull request without asking for changes.",
  "request-changes": "Ask for changes; the text is required.",
  comment: "Leave a comment on the conversation; the text is required.",
  merge: "Merge the confirmed head with the project's merge method.",
  close: "Close the pull request without merging it.",
}

/** The human's text is required for these and optional for approve; merge and close take none. */
export function takesText(action: VerdictAction): boolean {
  return action === "approve" || action === "request-changes" || action === "comment"
}

export function requiresText(action: VerdictAction): boolean {
  return action === "request-changes" || action === "comment"
}

/** The gate a verdict asks: merging is one permission, every other verdict another. */
export function gateOf(action: VerdictAction): "merge" | "pr" {
  return action === "merge" ? "merge" : "pr"
}

/** The merge method a project configured, `merge` by default. */
export function mergeMethodOf(options: Record<string, unknown>): MergeMethod {
  const value = options.merge_method ?? "merge"
  if (!MERGE_METHODS.includes(value as MergeMethod)) {
    throw new Error(`forge.options.merge_method must be "merge", "squash" or "rebase", got ${JSON.stringify(value)}`)
  }
  return value as MergeMethod
}

export interface VerdictStepInput {
  state: "open" | "closed"
  merged: boolean
  headSha: string
  /** The verdict the record already holds, when it holds one. */
  verdict?: VerdictRecord
  /** The actions the forge declares. */
  actions: readonly VerdictAction[]
  /** The human asked to decide again, explicitly. */
  decide: boolean
}

export type VerdictStep =
  /** The pull request is merged or closed: there is nothing left to decide. */
  | { kind: "merged" }
  | { kind: "closed" }
  /** The forge declares no verdict action: the record may name one, it cannot be offered. */
  | { kind: "unavailable" }
  /** The verdict already given answers this head: report it, do not ask again. */
  | { kind: "decided"; verdict: VerdictRecord }
  /** The verdict answered an earlier head: report both heads and offer nothing until asked. */
  | { kind: "expired"; verdict: VerdictRecord }
  /** Offer the declared actions. */
  | { kind: "offer"; actions: readonly VerdictAction[] }

/**
 * What the decision stage does on this read. A merged or closed pull request has no actions; a
 * verdict on the confirmed head is reported instead of asking again; one on an earlier head is
 * expired and leaves the actions for an explicit `decide`.
 */
export function verdictStep(input: VerdictStepInput): VerdictStep {
  if (input.merged) return { kind: "merged" }
  if (input.state === "closed") return { kind: "closed" }
  const verdict = input.verdict
  if (verdict && !input.decide) {
    return verdict.headSha === input.headSha ? { kind: "decided", verdict } : { kind: "expired", verdict }
  }
  if (input.actions.length === 0) return { kind: "unavailable" }
  return { kind: "offer", actions: input.actions }
}

/** One question the native form asks the human before a verdict is sent. */
export interface VerdictQuestion {
  key: "action" | "text" | "delivery"
  header: string
  question: string
  required: boolean
  options?: Array<{ label: string; description: string }>
}

/** The action question: exactly the declared actions, in the adapter's order. */
export function actionQuestion(actions: readonly VerdictAction[]): VerdictQuestion {
  return {
    key: "action",
    header: "Verdict",
    question: "Which verdict do you want to give?",
    required: true,
    options: actions.map((action) => ({ label: ACTION_LABEL[action], description: ACTION_DESCRIPTION[action] })),
  }
}

/** The text question, only for the actions that take the human's own words. */
export function textQuestion(action: VerdictAction): VerdictQuestion | undefined {
  if (!takesText(action)) return undefined
  return {
    key: "text",
    header: "Your text",
    question: requiresText(action)
      ? `Write the text to publish with ${ACTION_LABEL[action]}: it is sent as you write it.`
      : "Write the text to publish with the approval, or leave it empty for a bare approval.",
    required: requiresText(action),
  }
}

/**
 * How the text goes out: verbatim first and the default, or refined by the session's own model. The
 * refined text is shown before it is published, so this question never publishes anything.
 */
export function deliveryQuestion(): VerdictQuestion {
  return {
    key: "delivery",
    header: "How it goes out",
    question: "Publish your text as you wrote it, or refine it with AI first?",
    required: true,
    options: [
      { label: "verbatim", description: "Publish the text exactly as you wrote it." },
      { label: "refine with AI", description: "Rewrite it first, in the same language, keeping every fact; you see it before it is published." },
    ],
  }
}

/** The questions the decision asks for one action: text only where the action takes it. */
export function verdictQuestions(actions: readonly VerdictAction[], action: VerdictAction): VerdictQuestion[] {
  const text = textQuestion(action)
  return [actionQuestion(actions), ...(text ? [text, deliveryQuestion()] : [])]
}

/**
 * One refinement pass: the same language, every fact kept and none added. The rewritten text is
 * only a proposal: the caller shows it and asks before publishing it.
 */
export function refinePrompt(text: string): string {
  return [
    "Rewrite the review text below so it reads clearly, without changing what it means.",
    "Keep every fact it states and add no fact, claim or new request.",
    "Write the rewritten text in the same language as the original, even when the surrounding conversation uses another language.",
    "Return only the rewritten text: no preamble, no quotation marks, no explanation.",
    "",
    text,
  ].join("\n")
}

/** The confirmation summary: the pull request, its head, the verdict and the exact text. */
export function verdictSummary(input: {
  number: number
  headSha: string
  action: VerdictAction
  mergeMethod: MergeMethod
  text?: string
  warnNoReview: boolean
}): string {
  const lines = [
    `**Verdict on pull request #${input.number}**`,
    "",
    `- **Action** ${ACTION_LABEL[input.action]}`,
    `- **Head** \`${input.headSha.slice(0, 7)}\``,
    ...(input.action === "merge" ? [`- **Merge method** ${input.mergeMethod}`] : []),
  ]
  if (input.text !== undefined && input.text.length > 0) {
    lines.push("- **Text to publish**", "", fencedText(input.text))
  }
  if (input.warnNoReview) lines.push("", `⚠ ${NO_REVIEW_WARNING}`)
  return lines.join("\n")
}

/** A fenced block whose fence outgrows any backtick run in the text, so the text is published as data. */
export function fencedText(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}

export interface ExecuteVerdictInput {
  forge: ForgePort
  gate: GatePort
  store: StorePort
  /** The record the read left: its number and confirmed head are the ones acted on. */
  record: PullRecord
  action: VerdictAction
  mergeMethod: MergeMethod
  text?: string
  warnNoReview: boolean
  /** The clock, for tests. */
  at: string
}

export type ExecuteVerdictResult =
  | { kind: "refused" }
  | { kind: "failed"; message: string; /** The part a compound verdict applied before it failed. */ applied?: VerdictRecord }
  | { kind: "sent"; record: PullRecord; url?: string }

/**
 * The one confirmation and the one call: a refused gate sends nothing, a failed call reports the
 * forge's own message, and the record is written only after the call succeeds — or, for the part a
 * compound verdict already applied, with that part alone.
 */
export async function executeVerdict(input: ExecuteVerdictInput): Promise<ExecuteVerdictResult> {
  const summary = verdictSummary({
    number: input.record.number,
    headSha: input.record.headSha,
    action: input.action,
    mergeMethod: input.mergeMethod,
    ...(input.text !== undefined ? { text: input.text } : {}),
    warnNoReview: input.warnNoReview,
  })
  const approved = await input.gate.approve({ action: gateOf(input.action), taskId: `#${input.record.number}`, summary })
  if (!approved) return { kind: "refused" }
  let result: { url?: string }
  try {
    result = await input.forge.verdict({
      number: input.record.number,
      action: input.action,
      headSha: input.record.headSha,
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.action === "merge" ? { mergeMethod: input.mergeMethod } : {}),
    })
  } catch (error) {
    // A compound verdict can land in part: an approval stands though the merge it led to did not.
    // Recording it is the truth, and the failed call stays failed: nothing is retried.
    if (error instanceof ForgePartialVerdictError) {
      const applied: VerdictRecord = {
        action: error.applied.action,
        headSha: input.record.headSha,
        at: input.at,
        ...(error.applied.url ? { url: error.applied.url } : {}),
      }
      await input.store.savePull({ ...input.record, verdict: applied })
      return { kind: "failed", message: messageOf(error), applied }
    }
    return { kind: "failed", message: messageOf(error) }
  }
  const verdict: VerdictRecord = {
    action: input.action,
    headSha: input.record.headSha,
    at: input.at,
    ...(result.url ? { url: result.url } : {}),
  }
  const record: PullRecord = { ...input.record, verdict }
  await input.store.savePull(record)
  return { kind: "sent", record, ...(result.url ? { url: result.url } : {}) }
}

/** Whether the record holds a review of this head: only then may the confirmation withhold the warning. */
export function hasReviewOn(record: PullRecord, headSha: string): boolean {
  return record.lastReviewedHead === headSha
}

/** The decision lines of the report: what was decided, what expired, or what may be offered. */
export function verdictLines(step: VerdictStep, input: { number: number; headSha: string }): string[] {
  const short = (sha: string) => `\`${sha.slice(0, 7)}\``
  switch (step.kind) {
    case "merged":
      return ["", "**Verdict** the pull request is merged: nothing left to decide."]
    case "closed":
      return ["", "**Verdict** the pull request is closed: nothing left to decide."]
    case "unavailable":
      return ["", "**Verdict** the configured forge declares no verdict actions."]
    case "decided":
      return ["", `**Verdict** ${ACTION_LABEL[step.verdict.action]} on ${short(step.verdict.headSha)} at ${step.verdict.at}${link(step.verdict.url)} — nothing left.`]
    case "expired":
      return [
        "",
        `**Verdict** ${ACTION_LABEL[step.verdict.action]} on ${short(step.verdict.headSha)} — **expired**: this head is ${short(input.headSha)}.`,
        `A verdict on one content is not a verdict on another. Decide again with \`/dev-rover pr ${input.number} decide\`.`,
      ]
    case "offer":
      return [
        "",
        `**Verdict** ${step.actions.map((action) => ACTION_LABEL[action]).join(" · ")}`,
        "Choose one: the confirmation names the pull request, the head, the action and the exact text.",
      ]
  }
}

function link(url: string | undefined): string {
  return url ? ` · ${url}` : ""
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
