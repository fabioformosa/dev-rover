import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CommandError, parseCommand, USAGE } from "../../src/command/parse.ts"

it("captures the supplied text without interpreting quotes or flags", () => {
  assert.deepEqual(parseCommand('capture Add "CSV export" with --headers'), { kind: "capture", description: 'Add "CSV export" with --headers' })
})

it("parses a capture without a description: the agent reads the session", () => {
  assert.deepEqual(parseCommand("capture"), { kind: "capture" })
  assert.deepEqual(parseCommand("capture   "), { kind: "capture" })
})

it("shows the description of capture as optional", () => {
  assert.match(USAGE, /\/dev-rover capture \[<description>\]/)
})

it("parses bot without arguments and rejects any argument or flag", () => {
  assert.deepEqual(parseCommand("bot"), { kind: "bot" })
  assert.throws(() => parseCommand("bot now"), /bot takes no arguments/)
  assert.throws(() => parseCommand("bot --verbose"), /bot takes no arguments/)
})

it("lists bot in the usage text", () => {
  assert.match(USAGE, /\/dev-rover bot\s+chat about dev-rover and what is new/)
})

it("accepts setup without arguments and supports chat answers and cancellation", () => {
  assert.deepEqual(parseCommand("setup"), { kind: "setup" })
  assert.deepEqual(parseCommand("setup chat"), { kind: "setup", mode: "chat" })
  assert.deepEqual(parseCommand("setup cancel"), { kind: "setup", mode: "cancel" })
  assert.deepEqual(parseCommand("setup answer #2"), { kind: "setup-answer", answer: "#2" })
  assert.deepEqual(parseCommand('setup answer npm run "with args"'), { kind: "setup-answer", answer: 'npm run "with args"' })
  assert.throws(() => parseCommand("setup --repo app"), /unexpected setup arguments/)
})

describe("parseCommand — run", () => {
  it("takes the task id after run", () => {
    assert.deepEqual(parseCommand("run ABC-12"), { kind: "run", task: "ABC-12", overrides: [], yes: false })
  })

  it("does not guess the phase from a bare task id", () => {
    assert.throws(() => parseCommand("ABC-12"), (error: unknown) => {
      assert.ok(error instanceof CommandError)
      assert.match(error.message, /\/dev-rover plan ABC-12/)
      assert.match(error.message, /\/dev-rover run ABC-12/)
      return true
    })
  })

  it("requires a task id", () => {
    assert.throws(() => parseCommand("run"), /run needs a task id/)
    assert.throws(() => parseCommand("run --yes"), /run needs a task id/)
  })

  it("accepts a subcommand name as task id, since the subcommand comes first", () => {
    assert.deepEqual(parseCommand("run status"), { kind: "run", task: "status", overrides: [], yes: false })
  })

  it("turns flags into config overrides labelled with the flag", () => {
    const command = parseCommand("run ABC-12 --drive-mode=eco --human-review-point never --review-gate=all")

    assert.deepEqual(command, {
      kind: "run",
      task: "ABC-12",
      yes: false,
      overrides: [
        { path: "drive_mode.default", value: "eco", source: "flag --drive-mode" },
        { path: "run.human_review_point", value: "never", source: "flag --human-review-point" },
        { path: "run.review_gate", value: "all", source: "flag --review-gate" },
      ],
    })
  })

  it("parses integer flags as numbers", () => {
    const command = parseCommand("run ABC-12 --max-dev-turns=2 --max-fix-turns 1 --max-check-fixes=0")

    assert.equal(command.kind, "run")
    assert.deepEqual(command.kind === "run" && command.overrides, [
      { path: "run.max_dev_turns", value: 2, source: "flag --max-dev-turns" },
      { path: "run.ci.max_fix_turns", value: 1, source: "flag --max-fix-turns" },
      { path: "run.max_check_fixes", value: 0, source: "flag --max-check-fixes" },
    ])
  })

  it("turns the turn limits into run settings", () => {
    const command = parseCommand("run ABC-12 --turn-idle-timeout 5m --turn-ceiling=2h")

    assert.equal(command.kind, "run")
    assert.deepEqual(command.kind === "run" && command.overrides, [
      { path: "run.turn_idle_timeout", value: "5m", source: "flag --turn-idle-timeout" },
      { path: "run.turn_ceiling", value: "2h", source: "flag --turn-ceiling" },
    ])
  })

  it("turns --local-checks into run.local_checks", () => {
    const command = parseCommand("run ABC-12 --local-checks=off")

    assert.deepEqual(command.kind === "run" && command.overrides, [{ path: "run.local_checks", value: "off", source: "flag --local-checks" }])
  })

  it("parses the reviewer list, with none meaning no independent reviewer", () => {
    const some = parseCommand("run ABC-12 --reviewers=security,test")
    const none = parseCommand("run ABC-12 --reviewers=none")

    assert.deepEqual(some.kind === "run" && some.overrides[0]?.value, ["security", "test"])
    assert.deepEqual(none.kind === "run" && none.overrides[0]?.value, [])
  })

  it("accepts --yes to skip the launch confirmation", () => {
    const command = parseCommand("run ABC-12 --yes")

    assert.equal(command.kind === "run" && command.yes, true)
  })

  it("accepts a local-md task path as id", () => {
    assert.equal(parseCommand("run tasks/export-csv.md").kind, "run")
  })

  it("rejects an unknown flag and lists the known ones", () => {
    assert.throws(() => parseCommand("run ABC-12 --turbo"), (error: unknown) => {
      assert.ok(error instanceof CommandError)
      assert.match(error.message, /--turbo/)
      assert.match(error.message, /--drive-mode/)
      return true
    })
  })

  it("rejects a flag without value", () => {
    assert.throws(() => parseCommand("run ABC-12 --drive-mode"), /--drive-mode needs a value/)
  })

  it("knows the drive mode by --drive-mode only", () => {
    assert.throws(() => parseCommand("run ABC-12 --drive=eco"), /unknown flag --drive;/)
  })

  it("rejects a non-integer turn count", () => {
    assert.throws(() => parseCommand("run ABC-12 --max-dev-turns=many"), /--max-dev-turns.*integer/)
  })

  it("rejects the same flag twice", () => {
    assert.throws(() => parseCommand("run ABC-12 --drive-mode=eco --drive-mode=cruise"), /--drive-mode.*more than once/)
  })

  it("rejects a second task id", () => {
    assert.throws(() => parseCommand("run ABC-12 ABC-13"), /one task/)
  })

  it("turns --legs into the legs policy", () => {
    const command = parseCommand("run ABC-12 --legs=nonstop")

    assert.deepEqual(command.kind === "run" && command.overrides, [{ path: "run.legs", value: "nonstop", source: "flag --legs" }])
  })

  it("hands release parameters over as strings, whatever their name", () => {
    const command = parseCommand("run ABC-12 --release.kind=release --release.bump minor")

    assert.deepEqual(command.kind === "run" && command.overrides, [
      { path: "release.params.kind", value: "release", source: "flag --release.kind" },
      { path: "release.params.bump", value: "minor", source: "flag --release.bump" },
    ])
  })

  it("rejects a release parameter without a usable name or value", () => {
    assert.throws(() => parseCommand("run ABC-12 --release.=x"), /release parameter name/)
    assert.throws(() => parseCommand("run ABC-12 --release.a.b=x"), /release parameter name/)
    assert.throws(() => parseCommand("run ABC-12 --release.kind"), /--release\.kind needs a value/)
    assert.throws(() => parseCommand("run ABC-12 --release.kind=a --release.kind=b"), /more than once/)
  })
})

describe("parseCommand — pr", () => {
  it("reads a pull request by number", () => {
    assert.deepEqual(parseCommand("pr 7"), { kind: "pr", number: 7 })
  })

  it("reads the same pull request from its url, with an optional trailing slash", () => {
    const expected = { kind: "pr", number: 7, repository: "acme/app" }
    assert.deepEqual(parseCommand("pr https://github.com/acme/app/pull/7"), expected)
    assert.deepEqual(parseCommand("pr https://github.com/acme/app/pull/7/"), expected)
    assert.deepEqual(parseCommand("pr https://GitHub.com/Acme/App/pull/7"), { kind: "pr", number: 7, repository: "Acme/App" })
  })

  it("reads a Bitbucket Cloud pull request from its url too", () => {
    assert.deepEqual(parseCommand("pr https://bitbucket.org/acme/app/pull-requests/7"), { kind: "pr", number: 7, repository: "acme/app" })
    assert.deepEqual(parseCommand("pr https://bitbucket.org/acme/app/pull-requests/7/"), { kind: "pr", number: 7, repository: "acme/app" })
  })

  it("refuses a bare pr with one line naming both forms", () => {
    assert.throws(() => parseCommand("pr"), (error: unknown) => {
      assert.ok(error instanceof CommandError)
      assert.match(error.message, /\/dev-rover pr <number>/)
      assert.match(error.message, /\/dev-rover pr <the pull request url>/)
      return true
    })
  })

  it("refuses what is neither a number nor a pull request url", () => {
    assert.throws(() => parseCommand("pr seven"), /pr needs/)
    assert.throws(() => parseCommand("pr https://github.com/acme/app"), /pr needs/)
    assert.throws(() => parseCommand("pr https://gitlab.com/acme/app/pull/7"), /pr needs/)
    assert.throws(() => parseCommand("pr https://github.com/acme/app/pull/seven"), /pr needs/)
    assert.throws(() => parseCommand("pr 0"), /pr needs/)
  })

  it("accepts the explicit decide request, on a number or a url", () => {
    assert.deepEqual(parseCommand("pr 7 decide"), { kind: "pr", number: 7, decide: true })
    assert.deepEqual(parseCommand("pr https://github.com/acme/app/pull/7 decide"), { kind: "pr", number: 7, repository: "acme/app", decide: true })
  })

  it("refuses flags and a second argument", () => {
    assert.throws(() => parseCommand("pr 7 --wait"), /pr takes no flags/)
    assert.throws(() => parseCommand("pr 7 8"), /pr takes/)
    assert.throws(() => parseCommand("pr 7 decide 8"), /pr takes/)
  })

  it("reads the answer that approves the texts to publish, verbatim", () => {
    assert.deepEqual(parseCommand("pr 7 publish"), { kind: "pr", number: 7, publish: "" })
    assert.deepEqual(parseCommand("pr 7 publish 1,3"), { kind: "pr", number: 7, publish: "1,3" })
    assert.deepEqual(parseCommand("pr 7 publish summary only"), { kind: "pr", number: 7, publish: "summary only" })
    assert.deepEqual(parseCommand("pr https://github.com/acme/app/pull/7 publish 1"), { kind: "pr", number: 7, repository: "acme/app", publish: "1" })
    assert.deepEqual(
      parseCommand("pr 7 publish 1 2: my own `words` -- and flags\nsecond line"),
      { kind: "pr", number: 7, publish: "1 2: my own `words` -- and flags\nsecond line" },
      "the answer keeps quotes, backticks, flags and line breaks: it is the human's text",
    )
  })

  it("refuses decide and publish together", () => {
    assert.throws(() => parseCommand("pr 7 decide publish 1"), /pr takes/)
  })

  it("reads the corrected split of the development turn", () => {
    assert.deepEqual(parseCommand("pr 7 address"), { kind: "pr", number: 7, address: "" })
    assert.deepEqual(parseCommand("pr 7 address answer only 2"), { kind: "pr", number: 7, address: "answer only 2" })
    assert.deepEqual(parseCommand("pr https://github.com/acme/app/pull/7 address 1: answer only"), {
      kind: "pr", number: 7, repository: "acme/app", address: "1: answer only",
    })
  })

  it("lists pr in the usage text", () => {
    assert.match(USAGE, /\/dev-rover pr <number\|url> \[decide\]\s+read a pull request, name its stage, give a verdict/)
    assert.match(USAGE, /\/dev-rover pr <number\|url> publish \[<selection>\]\s+approve and publish the review/)
    assert.match(USAGE, /\/dev-rover pr <number\|url> address \[<selection>\]\s+turn the new comments into a development turn/)
  })
})

describe("parseCommand — explore", () => {
  it("shapes an existing work item", () => {
    assert.deepEqual(parseCommand("explore ABC-12"), { kind: "explore", source: { kind: "work-item", id: "ABC-12" } })
  })

  it("starts from an idea after new, quoted or not", () => {
    assert.deepEqual(parseCommand("explore new Export invoices as CSV"), { kind: "explore", source: { kind: "idea", idea: "Export invoices as CSV" } })
    assert.deepEqual(parseCommand(`explore new "Export invoices as CSV"`), { kind: "explore", source: { kind: "idea", idea: "Export invoices as CSV" } })
  })

  it("starts from an idea to be told in the interview when none is given", () => {
    assert.deepEqual(parseCommand("explore new"), { kind: "explore", source: { kind: "idea" } })
  })

  it("requires a task id or new, and points to new when free text follows", () => {
    assert.throws(() => parseCommand("explore"), /explore needs a task id, or "new"/)
    assert.throws(() => parseCommand("explore Export invoices as CSV"), /explore new <idea>/)
  })

  it("takes no flags", () => {
    assert.throws(() => parseCommand("explore new --yes"), /explore takes no flags/)
  })
})

describe("parseCommand — plan", () => {
  it("refines one existing work item", () => {
    assert.deepEqual(parseCommand("plan ABC-12"), { kind: "plan", task: "ABC-12" })
  })

  it("requires a task id", () => {
    assert.throws(() => parseCommand("plan"), /plan needs a task id/)
  })

  it("sends ideas to explore", () => {
    assert.throws(() => parseCommand("plan new Export invoices"), /\/dev-rover explore new <idea>/)
    assert.throws(() => parseCommand("plan Export invoices as CSV"), /\/dev-rover explore new <idea>/)
  })

  it("takes no flags other than --auto", () => {
    assert.throws(() => parseCommand("plan ABC-12 --drive-mode=eco"), /plan takes no flags/)
    assert.throws(() => parseCommand("plan ABC-12 --auto --drive-mode=eco"), /plan takes no flags/)
  })

  it("accepts the opt-in automatic mode on plan only", () => {
    assert.deepEqual(parseCommand("plan ABC-12 --auto"), { kind: "plan", task: "ABC-12", auto: true })
    assert.throws(() => parseCommand("plan ABC-12 --auto --auto"), /more than once/)
    assert.throws(() => parseCommand("run ABC-12 --auto"), /unknown flag --auto/)
    assert.throws(() => parseCommand("explore ABC-12 --auto"), /explore takes no flags/)
  })
})

describe("parseCommand — directions", () => {
  it("opens the guided directions conversation without arguments", () => {
    assert.deepEqual(parseCommand("directions"), { kind: "directions" })
  })

  it("takes no arguments and no flags", () => {
    assert.throws(() => parseCommand("directions project"), /directions takes no arguments/)
    assert.throws(() => parseCommand("directions --edit"), /directions takes no flags/)
  })

  it("lists directions in the usage text", () => {
    assert.match(USAGE, /\/dev-rover directions\s+explain, list, create, ask about, rewrite or delete directions/)
  })
})

describe("parseCommand — subcommands", () => {
  it("shows help without arguments", () => {
    assert.deepEqual(parseCommand(""), { kind: "help" })
    assert.deepEqual(parseCommand("   "), { kind: "help" })
  })

  it("parses resume with its task", () => {
    assert.deepEqual(parseCommand("resume ABC-12"), { kind: "resume", task: "ABC-12", overrides: [] })
  })

  it("requires a task for resume and stop", () => {
    assert.throws(() => parseCommand("resume"), /resume needs a task id/)
    assert.throws(() => parseCommand("stop"), /stop needs a task id/)
  })

  it("sets the run parameters again on resume", () => {
    assert.deepEqual(parseCommand("resume ABC-12 --drive-mode=cruise --max-dev-turns 2 --reviewers=none"), {
      kind: "resume",
      task: "ABC-12",
      overrides: [
        { path: "drive_mode.default", value: "cruise", source: "flag --drive-mode" },
        { path: "run.max_dev_turns", value: 2, source: "flag --max-dev-turns" },
        { path: "run.reviewers", value: [], source: "flag --reviewers" },
      ],
    })
  })

  it("keeps a resume out of the release plan and out of the launch confirmation", () => {
    assert.throws(() => parseCommand("resume ABC-12 --release.kind=release"), /cannot change on resume/)
    assert.throws(() => parseCommand("resume ABC-12 --yes"), /resume takes no --yes/)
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
    assert.deepEqual(parseCommand("config drive_mode"), { kind: "config", key: "drive_mode" })
    assert.deepEqual(parseCommand("help resume"), { kind: "help", topic: "resume" })
  })

  it("keeps quoted values together", () => {
    assert.deepEqual(parseCommand(`init --repo "C:/my repos/billing"`), { kind: "init", repo: "C:/my repos/billing" })
  })
})
