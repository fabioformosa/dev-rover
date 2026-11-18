import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CommandError, parseCommand } from "../../src/command/parse.ts"

describe("parseCommand — run", () => {
  it("treats a non-reserved first word as a task id", () => {
    assert.deepEqual(parseCommand("ABC-12"), { kind: "run", task: "ABC-12", overrides: [], yes: false })
  })

  it("turns policy flags into config overrides labelled with the flag", () => {
    const command = parseCommand("ABC-12 --drive=eco --human-review-point never --review-gate=all")

    assert.deepEqual(command, {
      kind: "run",
      task: "ABC-12",
      yes: false,
      overrides: [
        { path: "policy.drive", value: "eco", source: "flag --drive" },
        { path: "policy.human_review_point", value: "never", source: "flag --human-review-point" },
        { path: "policy.review_gate", value: "all", source: "flag --review-gate" },
      ],
    })
  })

  it("parses integer flags as numbers", () => {
    const command = parseCommand("ABC-12 --max-dev-turns=2 --max-fix-turns 1")

    assert.equal(command.kind, "run")
    assert.deepEqual(command.kind === "run" && command.overrides, [
      { path: "policy.max_dev_turns", value: 2, source: "flag --max-dev-turns" },
      { path: "policy.ci.max_fix_turns", value: 1, source: "flag --max-fix-turns" },
    ])
  })

  it("parses the reviewer list, with none meaning no independent reviewer", () => {
    const some = parseCommand("ABC-12 --reviewers=security,test")
    const none = parseCommand("ABC-12 --reviewers=none")

    assert.deepEqual(some.kind === "run" && some.overrides[0]?.value, ["security", "test"])
    assert.deepEqual(none.kind === "run" && none.overrides[0]?.value, [])
  })

  it("accepts --yes to skip the launch confirmation", () => {
    const command = parseCommand("ABC-12 --yes")

    assert.equal(command.kind === "run" && command.yes, true)
  })

  it("accepts a local-md task path as id", () => {
    assert.equal(parseCommand("tasks/export-csv.md").kind, "run")
  })

  it("rejects an unknown flag and lists the known ones", () => {
    assert.throws(() => parseCommand("ABC-12 --turbo"), (error: unknown) => {
      assert.ok(error instanceof CommandError)
      assert.match(error.message, /--turbo/)
      assert.match(error.message, /--drive/)
      return true
    })
  })

  it("rejects a flag without value", () => {
    assert.throws(() => parseCommand("ABC-12 --drive"), /--drive needs a value/)
  })

  it("rejects a non-integer turn count", () => {
    assert.throws(() => parseCommand("ABC-12 --max-dev-turns=many"), /--max-dev-turns.*integer/)
  })

  it("rejects the same flag twice", () => {
    assert.throws(() => parseCommand("ABC-12 --drive=eco --drive=cruise"), /--drive.*more than once/)
  })

  it("rejects a second task id", () => {
    assert.throws(() => parseCommand("ABC-12 ABC-13"), /one task/)
  })
})

describe("parseCommand — subcommands", () => {
  it("shows help without arguments", () => {
    assert.deepEqual(parseCommand(""), { kind: "help" })
    assert.deepEqual(parseCommand("   "), { kind: "help" })
  })

  it("parses resume with its task", () => {
    assert.deepEqual(parseCommand("resume ABC-12"), { kind: "resume", task: "ABC-12" })
  })

  it("requires a task for resume and stop", () => {
    assert.throws(() => parseCommand("resume"), /resume needs a task id/)
    assert.throws(() => parseCommand("stop"), /stop needs a task id/)
  })

  it("does not accept policy flags on resume, because the run policy is frozen", () => {
    assert.throws(() => parseCommand("resume ABC-12 --drive=eco"), /frozen/)
  })

  it("parses status with or without a task", () => {
    assert.deepEqual(parseCommand("status"), { kind: "status" })
    assert.deepEqual(parseCommand("status ABC-12"), { kind: "status", task: "ABC-12" })
  })

  it("parses stop", () => {
    assert.deepEqual(parseCommand("stop ABC-12"), { kind: "stop", task: "ABC-12" })
  })

  it("parses init for the project or for one repository", () => {
    assert.deepEqual(parseCommand("init"), { kind: "init" })
    assert.deepEqual(parseCommand("init --repo ../billing"), { kind: "init", repo: "../billing" })
  })

  it("parses doctor, config and help", () => {
    assert.deepEqual(parseCommand("doctor"), { kind: "doctor" })
    assert.deepEqual(parseCommand("config policy.drive"), { kind: "config", key: "policy.drive" })
    assert.deepEqual(parseCommand("help resume"), { kind: "help", topic: "resume" })
  })

  it("keeps quoted values together", () => {
    assert.deepEqual(parseCommand(`init --repo "C:/my repos/billing"`), { kind: "init", repo: "C:/my repos/billing" })
  })
})
