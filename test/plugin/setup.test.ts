import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { it } from "node:test"
import { loadConfig } from "../../src/config/index.ts"
import { CONFIG_SCHEMA } from "../../src/plugin/init.ts"
import { openProject } from "../../src/plugin/project.ts"
import { setup, type SetupQuestion } from "../../src/plugin/setup.ts"
import { tempDir } from "../support/temp.ts"

type Input = Parameters<typeof setup>[0]
type Step = [header: string, answers?: Array<string | undefined>, inspect?: (questions: SetupQuestion[]) => void]
const save = ["Unsaved changes", ["✓ Save and run doctor"]] satisfies Step
const skillsWarning = {
  lines: ["⚠ skills missing: test-driven-development"],
  findings: [{ severity: "warning" as const, area: "skills", action: "Install the recommended skills." }],
}

function fixture(project?: string, local?: string) {
  const root = tempDir("dev-rover-setup-")
  const dir = path.join(root, "project")
  const config = path.join(dir, ".dev-rover", "config.jsonc")
  const override = path.join(dir, ".dev-rover", "config.local.jsonc")
  const ignore = path.join(dir, ".gitignore")
  const userFile = path.join(root, "user", "config.jsonc")
  mkdirSync(dir)
  if (project !== undefined || local !== undefined) mkdirSync(path.dirname(config))
  if (project !== undefined) writeFileSync(config, project)
  if (local !== undefined) writeFileSync(override, local)
  const read = () => readFileSync(config, "utf8")
  const resolve = () => loadConfig({ projectDir: dir, repoDir: dir, userConfigPath: userFile })
  const run = async (steps: Step[], options: Partial<Input> = {}) => {
    let index = 0
    const report = await setup({
      dir, userFile,
      models: [{ providerID: "fake", id: "fast", variants: [] }],
      proposal: { eco: "fake/fast", cruise: "fake/fast", expedition: "fake/fast" },
      onSubstitution: () => {},
      render: (_, value) => JSON.stringify(value),
      redact: (value) => value,
      validate: (draft) => { openProject(dir, draft.options) },
      testTracker: async (draft, id) => (await openProject(dir, draft.options).tracker.fetch(id)).title,
      diagnose: async () => skillsWarning,
      ...options,
      ask: async (questions) => {
        const step = steps[index++]
        assert.ok(step, `unexpected question(s): ${questions.map((q) => q.header).join(", ")}`)
        assert.equal(questions[0]?.header, step[0])
        step[2]?.(questions)
        return step[1]?.map((answer, i) => answer === undefined ? [] : [answer === "Keep current"
          ? questions[i]!.options.find(({ label }) => label.startsWith("Keep current:"))!.label
          : answer])
      },
    })
    assert.equal(index, steps.length)
    return report
  }
  return { dir, config, override, ignore, userFile, read, resolve, run }
}

it("can initialize with defaults and proposes user models without needing init", async () => {
  const fx = fixture()
  writeFileSync(path.join(fx.dir, "package.json"), '{"scripts":{"test":"echo test"}}')
  const report = await fx.run([
    ["dev-rover setup", ["Review and save"]],
    ["Unsaved changes", ["✓ Save and run doctor"], ([preview]) => {
      assert.match(preview!.question, /Create \.dev-rover\/config\.jsonc/)
      assert.match(preview!.question, /drive_mode.eco: "fake\/fast"/)
      assert.equal(existsSync(fx.config), false)
      assert.equal(existsSync(fx.userFile), false)
    }],
  ])
  const { config } = fx.resolve()
  assert.equal(config.drive_mode.eco, "fake/fast")
  assert.equal(config.tracker.options.dir, "tasks")
  assert.deepEqual(config.checks, [{ id: "test", run: "npm test" }])
  assert.doesNotMatch(fx.read(), /"checks"|"main_branch"/)
  assert.ok(fx.read().includes(`"$schema": "${CONFIG_SCHEMA}"`))
  assert.ok(readFileSync(fx.userFile, "utf8").includes(`"$schema": "${CONFIG_SCHEMA}"`))
  assert.match(report, /Doctor/)
  assert.match(report, /What do I do now\?[\s\S]+Install the recommended skills/)
  assert.doesNotMatch(report, /Saved, with problems/)
})

it("puts the recommended full setup first and goes through every section", async () => {
  const fx = fixture()
  await fx.run([
    ["dev-rover setup", ["Full setup: all options (Recommended)"], ([form]) => {
      assert.equal(form!.options[0]?.label, "Full setup: all options (Recommended)")
    }],
    ["tracker adapter", ["Keep current"]],
    ["Markdown directory", ["Keep current"]],
    ["Finished states", ["Keep current"]],
    ["Test tracker (optional)", ["Skip test"]],
    ["Task branch name", ["Keep current"]],
    ["ci adapter", ["Keep current"]],
    ["release adapter", ["Keep current"]],
    ["Human approval", ["Keep current"]],
    ["Default drive mode", ["manual"]],
    ["Explore container template", ["Keep current"]],
    save,
  ])
  assert.equal(fx.resolve().config.drive_mode.default, "manual")
})

it("can fill a missing tracker in an existing project config", async () => {
  const fx = fixture('// Existing team choices\n{"run":{"max_dev_turns":2}}')
  await fx.run([
    ["dev-rover setup", ["Review and save"]],
    save,
  ])
  assert.match(fx.read(), /^\/\/ Existing team choices/)
  assert.equal(fx.resolve().config.tracker.adapter, "local-md")
  assert.equal(fx.resolve().config.run.max_dev_turns, 2)
})

it("migrates the keys of an earlier version first, keeping comments, then goes on with setup", async () => {
  const fx = fixture('// Team rules\n{"tracker":{"adapter":"local-md"},"policy":{"max_dev_turns":2},"limits":{"policy.legs":["halt"]}}', '{"policy":{"review_gate":"all"}}')
  const report = await fx.run([
    ["Migrate configuration", ["Migrate"], ([form]) => {
      assert.match(form!.question, /\.dev-rover\/config\.jsonc uses keys/)
      assert.match(form!.question, /`policy` is now `run`/)
      assert.match(form!.question, /limits on `policy\.\*` keys/)
    }],
    ["Migrate configuration", ["Migrate"], ([form]) => assert.match(form!.question, /config\.local\.jsonc/)],
    ["dev-rover setup", ["Review and save"]],
    save,
  ])
  assert.match(fx.read(), /^\/\/ Team rules\n\{"tracker":\{"adapter":"local-md"\},"run":\{"max_dev_turns":2\},"limits":\{"run\.legs":\["halt"\]\}\}/)
  const { config } = fx.resolve()
  assert.equal(config.run.max_dev_turns, 2)
  assert.equal(config.run.review_gate, "all")
  assert.match(report, /Migrated:\n- \.dev-rover\/config\.jsonc: `policy` is now `run`/)
})

it("changes nothing when the migration is declined", async () => {
  const project = '{"tracker":{"adapter":"local-md"},"policy":{"max_dev_turns":2}}'
  const fx = fixture(project)
  const report = await fx.run([["Migrate configuration", ["✕ Discard draft"]]])
  assert.equal(fx.read(), project)
  assert.match(report, /setup cancelled\.\*\* No files were changed/)
})

it("can revise just the Markdown settings and preserves comments, overrides and unrelated values", async () => {
  const local = '{"tracker":{"options":{"prefix":"MINE"}}}'
  const fx = fixture(`// Shared configuration\n{
  "tracker": {
    "adapter": "local-md",
    "options": {
      // Keep this explanation
      "dir": "tasks",
      "prefix": "TEAM",
    },
  },
  "run": { "review_gate": "all" },
}\n`, local)
  await fx.run([
    ["dev-rover setup", ["Task Tracker"]],
    ["tracker adapter", ["Keep current"]],
    ["Markdown directory", ["notes", "try-to-override"], (questions) => {
      assert.match(questions[0]!.question, /"tasks" \(\.dev-rover\/config\.jsonc\)/)
      assert.match(questions[0]!.question, /one Markdown file per task[\s\S]+Example: docs\/work-items/)
      assert.equal(questions[0]!.options[0]!.label, 'Keep current: "tasks"')
      assert.match(questions[1]!.question, /Managed by \.dev-rover\/config\.local\.jsonc/)
      assert.equal(questions[1]!.options[0]!.label, 'Keep current: "MINE"')
    }],
    ["Finished states", ["Keep current"]],
    ["Test tracker (optional)", ["Skip test"]],
    save,
  ])
  assert.match(fx.read(), /\/\/ Keep this explanation/)
  assert.match(fx.read(), /"prefix": "TEAM"/)
  assert.match(fx.read(), /"review_gate": "all"/)
  assert.equal(readFileSync(fx.override, "utf8"), local)
  assert.deepEqual(fx.resolve().config.tracker.options, { dir: "notes", prefix: "MINE" })
})

it("does not copy a repository override into the project config", async () => {
  const initial = '{"tracker":{"adapter":"local-md"}}'
  const fx = fixture(initial)
  const repo = path.join(fx.dir, ".dev-rover", "repo.jsonc")
  const contents = '{"checks":[{"id":"mine","run":"test-with-repo-settings"}]}'
  writeFileSync(repo, contents)
  writeFileSync(fx.ignore, ".dev-rover/config.local.jsonc\n")
  const report = await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", ["Keep current"]],
    save,
  ])
  assert.match(report, /No configuration changes/)
  assert.equal(fx.read(), initial)
  assert.equal(readFileSync(repo, "utf8"), contents)
})

it("shows and saves the task branch pattern, and never asks for the merge target", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", ["feature/{id}-{slug}"], ([branch]) => {
      assert.equal(branch!.options[0]!.label, 'Keep current: "dev-rover/{id}-{slug}"')
      assert.match(branch!.question, /Example: feature\/\{id\}-\{slug\}/)
    }],
    ["Unsaved changes", ["✓ Save and run doctor"], ([preview]) => assert.match(preview!.question, /vcs\.branch: "feature\/\{id\}-\{slug\}"/)],
  ])
  assert.equal(fx.resolve().config.vcs.branch, "feature/{id}-{slug}")
  assert.doesNotMatch(fx.read(), /main_branch/)
})

it("can select manual GitHub PRs and target-only CI in setup", async () => {
  const fx = fixture(JSON.stringify({
    tracker: { adapter: "local-md" },
    ci: { adapter: "github-actions", options: { owner: "acme", repo: "app", pipelines: ["ci.yml"] } },
  }))
  await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", [undefined, undefined, undefined, "pull-request", undefined, "github"]],
    ["Unsaved changes", ["← Edit another section"]],
    ["dev-rover setup", ["CI"]],
    ["ci adapter", ["Keep current"]],
    ["Workflows to wait for", [undefined, undefined, "Target only"]],
    save,
  ])
  const { config } = fx.resolve()
  assert.equal(config.vcs.merge.mode, "pull-request")
  assert.equal(config.forge.adapter, "github")
  assert.deepEqual(config.run.ci.run_on, ["main"])
})

it("offers GitLab as a pull request forge in setup", async () => {
  const fx = fixture(JSON.stringify({ tracker: { adapter: "local-md" } }))
  await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", [undefined, undefined, "Keep current", "pull-request", undefined, "gitlab"], ([, , , , , forge]) => {
      const choice = forge!.options.find(({ label }) => label === "gitlab")
      assert.ok(choice, forge!.options.map(({ label }) => label).join(", "))
      assert.match(choice.description, /GitLab\.com merge requests through the GitLab MCP server/)
    }],
    ["Unsaved changes", ["✓ Save and run doctor"]],
  ])

  assert.equal(fx.resolve().config.forge.adapter, "gitlab")
})

it("offers both Bitbucket Cloud presets in setup, the official one and the third-party one", async () => {
  const fx = fixture(JSON.stringify({ tracker: { adapter: "local-md" } }))
  await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", [undefined, undefined, "Keep current", "pull-request", undefined, "atlassian-bitbucket"], ([, , , , , forge]) => {
      const labels = forge!.options.map(({ label }) => label)
      assert.ok(labels.includes("atlassian-bitbucket"), labels.join(", "))
      assert.ok(labels.includes("bitbucket-community"), labels.join(", "))
      assert.ok(!labels.includes("bitbucket"), "the old name is not offered")
    }],
    ["Unsaved changes", ["✓ Save and run doctor"]],
  ])

  assert.equal(fx.resolve().config.forge.adapter, "atlassian-bitbucket")
})

it("stores a quoted free-text answer without the quotes", async () => {
  const fx = fixture(JSON.stringify({
    tracker: { adapter: "local-md" },
    ci: { adapter: "github-actions", options: { pipelines: ["ci.yml"] } },
  }))
  await fx.run([
    ["dev-rover setup", ["CI"]],
    ["ci adapter", ["Keep current"]],
    ["Workflows to wait for", [undefined, undefined, undefined, "\"60m\"", "'40m'"]],
    ["Unsaved changes", ["✓ Save and run doctor"], ([preview]) => {
      assert.match(preview!.question, /run\.ci\.queue_timeout: "60m"/)
      assert.match(preview!.question, /run\.ci\.run_timeout: "40m"/)
    }],
  ])
  assert.equal(fx.resolve().config.run.ci.queue_timeout, "60m")
  assert.equal(fx.resolve().config.run.ci.run_timeout, "40m")
  assert.match(fx.read(), /"queue_timeout": "60m"/)
  assert.match(fx.read(), /"run_timeout": "40m"/)
})

it("strips matching typographic quotes from a free-text answer", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", ["“feature/{id}-{slug}”"]],
    ["Unsaved changes", ["✓ Save and run doctor"], ([preview]) => {
      assert.match(preview!.question, /vcs\.branch: "feature\/\{id\}-\{slug\}"/)
    }],
  ])
  assert.equal(fx.resolve().config.vcs.branch, "feature/{id}-{slug}")
  assert.match(fx.read(), /"branch": "feature\/\{id\}-\{slug\}"/)
})

it("reviews and persists a CI change before diagnosing the saved configuration", async () => {
  const fx = fixture(JSON.stringify({
    tracker: { adapter: "local-md" },
    ci: { adapter: "github-actions", options: { owner: "acme", repo: "app", pipelines: ["ci.yml"] } },
  }))
  const report = await fx.run([
    ["dev-rover setup", ["CI"]],
    ["ci adapter", ["none"]],
    ["Unsaved changes", ["✓ Save and run doctor"], ([preview]) => {
      assert.match(preview!.question, /not saved yet/i)
      assert.match(preview!.question, /ci\.adapter: "none"/)
      assert.match(fx.read(), /github-actions/)
    }],
  ], {
    diagnose: async () => {
      assert.equal(JSON.parse(fx.read()).ci.adapter, "none")
      assert.equal(fx.resolve().config.ci.adapter, "none")
      return { lines: ["✓ ci none"], findings: [] }
    },
  })
  assert.match(report, new RegExp(fx.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.match(report, /ci none/)
})

it("derives the checks from the build files instead of writing them into the project", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  const wrapper = process.platform === "win32" ? "gradlew.bat" : "gradlew"
  writeFileSync(path.join(fx.dir, wrapper), "")
  await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", ["Keep current"]],
    save,
  ])
  const { config, sources } = fx.resolve()
  assert.deepEqual(config.checks, [{ id: "gradle-check", run: `${process.platform === "win32" ? "" : "./"}${wrapper} check` }])
  assert.equal(sources.checks, `detected: ${wrapper}`)
  assert.doesNotMatch(fx.read(), /"checks"/)
})

it("migrates project checks: drops the ones the build files state, moves the others to repo.jsonc", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"},"checks":[{"id":"sonar","run":"./gradlew sonar"}],"run":{"max_dev_turns":2}}', '{"checks":[{"id":"test","run":"npm test"}]}')
  writeFileSync(path.join(fx.dir, "package.json"), '{"scripts":{"test":"node --test"}}')
  const repo = path.join(fx.dir, ".dev-rover", "repo.jsonc")
  await fx.run([
    ["Migrate configuration", ["Migrate"], ([form]) => {
      assert.match(form!.question, /`checks` moved to \.dev-rover\/repo\.jsonc/)
      assert.match(form!.question, /also writes \.dev-rover\/repo\.jsonc/)
    }],
    ["Migrate configuration", ["Migrate"], ([form]) => assert.match(form!.question, /`checks` removed: the build files state the same ones/)],
    ["dev-rover setup", ["Review and save"]],
    save,
  ])
  assert.doesNotMatch(fx.read(), /"checks"/)
  assert.doesNotMatch(readFileSync(fx.override, "utf8"), /"checks"/)
  assert.match(readFileSync(repo, "utf8"), /repo\.schema\.json/)
  const { config, sources } = fx.resolve()
  assert.deepEqual(config.checks, [
    { id: "test", run: "npm test" },
    { id: "sonar", run: "./gradlew sonar" },
  ])
  assert.equal(sources.checks, ".dev-rover/repo.jsonc")
  assert.equal(config.run.max_dev_turns, 2)
})
it("shows how to enable the GitHub Issues MCP dependency tools in Task Tracker setup", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  await fx.run([
    ["dev-rover setup", ["Task Tracker"]],
    ["tracker adapter", ["github-issues"]],
    ["GitHub owner", ["acme", "app", "github-tracker"], ([,, server]) => {
      assert.equal(server!.header, "GitHub MCP server")
      assert.match(server!.question, /issues.*toolset/)
      assert.match(server!.question, /issue_dependencies.*doctor.*integration-presets/)
    }],
    ["GitHub label: draft", ["Keep current"]],
    ["Test tracker (optional)", ["Skip test"]],
    save,
  ])
  assert.equal(fx.resolve().config.tracker.options.server, "github-tracker")
})

it("follows the chosen adapter and only saves the new adapter's settings", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md","options":{"dir":"old"},"states":{"ready":"READY"},"language":"it"}}')
  const calls: string[] = []
  await fx.run([
    ["dev-rover setup", ["Task Tracker"]],
    ["tracker adapter", ["jira"]],
    ["Jira site", ["example.atlassian.net", "APP", "company-jira"]],
    ["Jira container types", ["Epic", undefined, "Selected for development"]],
    ["Finished states", ["Keep current"]],
    ["Test tracker (optional)", ["APP-3"]],
    ["Tracker test result", ["Continue"], ([result]) => assert.match(result!.question, /Example issue/)],
    save,
  ], {
    async testTracker(draft, id) {
      assert.equal(draft.resolve().config.tracker.options.project, "APP")
      assert.match(fx.read(), /"local-md"/)
      calls.push(id)
      return "Example issue"
    },
  })
  assert.deepEqual(calls, ["APP-3"])
  const { tracker } = fx.resolve().config
  assert.equal(tracker.adapter, "jira")
  assert.equal(tracker.language, "it")
  assert.deepEqual(tracker.options, { cloudId: "example.atlassian.net", project: "APP", server: "company-jira" })
  assert.deepEqual(tracker.states, { ready: "Selected for development" })
})

it("asks for the states that stop blocking dependent work", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  await fx.run([
    ["dev-rover setup", ["Task Tracker"]],
    ["tracker adapter", ["Keep current"]],
    ["Markdown directory", ["Keep current"]],
    ["Finished states", ["Accepted, Closed"], ([question]) => {
      assert.match(question!.question, /count as finished/)
      assert.match(question!.question, /depends on it/)
      assert.match(question!.question, /done state[^.]*always included/)
    }],
    ["Test tracker (optional)", ["Skip test"]],
    save,
  ])

  assert.deepEqual(fx.resolve().config.tracker.finished_states, ["Accepted", "Closed"])
})

it("does not write a finished state that repeats the configured done state", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  await fx.run([
    ["dev-rover setup", ["Task Tracker"]],
    ["tracker adapter", ["jira"]],
    ["Jira site", ["example.atlassian.net", "APP", "company-jira"]],
    ["Jira container types", ["Epic", undefined, undefined, undefined, undefined, "Accepted"]],
    ["Finished states", [" accepted "]],
    ["Test tracker (optional)", ["Skip test"]],
    save,
  ])

  assert.doesNotMatch(fx.read(), /finished_states/)
  assert.deepEqual(fx.resolve().config.tracker.finished_states, [])
  assert.equal(fx.resolve().config.tracker.states.done, "Accepted")
})

it("focuses only the sections with actionable doctor warnings and can discard the draft", async () => {
  const initial = '{"tracker":{"adapter":"local-md"}}'
  const fx = fixture(initial)
  const report = await fx.run([
    ["dev-rover setup", ["Start from warnings"]],
    ["Doctor findings", ["Continue"], ([form]) => assert.match(form!.question, /missing model/)],
    ["Default drive mode", ["manual"]],
    ["Unsaved changes", ["✕ Discard draft"], ([form]) => assert.match(form!.question, /drive_mode.default: "manual"/)],
  ], { diagnose: async () => ({
    lines: ["✗ models        missing model", ...skillsWarning.lines],
    findings: [{ severity: "error", area: "models", action: "Set a model." }, ...skillsWarning.findings],
  }) })
  assert.match(report, /No files were changed/)
  assert.equal(fx.read(), initial)
  assert.equal(existsSync(fx.userFile), false)
  assert.equal(existsSync(fx.ignore), false)
})

it("does not write if the configuration changed since the preview", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  const newer = '{"tracker":{"adapter":"local-md","language":"it"}}'
  await assert.rejects(fx.run([
    ["dev-rover setup", ["Review and save"]],
    ["Unsaved changes", ["✓ Save and run doctor"], () => writeFileSync(fx.config, newer)],
  ]), /changed during setup/)
  assert.equal(fx.read(), newer)
  assert.equal(existsSync(fx.ignore), false)
})

it("rolls a section back when its choices violate a team limit", async () => {
  const config = '{"tracker":{"adapter":"local-md"},"limits":{"run.human_review_point":["before-merge"]}}'
  const fx = fixture(config)
  await fx.run([
    ["dev-rover setup", ["Run"]],
    ["Human approval", ["never"]],
    ["Run: not applied", ["Skip section"], ([form]) => assert.match(form!.question, /not allowed by the project limits/)],
    save,
  ])
  assert.equal(fx.read(), config)
})

it("saves an unknown template reference and reports its key above the doctor report", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  const report = await fx.run([
    ["dev-rover setup", ["Task Templates"]],
    ["Explore container template", ["Keep current", "Keep current", "builtin:does-not-exist", "Keep current"]],
    ["Default plan template: unresolved", ["Continue"], ([form]) => {
      assert.match(form!.question, /builtin:does-not-exist/)
      assert.match(form!.question, /saved as typed and flagged/)
      assert.deepEqual(form!.options.map((option) => option.label), ["Continue", "Change"])
    }],
    save,
  ])
  assert.match(fx.read(), /"builtin:does-not-exist"/)
  assert.match(report, /Saved, with problems[\s\S]*\.dev-rover\/config\.jsonc[\s\S]*plan\.templates\.\*[\s\S]*no built-in template "does-not-exist"[\s\S]*\*\*Doctor\*\*/)
  assert.doesNotMatch(report, /Cannot save/)
})

it("offers every built-in template and the Markdown files under .dev-rover", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  mkdirSync(path.join(fx.dir, ".dev-rover", "templates"), { recursive: true })
  writeFileSync(path.join(fx.dir, ".dev-rover", "templates", "story.md"), "## Goal\n\n## Acceptance criteria\n<!-- dev-rover: acceptance-criteria -->\n- one\n")
  await fx.run([
    ["dev-rover setup", ["Task Templates"]],
    ["Explore container template", ["Keep current", "Keep current", "Keep current", "Keep current"], ([form]) => {
      const offered = form!.options.map((option) => option.label)
      for (const ref of ["builtin:work-item", "builtin:bug", "builtin:draft", "builtin:initiative"]) assert.ok(offered.some((label) => label.includes(ref)), ref)
      assert.ok(offered.includes("templates/story.md"))
    }],
    save,
  ])
})

it("lets the Task Templates section change an unresolvable value after the warning", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  const report = await fx.run([
    ["dev-rover setup", ["Task Templates"]],
    ["Explore container template", ["Keep current", "Keep current", "templates/missing.md", "Keep current"]],
    ["Default plan template: unresolved", ["Change"]],
    ["Default plan template", ["builtin:work-item"]],
    save,
  ])
  assert.match(fx.read(), /"builtin:work-item"/)
  assert.doesNotMatch(report, /Saved, with problems/)
})

it("writes the draft and reports a validate callback that throws", async () => {
  const fx = fixture()
  const report = await fx.run([
    ["dev-rover setup", ["Review and save"]],
    save,
  ], { validate: () => { throw new Error("model list is unavailable") } })
  assert.equal(existsSync(fx.config), true)
  assert.equal(existsSync(fx.userFile), true)
  assert.match(report, /Saved, with problems[\s\S]*model list is unavailable/)
  assert.match(report, /Saved:[\s\S]+Doctor/)
  assert.doesNotMatch(report, /Cannot save/)
})

it("writes the draft and reports an ordinary validation error on an unrelated setting", async () => {
  const fx = fixture('{"tracker":{"adapter":"local-md"}}')
  const report = await fx.run([
    ["dev-rover setup", ["Repository"]],
    ["Task branch name", ["feature/{id}-{slug}"]],
    save,
  ], { validate: () => { throw new Error("tracker.options.dir: must be a string") } })
  assert.match(fx.read(), /"feature\/\{id\}-\{slug\}"/)
  assert.match(report, /Saved, with problems[\s\S]*tracker\.options\.dir: must be a string/)
  assert.doesNotMatch(report, /Cannot save/)
})
