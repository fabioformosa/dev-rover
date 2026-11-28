import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { COMMANDS, commandHelp } from "../../src/command/catalog.ts"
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
    }
  })
})
