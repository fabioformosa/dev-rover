import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { COMMANDS, commandHelp, type CommandHelp, type HelpFlag } from "../../src/command/catalog.ts"
import { PARAM_NAME, RELEASE_FLAG, RUN_FLAGS } from "../../src/command/flags.ts"
import { parseCommand, SUBCOMMANDS } from "../../src/command/parse.ts"

describe("command catalog", () => {
  it("covers every subcommand the parser accepts", () => {
    for (const name of SUBCOMMANDS) {
      const help = commandHelp(name)
      assert.ok(help, `missing help for /dev-rover ${name}`)
      assert.equal(help.name, name)
    }
  })

  it("describes the commands with their positional arguments", () => {
    const run = commandHelp("run")
    assert.ok(run)
    assert.equal(run.positionals[0]?.label, "<TASK-ID>")
    assert.equal(run.positionals[0]?.required, true)

    const status = commandHelp("status")
    assert.ok(status)
    assert.equal(status.positionals[0]?.required, false)

    const explore = commandHelp("explore")
    assert.ok(explore)
    assert.equal(explore.positionals.length, 2)
    assert.equal(explore.positionals[0]?.required, true)
    assert.equal(explore.positionals[1]?.required, false)
  })

  it("documents directions with no arguments, no flags and as a help topic", () => {
    const directions = commandHelp("directions")
    assert.ok(directions)
    assert.equal(directions.sample, "directions")
    assert.equal(directions.usage, "/dev-rover directions")
    assert.deepEqual(directions.positionals, [])
    assert.deepEqual(directions.flags, [])
    assert.match(directions.summary, /create, ask about, rewrite or delete directions/i)
    const help = commandHelp("help")
    assert.ok(help)
    assert.ok(help.positionals[0]?.values?.some((value) => value.value === "directions"), "directions is a help topic")
  })

  it("documents bot with no arguments and no flags", () => {
    const bot = commandHelp("bot")
    assert.ok(bot)
    assert.equal(bot.sample, "bot")
    assert.equal(bot.usage, "/dev-rover bot")
    assert.deepEqual(bot.positionals, [])
    assert.deepEqual(bot.flags, [])
    assert.match(bot.summary, /what is new/i)
  })

  it("offers bot as a help topic", () => {
    const help = commandHelp("help")
    assert.ok(help)
    assert.ok(help.positionals[0]?.values?.some((value) => value.value === "bot"), "bot is a help topic")
  })

  it("documents pr with a required pull request, an optional decide, the publish selection and no flags", () => {
    const pr = commandHelp("pr")
    assert.ok(pr)
    assert.equal(pr.usage, "/dev-rover pr <number|url> [decide]  ·  /dev-rover pr <number|url> publish [<selection>]")
    assert.equal(pr.positionals.length, 3)
    assert.equal(pr.positionals[0]?.label, "<number|url>")
    assert.equal(pr.positionals[0]?.required, true)
    assert.equal(pr.positionals[1]?.label, "[decide]")
    assert.equal(pr.positionals[1]?.required, false)
    assert.equal(pr.positionals[2]?.label, "[publish <selection>]")
    assert.equal(pr.positionals[2]?.required, false)
    assert.deepEqual(pr.flags, [])
    const help = commandHelp("help")
    assert.ok(help)
    assert.ok(help.positionals[0]?.values?.some((value) => value.value === "pr"), "pr is a help topic")
  })

  it("lists the run flags with the parser's config paths", () => {
    const run = commandHelp("run")
    assert.ok(run)
    const flags = new Map(run.flags.map((flag) => [flag.name, flag]))
    for (const [name, definition] of Object.entries(RUN_FLAGS)) {
      const flag = flags.get(name)
      assert.ok(flag, `missing help for run flag ${name}`)
      assert.equal(flag.configPath, definition.path)
    }
    assert.ok(flags.has(`${RELEASE_FLAG}<name>`))
    assert.ok(flags.has("--yes"))
  })

  it("offers resume the run parameters, without the launch-only flags", () => {
    const run = commandHelp("run")
    const resume = commandHelp("resume")
    assert.ok(run)
    assert.ok(resume)
    const launchOnly = new Set([`${RELEASE_FLAG}<name>`, "--yes"])
    assert.deepEqual(
      resume.flags.map((flag) => flag.name),
      run.flags.map((flag) => flag.name).filter((name) => !launchOnly.has(name)),
    )
    assert.ok(resume.flags.every((flag) => flag.configPath === undefined), "resume must not claim a configuration value")
    assert.match(resume.usage, /\[flags\]/)
  })

  it("publishes accepted values for the enumerated flags", () => {
    const run = commandHelp("run")
    assert.ok(run)
    const drive = run.flags.find((flag) => flag.name === "--drive-mode")
    assert.deepEqual(drive?.values?.map((value) => value.value), ["manual", "eco", "cruise", "expedition"])
    assert.equal(drive?.values?.[1]?.description, "Router picks the lightest adequate model (default).")

    const turns = run.flags.find((flag) => flag.name === "--max-dev-turns")
    assert.equal(turns?.format, "Integer 1–10.")
  })

  it("describes the release parameter name rule instead of a fixed name list", () => {
    const run = commandHelp("run")
    assert.ok(run)
    const release = run.flags.find((flag) => flag.kind === "release")
    assert.ok(release)
    assert.equal(release.name, "--release.<name>")
    assert.match(release.description, /release logic/)
    assert.match(PARAM_NAME.source, /\[a-z0-9\]/)
  })

  it("maps every catalog name to a command the parser recognises", () => {
    for (const help of COMMANDS) {
      assert.doesNotThrow(() => parseCommand(help.sample), `sample for ${help.name} does not parse`)
      assert.equal(parseCommand(help.sample).kind, help.name, `sample for ${help.name} parses as another command`)
    }
  })
})

/** A draft that uses one documented flag with a value its kind accepts. */
function flagDraft(help: CommandHelp, flag: HelpFlag): string {
  if (!flag.takesValue) return `${help.sample} ${flag.name}`
  if (flag.kind === "release") return `${help.sample} ${RELEASE_FLAG}kind snapshot`
  let fallback = "a-path"
  if (flag.kind === "integer") fallback = "3"
  else if (flag.kind === "list") fallback = "code"
  const value = flag.values?.[0]?.value ?? fallback
  return `${help.sample} ${flag.name} ${value}`
}

/** Drafts for the commands that require at least one positional, and the same command without it. */
const REQUIRED_POSITIONALS: Record<string, { complete: string; incomplete: string }> = {
  explore: { complete: "explore ABC-1", incomplete: "explore" },
  plan: { complete: "plan ABC-1", incomplete: "plan" },
  run: { complete: "run ABC-1", incomplete: "run" },
  resume: { complete: "resume ABC-1", incomplete: "resume" },
  stop: { complete: "stop ABC-1", incomplete: "stop" },
  pr: { complete: "pr 7", incomplete: "pr" },
}

/** Drafts for the commands with an optional positional: one omitting it, one using it. */
const OPTIONAL_POSITIONALS: Record<string, { without: string; with: string }> = {
  capture: { without: "capture", with: "capture Export invoices as CSV" },
  explore: { without: "explore new", with: "explore new an idea" },
  status: { without: "status", with: "status ABC-1" },
  pr: { without: "pr 7", with: "pr 7 decide" },
  setup: { without: "setup", with: "setup chat" },
  config: { without: "config", with: "config run.review_gate" },
  help: { without: "help", with: "help run" },
}

describe("catalog and parser agree", () => {
  it("builds a draft the parser accepts for every documented flag", () => {
    for (const help of COMMANDS) {
      for (const flag of help.flags) {
        const draft = flagDraft(help, flag)
        assert.doesNotThrow(() => parseCommand(draft), `${help.name} ${flag.name}: ${draft}`)
        assert.equal(parseCommand(draft).kind, help.name, `${help.name} ${flag.name}`)
      }
    }
  })

  it("rejects a flag for every command documented as flagless", () => {
    // Capture's text is free-form: a flag-looking word is part of the description, not a flag.
    for (const help of COMMANDS.filter((entry) => entry.flags.length === 0 && entry.name !== "capture")) {
      assert.throws(() => parseCommand(`${help.sample} --unknown`), `${help.name} should reject an unknown flag`)
    }
  })

  it("requires exactly the positionals documented as required", () => {
    const documented = COMMANDS.filter((help) => help.positionals.some((positional) => positional.required)).map((help) => help.name)
    assert.deepEqual(Object.keys(REQUIRED_POSITIONALS).toSorted((a, b) => a.localeCompare(b)), documented.toSorted((a, b) => a.localeCompare(b)))

    for (const [name, drafts] of Object.entries(REQUIRED_POSITIONALS)) {
      assert.equal(parseCommand(drafts.complete).kind, name)
      assert.throws(() => parseCommand(drafts.incomplete), `${name} should reject a missing required positional`)
    }
  })

  it("accepts the commands with an optional positional both with and without it", () => {
    const documented = COMMANDS.filter((help) => help.positionals.some((positional) => !positional.required)).map((help) => help.name)
    assert.deepEqual(Object.keys(OPTIONAL_POSITIONALS).toSorted((a, b) => a.localeCompare(b)), documented.toSorted((a, b) => a.localeCompare(b)))

    for (const [name, drafts] of Object.entries(OPTIONAL_POSITIONALS)) {
      assert.equal(parseCommand(drafts.without).kind, name)
      assert.equal(parseCommand(drafts.with).kind, name)
    }
  })

  it("documents setup's chat, cancel and answer slots as the parser accepts them", () => {
    assert.deepEqual(parseCommand("setup chat"), { kind: "setup", mode: "chat" })
    assert.deepEqual(parseCommand("setup cancel"), { kind: "setup", mode: "cancel" })
    assert.deepEqual(parseCommand("setup answer npm run check"), { kind: "setup-answer", answer: "npm run check" })
  })

  it("documents init's --repo flag as the parser accepts it", () => {
    assert.deepEqual(parseCommand("init --repo ./repo"), { kind: "init", repo: "./repo" })
    assert.deepEqual(parseCommand("init --repo=./repo"), { kind: "init", repo: "./repo" })
  })
})
