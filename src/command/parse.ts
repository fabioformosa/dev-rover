import type { ConfigOverride } from "../config/index.ts"
import { PARAM_NAME, RELEASE_FLAG, RUN_FLAGS, type FlagKind } from "./flags.ts"

export type Command =
  | { kind: "capture"; description?: string }
  | { kind: "explore"; source: { kind: "work-item"; id: string } | { kind: "idea"; idea?: string } }
  | { kind: "plan"; task: string; auto?: true }
  | { kind: "directions" }
  | { kind: "run"; task: string; overrides: ConfigOverride[]; yes: boolean }
  | { kind: "resume"; task: string; overrides: ConfigOverride[] }
  | { kind: "status"; task?: string }
  | { kind: "stop"; task: string }
  | { kind: "pr"; number: number; repository?: string; decide?: true; publish?: string; reply?: string; address?: string }
  | { kind: "init"; repo?: string }
  | { kind: "setup"; mode?: "chat" | "cancel" }
  | { kind: "setup-answer"; answer: string }
  | { kind: "doctor" }
  | { kind: "config"; key?: string }
  | { kind: "bot" }
  | { kind: "help"; topic?: string }

export class CommandError extends Error {
  constructor(message: string) {
    super(`${message}\n\n${USAGE}`)
    this.name = "CommandError"
  }
}

export const SUBCOMMANDS = ["capture", "explore", "plan", "directions", "run", "resume", "status", "stop", "pr", "setup", "init", "doctor", "config", "bot", "help"] as const

export const USAGE = `Usage:
  /dev-rover capture [<description>]  quickly record one work item
  /dev-rover explore new [<idea>]       shape an idea into work items (or drop it)
  /dev-rover explore <TASK-ID>          shape a work item too large for one run
  /dev-rover plan <TASK-ID> [--auto]    refine one work item until a run can develop it
  /dev-rover directions                 explain, list, create, ask about, rewrite or delete directions
  /dev-rover run <TASK-ID> [flags]      develop a planned work item
  /dev-rover resume <TASK-ID> [flags]   resume a stopped run, from any machine
  /dev-rover status [<TASK-ID>]         show the status board
  /dev-rover stop <TASK-ID>             stop a run cleanly
  /dev-rover pr <number|url> [decide]   read a pull request, name its stage, give a verdict
  /dev-rover pr <number|url> publish [<selection>]
                                        approve and publish the review of the live head
  /dev-rover pr <number|url> reply [<selection>]
                                        answer the new comments, or dismiss them
  /dev-rover pr <number|url> address [<selection>]
                                        turn the new comments into a development turn
  /dev-rover setup                      create or revise configuration interactively
  /dev-rover setup chat                 repeat the current setup question in chat
  /dev-rover setup answer <value>       answer the current chat question (#1, #2, … to select)
  /dev-rover setup cancel               discard the open draft
  /dev-rover init [--repo <path>]       generate starter configuration without questions
  /dev-rover doctor                     check configuration and integrations
  /dev-rover config [<key>]             show the effective configuration and its sources
  /dev-rover bot                        chat about dev-rover and what is new
  /dev-rover help [<topic>]             help

Without a description, capture records what this conversation has raised.
Explore, plan, run and bot each need a session of their own.`

export function parseCommand(text: string): Command {
  const words = tokenize(text)
  const [first, ...rest] = words
  if (first === undefined) return { kind: "help" }

  switch (first) {
    case "capture":
      return parseCapture(text)
    case "explore":
      return parseExplore(rest)
    case "plan":
      return parsePlan(rest)
    case "directions":
      return parseDirections(rest)
    case "run":
      return parseRun(rest)
    case "resume":
      return parseResume(rest)
    case "stop":
      return parseStop(rest)
    case "status":
      return optionalArgument(rest, "status", (task) => ({ kind: "status", ...(task ? { task } : {}) }))
    case "pr":
      return parsePr(text)
    case "config":
      return optionalArgument(rest, "config", (key) => ({ kind: "config", ...(key ? { key } : {}) }))
    case "help":
      return optionalArgument(rest, "help", (topic) => ({ kind: "help", ...(topic ? { topic } : {}) }))
    case "setup":
      return parseSetup(text, rest)
    case "doctor":
      return parseDoctor(rest)
    case "init":
      return parseInit(rest)
    case "bot":
      return parseBot(rest)
    default:
      throw unknownSubcommand(first)
  }
}

function parseCapture(text: string): Command {
  const description = text.replace(/^\s*capture(?:\s+|$)/, "").trim()
  return { kind: "capture", ...(description ? { description } : {}) }
}

function parsePlan(rest: string[]): Command {
  const [task, ...extra] = rest
  if (task === undefined || task.startsWith("--")) throw new CommandError("plan needs a task id")
  if (task === "new") throw new CommandError("an idea starts with /dev-rover explore new <idea>; plan refines a work item that exists")
  let auto = false
  const others: string[] = []
  for (const word of extra) {
    if (word === "--auto") {
      if (auto) throw new CommandError("--auto given more than once")
      auto = true
      continue
    }
    if (word.startsWith("--")) throw new CommandError("plan takes no flags other than --auto")
    others.push(word)
  }
  if (others.length > 0) {
    throw new CommandError(`a plan works on one work item: got "${task}" and "${others.join(" ")}"; to start from an idea, /dev-rover explore new <idea>`)
  }
  return { kind: "plan", task, ...(auto ? { auto: true as const } : {}) }
}

function parseDirections(rest: string[]): Command {
  if (rest.some((word) => word.startsWith("--"))) throw new CommandError("directions takes no flags")
  if (rest.length > 0) throw new CommandError(`directions takes no arguments: ${rest.join(" ")}`)
  return { kind: "directions" }
}

function parseStop(rest: string[]): Command {
  const [task, ...extra] = rest
  if (task === undefined || task.startsWith("--")) throw new CommandError("stop needs a task id")
  if (extra.length > 0) throw new CommandError(`unexpected arguments: ${extra.join(" ")}`)
  return { kind: "stop", task }
}

/** `https://github.com/<owner>/<repo>/pull/<number>`, or the Bitbucket Cloud form, with an optional trailing slash. */
const PULL_URL = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+)\/pull\/(\d+)\/?$/i
/** `https://bitbucket.org/<workspace>/<repo>/pull-requests/<number>`, with an optional trailing slash. */
const BITBUCKET_PULL_URL = /^https:\/\/bitbucket\.org\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pull-requests\/(\d+)\/?$/i

/**
 * One pull request every invocation names: its number, or its url when the human pastes one. An
 * optional `decide` asks for the verdict actions again after a head that moved past a verdict; an
 * optional `publish` followed by the answer approves the texts and publishes the review; an optional
 * `reply` followed by the answer approves the replies to the new comments; an optional `address`
 * followed by the corrected split turns the new comments into a development turn. The answer is the
 * rest of the line, verbatim: it is the human's own text.
 */
function parsePr(text: string): Command {
  const both = "/dev-rover pr <number> or /dev-rover pr <the pull request url>"
  const body = text.replace(/^\s*pr(?:\s+|$)/, "")
  const target = /^\S+/.exec(body)?.[0]
  if (target === undefined) throw new CommandError(`pr needs a pull request: ${both}`)
  const { number, repository } = prTarget(target, both)
  const rest = body.slice(target.length).trim()
  const base = { kind: "pr" as const, number, ...(repository ? { repository } : {}) }
  if (rest.length === 0) return base
  if (rest === "decide") return { ...base, decide: true }
  if (rest === "publish") return { ...base, publish: "" }
  if (/^publish(?:\s|$)/.test(rest)) return { ...base, publish: rest.replace(/^publish\s*/, "") }
  if (rest === "reply") return { ...base, reply: "" }
  if (/^reply(?:\s|$)/.test(rest)) return { ...base, reply: rest.replace(/^reply\s*/, "") }
  if (rest === "address") return { ...base, address: "" }
  if (/^address(?:\s|$)/.test(rest)) return { ...base, address: rest.replace(/^address\s*/, "") }
  if (rest.startsWith("--")) throw new CommandError(`pr takes no flags: ${both}`)
  throw new CommandError(`pr takes one pull request, the word decide, publish, reply or address followed by your answer, not "${rest}": ${both}`)
}

/** The number and, from a url, the repository a pull request target names. */
function prTarget(target: string, both: string): { number: number; repository?: string } {
  for (const pattern of [PULL_URL, BITBUCKET_PULL_URL]) {
    const url = pattern.exec(target)
    if (!url) continue
    const number = Number(url[3])
    if (!Number.isSafeInteger(number) || number < 1) throw new CommandError(`pr needs a pull request number greater than zero: ${both}`)
    return { number, repository: `${url[1]}/${url[2]}` }
  }
  if (/^\d+$/.test(target)) {
    const number = Number(target)
    if (Number.isSafeInteger(number) && number > 0) return { number }
  }
  throw new CommandError(`pr needs a pull request number or the url of a GitHub or Bitbucket pull request: ${both}`)
}

function parseDoctor(rest: string[]): Command {
  if (rest.length > 0) throw new CommandError(`unexpected arguments: ${rest.join(" ")}`)
  return { kind: "doctor" }
}

function parseBot(rest: string[]): Command {
  if (rest.length > 0) throw new CommandError(`bot takes no arguments: ${rest.join(" ")}`)
  return { kind: "bot" }
}

function unknownSubcommand(first: string): CommandError {
  return first.startsWith("--")
    ? new CommandError(`start with a subcommand, e.g. /dev-rover run <TASK-ID> ${first}`)
    : new CommandError(`unknown subcommand "${first}": to plan it, /dev-rover plan ${first}; to develop it, /dev-rover run ${first}; to start from an idea, /dev-rover explore new <idea>`)
}

function parseSetup(text: string, rest: string[]): Command {
  const answer = /^\s*setup\s+answer\s+(\S[\s\S]*)$/.exec(text)
  if (answer?.[1]?.trim()) return { kind: "setup-answer", answer: answer[1].trim() }
  if (rest.length === 0) return { kind: "setup" }
  if (rest.length === 1 && (rest[0] === "chat" || rest[0] === "cancel")) return { kind: "setup", mode: rest[0] }
  throw new CommandError(`unexpected setup arguments: ${rest.join(" ")}`)
}

function parseExplore(rest: string[]): Command {
  const [first, ...more] = rest
  if (first === undefined) throw new CommandError("explore needs a task id, or \"new\" followed by the idea")
  if (rest.some((word) => word.startsWith("--"))) throw new CommandError("explore takes no flags")
  if (first === "new") {
    const idea = more.join(" ").trim()
    return { kind: "explore", source: { kind: "idea", ...(idea ? { idea } : {}) } }
  }
  if (more.length > 0) {
    throw new CommandError(`explore takes one work item: got "${first}" and "${more.join(" ")}"; to start from an idea, /dev-rover explore new <idea>`)
  }
  return { kind: "explore", source: { kind: "work-item", id: first } }
}

function parseRun(words: string[]): Command {
  return { kind: "run", ...parseTaskFlags(words, "run") }
}

/** A resume keeps the run settings frozen at the launch, except the ones its flags set again. */
function parseResume(words: string[]): Command {
  const { task, overrides } = parseTaskFlags(words, "resume")
  return { kind: "resume", task, overrides }
}

/** A task id and its flags, for `run` or `resume`. */
function parseTaskFlags(words: string[], kind: "run" | "resume"): { task: string; overrides: ConfigOverride[]; yes: boolean } {
  const state: TaskFlagsState = { overrides: [], yes: false }
  const seen = new Set<string>()

  let i = 0
  while (i < words.length) {
    const word = words[i]!
    if (!word.startsWith("--")) {
      if (state.task !== undefined) throw new CommandError(`a ${kind} works on one task: got "${state.task}" and "${word}"`)
      state.task = word
      i++
      continue
    }
    const [name, inline] = splitFlag(word)
    if (seen.has(name)) throw new CommandError(`${name} given more than once`)
    seen.add(name)
    i = applyTaskFlag(state, words, i, name, inline, kind) + 1
  }
  if (state.task === undefined) throw new CommandError(`${kind} needs a task id`)
  return { task: state.task, overrides: state.overrides, yes: state.yes }
}

interface TaskFlagsState {
  task?: string
  overrides: ConfigOverride[]
  yes: boolean
}

/** Applies one flag, returning the index of its last word: the value, when it takes one. */
function applyTaskFlag(state: TaskFlagsState, words: string[], index: number, name: string, inline: string | undefined, kind: "run" | "resume"): number {
  if (name === "--yes") {
    if (inline !== undefined) throw new CommandError("--yes takes no value")
    if (kind === "resume") throw new CommandError("resume takes no --yes: it asks nothing before it goes on")
    state.yes = true
    return index
  }
  if (name.startsWith(RELEASE_FLAG) && kind === "resume") {
    throw new CommandError(`${name} cannot change on resume: release parameters belong to the plan the run started with`)
  }
  if (name.startsWith(RELEASE_FLAG)) {
    const param = name.slice(RELEASE_FLAG.length)
    if (!PARAM_NAME.test(param)) throw new CommandError(`${name}: a release parameter name uses lowercase letters, digits, dashes and underscores`)
    const value = takeValue(words, index, name, inline)
    state.overrides.push({ path: `release.params.${param}`, value: value.text, source: `flag ${name}` })
    return value.index
  }
  const flag = RUN_FLAGS[name]
  if (!flag) throw new CommandError(`unknown flag ${name}; known flags: ${knownFlags()}`)
  const value = takeValue(words, index, name, inline)
  state.overrides.push({ path: flag.path, value: convert(name, flag.kind, value.text), source: `flag ${name}` })
  return value.index
}

/** The flag's value, inline or in the word after it, and the index that word was read from. */
function takeValue(words: string[], index: number, name: string, inline: string | undefined): { text: string; index: number } {
  if (inline !== undefined) return { text: inline, index }
  const next = words[index + 1]
  if (next === undefined || next.startsWith("--")) throw new CommandError(`${name} needs a value`)
  return { text: next, index: index + 1 }
}

function knownFlags(): string {
  return [...Object.keys(RUN_FLAGS), `${RELEASE_FLAG}<name>`, "--yes"].join(", ")
}

function parseInit(rest: string[]): Command {
  if (rest.length === 0) return { kind: "init" }
  const [name, inline] = splitFlag(rest[0]!)
  if (name !== "--repo") throw new CommandError(`unexpected arguments: ${rest.join(" ")}`)
  const repo = inline ?? rest[1]
  const extra = inline === undefined ? rest.slice(2) : rest.slice(1)
  if (repo === undefined || repo.startsWith("--")) throw new CommandError("--repo needs a path")
  if (extra.length > 0) throw new CommandError(`unexpected arguments: ${extra.join(" ")}`)
  return { kind: "init", repo }
}

function optionalArgument<T>(rest: string[], name: string, build: (value: string | undefined) => T): T {
  if (rest.length > 1 || rest[0]?.startsWith("--")) throw new CommandError(`${name} takes at most one argument`)
  return build(rest[0])
}

function convert(name: string, kind: FlagKind, raw: string): unknown {
  if (kind === "integer") {
    if (!/^-?\d+$/.test(raw)) throw new CommandError(`${name} must be an integer, got "${raw}"`)
    return Number(raw)
  }
  if (kind === "list") return raw === "none" ? [] : raw.split(",").map((item) => item.trim()).filter(Boolean)
  return raw
}

function splitFlag(word: string): [string, string | undefined] {
  const equals = word.indexOf("=")
  return equals === -1 ? [word, undefined] : [word.slice(0, equals), word.slice(equals + 1)]
}

/** Splits on whitespace, keeping "double" or 'single' quoted sections together. */
function tokenize(text: string): string[] {
  const words: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const match of text.matchAll(pattern)) words.push(match[1] ?? match[2] ?? match[3]!)
  return words
}
