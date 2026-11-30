import { PARAM_NAME, RELEASE_FLAG, RUN_FLAGS } from "./flags.ts"
import { parseCommand, SUBCOMMANDS } from "./parse.ts"

export interface DraftToken {
  /** The token without its quotes. */
  value: string
  /** Offset of the token in the draft, quotes included. */
  start: number
  /** Offset after the token in the draft. */
  end: number
}

export interface DraftCommand {
  /** Offset where `/dev-rover` starts. */
  start: number
  /** Offset after the command's line. */
  end: number
  /** The command as it is shown, without trailing whitespace. */
  text: string
  /** The token after `/dev-rover`, if any. */
  subcommand: string | undefined
  /** Every token of the command, starting with `/dev-rover`. */
  tokens: readonly DraftToken[]
}

export type EditResult = { ok: true; text: string } | { ok: false; reason: string }

export interface DraftAnalysis {
  command?: DraftCommand
  /** Flags written in the draft, with the value when one follows. */
  explicitFlags: readonly { name: string; value?: string }[]
  /** Why the help must not change this draft, when it must not. Help stays readable. */
  restriction?: string
}

const COMMAND = /(^|\s)\/dev-rover(?=\s|$)/g
const NO_VALUE_FLAGS = new Set(["--yes"])

/** The first `/dev-rover` command of a draft, up to the end of its line. */
export function findDevRoverCommand(text: string): DraftCommand | undefined {
  COMMAND.lastIndex = 0
  const match = COMMAND.exec(text)
  if (!match) return undefined
  const start = match.index + match[1]!.length
  const lineEnd = text.indexOf("\n", start)
  const end = lineEnd === -1 ? text.length : lineEnd
  const tokens = tokenizeSpans(text.slice(start, end)).map((token) => ({ ...token, start: token.start + start, end: token.end + start }))
  return {
    start,
    end,
    text: text.slice(start, end).trimEnd(),
    subcommand: tokens[1]?.value,
    tokens,
  }
}

export function analyzeDraft(text: string): DraftAnalysis {
  const command = findDevRoverCommand(text)
  if (!command) return { explicitFlags: [], restriction: "No /dev-rover command found." }

  const explicitFlags: { name: string; value?: string }[] = []
  for (let i = 1; i < command.tokens.length; i++) {
    const token = command.tokens[i]!
    if (!token.value.startsWith("--")) continue
    const [name, inline] = splitFlag(token.value)
    if (inline !== undefined) {
      explicitFlags.push({ name, value: inline })
      continue
    }
    const next = command.tokens[i + 1]
    const hasValue = !NO_VALUE_FLAGS.has(name) && next !== undefined && !next.value.startsWith("--")
    explicitFlags.push(hasValue ? { name, value: next.value } : { name })
    if (hasValue) i++
  }

  const blocked = restriction(text, command)
  return { command, explicitFlags, ...(blocked ? { restriction: blocked } : {}) }
}

/** The reason help may not edit this draft, or undefined when it may. */
export function unsafeReason(text: string): string | undefined {
  return analyzeDraft(text).restriction
}

export function applyFlagValue(text: string, flagName: string, value: string, options: { commandName?: string } = {}): EditResult {
  const analysis = analyzeDraft(text)
  if (analysis.restriction) return { ok: false, reason: analysis.restriction }
  const command = analysis.command!
  if (options.commandName !== undefined && command.subcommand !== options.commandName) {
    return { ok: false, reason: `The draft does not contain a /dev-rover ${options.commandName} command.` }
  }

  const valueless = NO_VALUE_FLAGS.has(flagName)
  if (!valueless && value.trim() === "") return { ok: false, reason: `${flagName} needs a value.` }
  const encoded = valueless ? { ok: true as const, text: "" } : encodeValue(value)
  if (!encoded.ok) return encoded
  const rejected = rejectedValue(flagName, value)
  if (rejected !== undefined) return { ok: false, reason: rejected }
  return replaceFlag(text, command, flagName, valueless, encoded.text)
}

/** Writes the flag's value: replaces it when the flag is there, else appends it to the command's line. */
function replaceFlag(text: string, command: DraftCommand, flagName: string, valueless: boolean, encoded: string): EditResult {
  for (let i = 0; i < command.tokens.length; i++) {
    const token = command.tokens[i]!
    const [name, inline] = splitFlag(token.value)
    if (name !== flagName) continue
    if (valueless) return inline === undefined ? { ok: true, text } : { ok: false, reason: `${flagName} takes no value.` }
    if (inline !== undefined) {
      const start = token.start + flagName.length + 1
      return verifyEdit(splice(text, start, token.end, encoded))
    }
    const next = command.tokens[i + 1]
    if (next !== undefined && !next.value.startsWith("--")) return verifyEdit(splice(text, next.start, next.end, encoded))
    return verifyEdit(splice(text, token.end, token.end, ` ${encoded}`))
  }
  return verifyEdit(appendToLine(text, command.end, valueless ? ` ${flagName}` : ` ${flagName} ${encoded}`))
}

/** The value written in the draft for a positional slot, when it is visible. */
export function explicitPositional(analysis: DraftAnalysis, slot: number): string | undefined {
  const command = analysis.command
  if (!command) return undefined
  if (command.subcommand === "setup" && command.tokens[2]?.value === "answer") {
    if (slot !== 2) return undefined
    const rest = command.tokens.slice(3).map((token) => token.value).join(" ")
    return rest === "" ? undefined : rest
  }
  if (command.subcommand === "explore" && command.tokens[2]?.value === "new" && slot === 1) {
    const rest = command.tokens.slice(3).map((token) => token.value).join(" ")
    return rest === "" ? undefined : rest
  }
  return positionalTokens(command)[slot]?.value
}

export function applyPositionalValue(text: string, slot: number, value: string): EditResult {
  const analysis = analyzeDraft(text)
  if (analysis.restriction) return { ok: false, reason: analysis.restriction }
  const command = analysis.command!
  if (value.trim() === "") return { ok: false, reason: "A value is required." }

  if (command.subcommand === "setup") {
    const setup = applySetupPositional(text, command, slot, value)
    if (setup) return setup
  }

  const encoded = encodeValue(value)
  if (!encoded.ok) return encoded

  if (command.subcommand === "explore") {
    const explore = applyExplorePositional(text, command, slot, encoded.text)
    if (explore) return explore
  }

  const token = positionalTokens(command)[slot]
  if (token) return verifyEdit(splice(text, token.start, token.end, encoded.text))
  return verifyEdit(appendToLine(text, command.end, ` ${encoded.text}`))
}

/**
 * The setup value of a slot: the raw answer after `answer`, or the keyword that turns the setup into
 * its chat mode. Undefined when the slot is not one setup owns, so the generic edit applies.
 */
function applySetupPositional(text: string, command: DraftCommand, slot: number, value: string): EditResult | undefined {
  if (command.tokens[2]?.value === "answer") {
    if (slot !== 2) return { ok: false, reason: "setup answer takes one value after the answer keyword." }
    const answer = setupAnswerValue(value)
    if (!answer.ok) return answer
    const first = command.tokens[3]
    if (first) return verifyEdit(splice(text, first.start, command.end, answer.text))
    return verifyEdit(appendToLine(text, command.end, ` ${answer.text}`))
  }
  if (slot !== 2) return undefined
  const answer = setupAnswerValue(value)
  if (!answer.ok) return answer
  if (command.tokens[2] !== undefined) {
    return { ok: false, reason: "Clear the setup mode first: the answer follows /dev-rover setup answer." }
  }
  return verifyEdit(appendToLine(text, command.end, ` answer ${answer.text}`))
}

/** The idea of an explore command; undefined for any other slot, so the generic edit applies. */
function applyExplorePositional(text: string, command: DraftCommand, slot: number, encoded: string): EditResult | undefined {
  if (slot !== 1) return undefined
  if (command.tokens[2]?.value !== "new") return { ok: false, reason: "An idea follows /dev-rover explore new <idea>." }
  const first = command.tokens[3]
  if (first) return verifyEdit(splice(text, first.start, command.end, encoded))
  return verifyEdit(appendToLine(text, command.end, ` ${encoded}`))
}

export function applyReleaseParamValue(text: string, name: string, value: string): EditResult {
  if (!PARAM_NAME.test(name)) return { ok: false, reason: "A release parameter name uses lowercase letters, digits, dashes and underscores." }
  return applyFlagValue(text, `${RELEASE_FLAG}${name}`, value, { commandName: "run" })
}

function restriction(text: string, command: DraftCommand): string | undefined {
  COMMAND.lastIndex = 0
  let count = 0
  while (COMMAND.exec(text) && count < 2) count++
  if (count > 1) return "The draft contains more than one /dev-rover command; help will not change it."

  if (tokenizeSpans(text).some((token) => token.value.startsWith("@"))) {
    return "The draft contains an @mention. Editing could lose the mention's identity, so help will not change it."
  }

  if (command.subcommand === undefined) return "The draft has no /dev-rover subcommand yet; help will not change it."
  if (!(SUBCOMMANDS as readonly string[]).includes(command.subcommand)) {
    return `Unknown subcommand "${command.subcommand}"; help will not change it.`
  }
  return undefined
}

/** The command's positional tokens, skipping flags and their values. */
function positionalTokens(command: DraftCommand): DraftToken[] {
  const tokens: DraftToken[] = []
  for (let i = 2; i < command.tokens.length; i++) {
    const token = command.tokens[i]!
    if (token.value.startsWith("--")) {
      const [name, inline] = splitFlag(token.value)
      if (inline === undefined && !NO_VALUE_FLAGS.has(name)) i++
      continue
    }
    tokens.push(token)
  }
  return tokens
}

/**
 * The edited draft, but only when its command still parses: help must never report a change that
 * would leave a draft the command cannot run.
 */
function verifyEdit(text: string): EditResult {
  const command = findDevRoverCommand(text)
  if (!command) return { ok: false, reason: "The edit would leave no /dev-rover command in the draft." }
  const body = command.text.slice("/dev-rover".length).trim()
  try {
    parseCommand(body)
    return { ok: true, text }
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n\n")[0]! : "the command would not parse."
    return { ok: false, reason: `That change would make the command invalid: ${message}` }
  }
}

/**
 * The setup answer is the text after `answer`, which the parser keeps verbatim: quotes would become
 * part of the answer the wizard receives, so the value goes in raw. A multi-line answer is refused
 * because it would not stay one command; emptiness is rejected by the caller.
 */
function setupAnswerValue(value: string): { ok: true; text: string } | { ok: false; reason: string } {
  const text = value.trim()
  if (/[\r\n]/.test(text)) return { ok: false, reason: "An answer cannot span more than one line." }
  return { ok: true, text }
}

function encodeValue(value: string): { ok: true; text: string } | { ok: false; reason: string } {
  if (value.includes('"')) return { ok: false, reason: 'A value cannot contain a double quote; use single quotes in the text instead.' }
  if (value.startsWith("--")) return { ok: false, reason: 'A value cannot start with "--", because the command would read it as a flag.' }
  if (/[\r\n]/.test(value)) return { ok: false, reason: "A value cannot span more than one line." }
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, reason: "A value cannot contain control characters." }
  if (/[\s']/.test(value)) return { ok: true, text: `"${value}"` }
  return { ok: true, text: value }
}

/**
 * The reason a value is outside a flag's finite accepted set, when the flag has one. A list value is
 * validated item by item; a single-value flag must match one accepted value exactly.
 */
function rejectedValue(flagName: string, value: string): string | undefined {
  const definition = RUN_FLAGS[flagName]
  if (!definition?.values) return undefined
  const accepted = definition.values.map((entry) => entry.value)
  if (definition.kind === "list") {
    const items = value.split(",").map((item) => item.trim()).filter(Boolean)
    if (items.length === 0) return `${flagName} needs at least one value from: ${accepted.join(", ")}.`
    const unknown = items.find((item) => !accepted.includes(item))
    return unknown === undefined ? undefined : `${flagName} does not accept "${unknown}". Accepted values: ${accepted.join(", ")}.`
  }
  return accepted.includes(value) ? undefined : `${flagName} does not accept "${value}". Accepted values: ${accepted.join(", ")}.`
}

/** Where text may be appended to the command's line: before a trailing CR, never after it. */
function appendPoint(text: string, end: number): number {
  return end > 0 && text[end - 1] === "\r" ? end - 1 : end
}

function appendToLine(text: string, end: number, addition: string): string {
  const at = appendPoint(text, end)
  return splice(text, at, at, addition)
}

function splitFlag(word: string): [string, string | undefined] {
  const equals = word.indexOf("=")
  return equals === -1 ? [word, undefined] : [word.slice(0, equals), word.slice(equals + 1)]
}

function splice(text: string, start: number, end: number, replacement: string): string {
  return `${text.slice(0, start)}${replacement}${text.slice(end)}`
}

function tokenizeSpans(text: string): DraftToken[] {
  const tokens: DraftToken[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const match of text.matchAll(pattern)) {
    const start = match.index
    tokens.push({
      value: match[1] ?? match[2] ?? match[3]!,
      start,
      end: start + match[0].length,
    })
  }
  return tokens
}
