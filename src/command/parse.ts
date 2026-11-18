import type { ConfigOverride } from "../config/index.ts"

export type Command =
  | { kind: "run"; task: string; overrides: ConfigOverride[]; yes: boolean }
  | { kind: "resume"; task: string }
  | { kind: "status"; task?: string }
  | { kind: "stop"; task: string }
  | { kind: "init"; repo?: string }
  | { kind: "doctor" }
  | { kind: "config"; key?: string }
  | { kind: "help"; topic?: string }

export class CommandError extends Error {
  constructor(message: string) {
    super(`${message}\n\n${USAGE}`)
    this.name = "CommandError"
  }
}

export const RESERVED = ["resume", "status", "stop", "init", "doctor", "config", "help"] as const

const USAGE = `Usage:
  /dev-rover <TASK-ID> [flags]       start a run
  /dev-rover resume <TASK-ID>        resume a stopped run
  /dev-rover status [<TASK-ID>]      show the status board
  /dev-rover stop <TASK-ID>          stop a run cleanly
  /dev-rover init [--repo <path>]    configure the project or one repository
  /dev-rover doctor                  check configuration and integrations
  /dev-rover config [<key>]          show the effective configuration and its sources
  /dev-rover help [<topic>]          help`

type FlagKind = "string" | "integer" | "list"

/** Run flags: kebab-case policy keys. Values are validated by the config schema, like any other layer. */
const RUN_FLAGS: Record<string, { path: string; kind: FlagKind }> = {
  "--drive": { path: "policy.drive", kind: "string" },
  "--human-review-point": { path: "policy.human_review_point", kind: "string" },
  "--review-gate": { path: "policy.review_gate", kind: "string" },
  "--reviewers": { path: "policy.reviewers", kind: "list" },
  "--max-dev-turns": { path: "policy.max_dev_turns", kind: "integer" },
  "--max-fix-turns": { path: "policy.ci.max_fix_turns", kind: "integer" },
  "--on-red-main": { path: "policy.ci.on_red_main", kind: "string" },
}

export function parseCommand(text: string): Command {
  const words = tokenize(text)
  const [first, ...rest] = words
  if (first === undefined) return { kind: "help" }

  switch (first) {
    case "resume":
    case "stop": {
      const [task, ...extra] = rest
      if (task === undefined || task.startsWith("--")) throw new CommandError(`${first} needs a task id`)
      if (extra.length > 0) {
        throw new CommandError(first === "resume"
          ? "resume takes no flags: the policy of a run is frozen when it starts"
          : `unexpected arguments: ${extra.join(" ")}`)
      }
      return { kind: first, task }
    }
    case "status":
      return optionalArgument(rest, "status", (task) => ({ kind: "status", ...(task ? { task } : {}) }))
    case "config":
      return optionalArgument(rest, "config", (key) => ({ kind: "config", ...(key ? { key } : {}) }))
    case "help":
      return optionalArgument(rest, "help", (topic) => ({ kind: "help", ...(topic ? { topic } : {}) }))
    case "doctor":
      if (rest.length > 0) throw new CommandError(`unexpected arguments: ${rest.join(" ")}`)
      return { kind: "doctor" }
    case "init":
      return parseInit(rest)
    default:
      return parseRun(words)
  }
}

function parseRun(words: string[]): Command {
  let task: string | undefined
  let yes = false
  const overrides: ConfigOverride[] = []
  const seen = new Set<string>()

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (!word.startsWith("--")) {
      if (task !== undefined) throw new CommandError(`a run works on one task: got "${task}" and "${word}"`)
      task = word
      continue
    }
    const [name, inline] = splitFlag(word)
    if (seen.has(name)) throw new CommandError(`${name} given more than once`)
    seen.add(name)
    if (name === "--yes") {
      if (inline !== undefined) throw new CommandError("--yes takes no value")
      yes = true
      continue
    }
    const flag = RUN_FLAGS[name]
    if (!flag) throw new CommandError(`unknown flag ${name}; known flags: ${[...Object.keys(RUN_FLAGS), "--yes"].join(", ")}`)
    let raw = inline
    if (raw === undefined) {
      const next = words[i + 1]
      if (next === undefined || next.startsWith("--")) throw new CommandError(`${name} needs a value`)
      raw = next
      i++
    }
    overrides.push({ path: flag.path, value: convert(name, flag.kind, raw), source: `flag ${name}` })
  }
  if (task === undefined) throw new CommandError("missing task id")
  return { kind: "run", task, overrides, yes }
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
