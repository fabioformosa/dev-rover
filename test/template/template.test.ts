import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { tempDir } from "../support/temp.ts"
import {
  acceptanceCriteria, builtinTemplates, conform, dependsOn, loadTemplate, loadTemplates, parseRoute, parseTemplate, renderWorkItem, routeOf, splitSections,
  templateFor, TemplateError,
} from "../../src/template/index.ts"

const defaults = { "*": "builtin:work-item", bug: "builtin:bug" }

describe("templates — built-in", () => {
  it("loads the default work item and bug templates", () => {
    const templates = loadTemplates(defaults, { projectDir: ".", requireAcceptanceCriteria: true })

    assert.deepEqual(templates["*"]!.sections.map((s) => s.title), ["Summary", "Context", "Acceptance criteria", "Out of scope", "Route", "Tasks", "Testability", "Open questions"])
    assert.deepEqual(templates["*"]!.sections.filter((s) => !s.required).map((s) => s.title), ["Out of scope", "Route", "Open questions"])
    assert.equal(templates["*"]!.sections.find((s) => s.route)?.title, "Route")
    assert.deepEqual(templates.bug!.sections.map((s) => s.title), ["Summary", "Context", "Steps to reproduce", "Expected vs actual", "Acceptance criteria"])
    assert.equal(templates["*"]!.sections.find((s) => s.acceptanceCriteria)?.title, "Acceptance criteria")
    assert.match(templates["*"]!.guidance, /refined/)
  })

  it("loads the explore templates: a container without criteria and a light draft", () => {
    const container = loadTemplate("builtin:initiative", ".")
    const draft = loadTemplate("builtin:draft", ".")

    assert.deepEqual(container.sections.map((s) => s.title), ["Summary", "Objective", "Capability map", "Decisions", "Risks", "Out of scope", "Open questions"])
    assert.ok(container.sections.every((s) => !s.acceptanceCriteria))
    assert.deepEqual(draft.sections.map((s) => [s.title, s.required]), [["Summary", true], ["Scope", true], ["Acceptance criteria", false]])
  })

  it("picks the template by type, case-insensitively, falling back to *", () => {
    const templates = loadTemplates(defaults, { projectDir: ".", requireAcceptanceCriteria: true })

    assert.equal(templateFor(templates, "Bug").name, "builtin:bug")
    assert.equal(templateFor(templates, "Story").name, "builtin:work-item")
    assert.equal(templateFor(templates, undefined).name, "builtin:work-item")
  })

  it("rejects an unknown built-in", () => {
    assert.throws(() => loadTemplates({ "*": "builtin:epic" }, { projectDir: ".", requireAcceptanceCriteria: true }), /no built-in template "epic"/)
  })
})

describe("templates — project files", () => {
  function project(files: Record<string, string>) {
    const dir = tempDir("dev-rover-template-")
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, ".dev-rover", name)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    return dir
  }

  it("reads a template relative to .dev-rover/", () => {
    const projectDir = project({ "templates/story.md": "## Goal\n\n## Done when\n<!-- dev-rover: acceptance-criteria -->\nOne per line." })

    const templates = loadTemplates({ "*": "templates/story.md" }, { projectDir, requireAcceptanceCriteria: true })

    assert.deepEqual(templates["*"]!.sections.map((s) => s.title), ["Goal", "Done when"])
    assert.equal(templates["*"]!.sections[1]!.guidance, "One per line.")
  })

  it("requires an acceptance criteria section when the tracker requires criteria", () => {
    const projectDir = project({ "story.md": "## Goal\n\n## Notes\n" })

    assert.throws(() => loadTemplates({ "*": "story.md" }, { projectDir, requireAcceptanceCriteria: true }), /acceptance-criteria/)
    assert.doesNotThrow(() => loadTemplates({ "*": "story.md" }, { projectDir, requireAcceptanceCriteria: false }))
  })

  it("names the missing file", () => {
    assert.throws(() => loadTemplates({ "*": "missing.md" }, { projectDir: ".", requireAcceptanceCriteria: false }), /file not found/)
  })
})

describe("templates — parsing", () => {
  it("reads the optional directive and keeps it out of the guidance", () => {
    const template = parseTemplate("## Notes\n<!-- dev-rover: optional -->\nAnything else.", "t")

    assert.deepEqual(template.sections, [{ title: "Notes", required: false, acceptanceCriteria: false, route: false, guidance: "Anything else." }])
  })

  it("ignores headings inside fenced code", () => {
    const template = parseTemplate("## Example\n```md\n## Not a section\n```\n", "t")

    assert.deepEqual(template.sections.map((s) => s.title), ["Example"])
  })

  it("rejects a template without sections, duplicates, unknown directives and two criteria sections", () => {
    assert.throws(() => parseTemplate("Just text", "t"), TemplateError)
    assert.throws(() => parseTemplate("## A\n## a\n", "t"), /appears twice/)
    assert.throws(() => parseTemplate("## A\n<!-- dev-rover: mandatory -->\n", "t"), /unknown directive mandatory/)
    assert.throws(() => parseTemplate("## A\n<!-- dev-rover: acceptance-criteria -->\n## B\n<!-- dev-rover: acceptance-criteria -->\n", "t"), /only one/)
  })
})

describe("templates — conformance", () => {
  const template = parseTemplate(
    "## Summary\n## Acceptance criteria\n<!-- dev-rover: acceptance-criteria -->\n## Notes\n<!-- dev-rover: optional -->\n",
    "t",
  )

  it("accepts complete content and renders it in template order", () => {
    const { problems, sections } = conform(template, [
      { title: "acceptance criteria", content: "- one\n- two" },
      { title: "Summary", content: "Why." },
    ])

    assert.deepEqual(problems, [])
    assert.equal(renderWorkItem(sections), "## Summary\n\nWhy.\n\n## Acceptance criteria\n\n- one\n- two\n")
  })

  it("lists every problem at once", () => {
    const { problems } = conform(template, [
      { title: "Summary", content: "TBD" },
      { title: "Acceptance criteria", content: "It works." },
      { title: "Risks", content: "None." },
    ])

    assert.equal(problems.length, 3)
    assert.match(problems.join("\n"), /unknown section "Risks"/)
    assert.match(problems.join("\n"), /"Summary" still has a placeholder/)
    assert.match(problems.join("\n"), /"Acceptance criteria" must list/)
  })

  it("reports missing and empty required sections, not optional ones", () => {
    const { problems } = conform(template, [{ title: "Summary", content: "  " }])

    assert.deepEqual(problems, ['section "Summary" is empty', 'section "Acceptance criteria" is missing'])
  })

  it("reads the acceptance criteria back from a description", () => {
    const description = "## Summary\n\nWhy.\n\n## Acceptance criteria\n\n- [ ] one\n1. two\n   detail\n\n## Notes\n\n- not a criterion\n"

    assert.deepEqual(acceptanceCriteria(template, description), ["one", "two"])
  })
})

describe("templates — route", () => {
  const template = parseTemplate("## Summary\n## Route\n<!-- dev-rover: optional, route -->\nThe legs.", "t")

  it("reads the legs in order, with the repositories merged together and the ones to publish", () => {
    const { legs, problems } = parseRoute("Producer first.\n\n1. `billing-model` [release]: adds the currency\n2. billing-service, web-portal: show the currency")

    assert.deepEqual(problems, [])
    assert.deepEqual(legs, [
      { repos: ["billing-model"], release: true, summary: "adds the currency" },
      { repos: ["billing-service", "web-portal"], release: false, summary: "show the currency" },
    ])
  })

  it("accepts the brackets a tracker escaped on the way back", () => {
    assert.equal(parseRoute("1. billing-model \\[release\\]: adds the currency").legs[0]!.release, true)
  })

  it("reads which earlier legs a leg waits for; without it, the one before", () => {
    const { legs, problems } = parseRoute("1. lib [release]: model\n2. svc (after 1): service\n3. portal \\(after 1, 2\\): portal\n4. docs: docs")

    assert.deepEqual(problems, [])
    assert.deepEqual(legs.map((leg) => leg.after), [undefined, [1], [1, 2], undefined])
    assert.deepEqual(legs.map((_, index) => dependsOn(legs, index)), [[], [0], [0, 1], [2]])
    assert.deepEqual(legs[1]!.repos, ["svc"])
    assert.deepEqual(parseRoute("1. a: x\n2. b (after 2): y\n3. c (after one): z").problems, [
      "leg 2: it can only come after earlier legs (1 to 1)",
      'leg 3: "(after …)" lists the numbers of earlier legs, e.g. (after 1, 2)',
    ])
  })

  it("reports every malformed leg", () => {
    const { problems } = parseRoute("1. billing-model adds the currency\n2. [release]: nothing\n3. a [snapshot]: x\n4. a: again\n5. b:")

    assert.deepEqual(problems, [
      'leg 1: expected "<repo>[, <repo>…] [release] [(after <n>[, <n>…])]: <what the leg delivers>"',
      "leg 2: names no repository",
      "leg 3: unknown tag [snapshot]; known: [release]",
      "leg 4: a is already in leg 3; a repository is merged in one leg only",
      "leg 5: say what the leg delivers after the colon",
    ])
    assert.match(parseRoute("Just prose.").problems[0]!, /must list the legs/)
  })

  it("checks the route section on conformance, and finds it again in a description", () => {
    assert.deepEqual(conform(template, [{ title: "Summary", content: "Why." }, { title: "Route", content: "1. a" }]).problems, [
      'section "Route": leg 1: expected "<repo>[, <repo>…] [release] [(after <n>[, <n>…])]: <what the leg delivers>"',
    ])
    assert.deepEqual(routeOf(template, "## Summary\n\nWhy.\n\n## Route\n\n1. a [release]: x\n2. b: y\n")?.legs.map((leg) => leg.repos), [["a"], ["b"]])
    assert.equal(routeOf(template, "## Summary\n\nWhy.\n"), undefined)
  })

  it("allows one route section per template", () => {
    assert.throws(() => parseTemplate("## A\n<!-- dev-rover: route -->\n## B\n<!-- dev-rover: route -->\n", "t"), /only one section can hold the route/)
  })
})

describe("templates — description formats", () => {
  const template = parseTemplate(
    "## Summary\n## Acceptance criteria\n<!-- dev-rover: acceptance-criteria -->\n## Route\n<!-- dev-rover: route -->\n",
    "t",
  )

  it("writes HTML headings in HTML mode and leaves the markdown output unchanged", () => {
    const html = conform(template, [
      { title: "Summary", content: "<div data-type=\"panel-info\"><p>Why.</p></div>" },
      { title: "Acceptance criteria", content: "<ul><li>one</li><li>two</li></ul>" },
    ]).sections
    const markdown = conform(template, [
      { title: "Summary", content: "Why." },
      { title: "Acceptance criteria", content: "- one\n- two" },
    ]).sections

    assert.equal(
      renderWorkItem(html, "html"),
      "<h2>Summary</h2>\n\n<div data-type=\"panel-info\"><p>Why.</p></div>\n\n<h2>Acceptance criteria</h2>\n\n<ul><li>one</li><li>two</li></ul>\n",
    )
    assert.equal(renderWorkItem(markdown), "## Summary\n\nWhy.\n\n## Acceptance criteria\n\n- one\n- two\n")
  })

  it("reads an HTML description as its Markdown equivalent, including numbered <ol> legs", () => {
    const description = [
      "<h2>Summary</h2>",
      "<div data-type=\"panel-info\"><p>Why.</p></div>",
      "<h2>Acceptance criteria</h2>",
      "<ul><li>one</li><li>two</li></ul>",
      "<h2>Route</h2>",
      "<ol><li>1. billing-model [release]: adds the currency</li><li>2. billing-service, web-portal: show the currency</li></ol>",
    ].join("\n")

    assert.deepEqual(splitSections(description).sections.map((section) => section.title), ["Summary", "Acceptance criteria", "Route"])
    assert.deepEqual(acceptanceCriteria(template, description), ["one", "two"])
    assert.deepEqual(routeOf(template, description)?.legs, [
      { repos: ["billing-model"], release: true, summary: "adds the currency" },
      { repos: ["billing-service", "web-portal"], release: false, summary: "show the currency" },
    ])
  })

  it("reads nested items one by one, as the Markdown form does", () => {
    const markdown = "## Summary\n\nWhy.\n\n## Acceptance criteria\n\n- parent\n  - child\n- last\n"
    const html = "## Summary\n\nWhy.\n\n## Acceptance criteria\n\n<ul><li>parent<ul><li>child</li></ul></li><li>last</li></ul>\n"

    assert.deepEqual(acceptanceCriteria(template, markdown), ["parent", "child", "last"])
    assert.deepEqual(acceptanceCriteria(template, html), ["parent", "child", "last"])
  })

  it("reads a Markdown description when the project writes HTML", () => {
    const description = [
      "## Summary",
      "",
      "Why.",
      "",
      "## Acceptance criteria",
      "",
      "- one",
      "- two",
      "",
      "## Route",
      "",
      "1. billing-model [release]: adds the currency",
      "2. billing-service, web-portal: show the currency",
    ].join("\n")
    const { preamble, sections } = splitSections(description, "html")

    assert.equal(preamble, "")
    assert.deepEqual(sections.map((section) => section.title), ["Summary", "Acceptance criteria", "Route"])
    assert.deepEqual(acceptanceCriteria(template, description, "html"), ["one", "two"])
    assert.deepEqual(routeOf(template, description, "html")?.legs.map((leg) => leg.repos), [["billing-model"], ["billing-service", "web-portal"]])
  })

  it("reads a mixed description: markdown and HTML forms side by side", () => {
    const description = "## Summary\n\nWhy.\n\n<h2>Acceptance criteria</h2>\n<ul><li>one</li></ul>\n\n## Route\n\n1. a: x\n"

    assert.deepEqual(splitSections(description).sections.map((section) => section.title), ["Summary", "Acceptance criteria", "Route"])
    assert.deepEqual(acceptanceCriteria(template, description), ["one"])
    assert.deepEqual(routeOf(template, description)?.legs.map((leg) => leg.repos), [["a"]])
  })

  it("reports a task list inside a panel, which Jira refuses", () => {
    const { problems } = conform(template, [
      { title: "Summary", content: "<div data-type=\"panel-info\"><p>Why.</p><ul data-type=\"task-list\"><li data-type=\"task-item\">do it</li></ul></div>" },
      { title: "Acceptance criteria", content: "<ul><li>one</li></ul>" },
    ], "html")

    assert.match(problems.join("\n"), /task list in a panel/)
  })
})

describe("templates — HTML built-ins", () => {
  const pairs: Array<[string, string]> = [
    ["builtin:work-item", "builtin:work-item-html"],
    ["builtin:bug", "builtin:bug-html"],
    ["builtin:draft", "builtin:draft-html"],
    ["builtin:initiative", "builtin:initiative-html"],
  ]

  for (const [markdown, html] of pairs) {
    it(`${html} keeps the sections, order and directives of ${markdown}`, () => {
      const shape = (name: string) => loadTemplate(name, ".").sections
        .map((section) => [section.title, section.required, section.acceptanceCriteria, section.route])

      assert.deepEqual(shape(html), shape(markdown))
    })
  }

  it("shows the Summary as an info panel and links the Atlassian panel page", () => {
    const template = loadTemplate("builtin:work-item-html", ".")
    const summary = template.sections.find((section) => section.title === "Summary")!.guidance

    assert.match(summary, /data-type="panel-info"/)
    assert.match(summary, /https:\/\/developer\.atlassian\.com\/cloud\/jira\/platform\/apis\/document\/nodes\/panel/)
  })

  it("lists the four HTML templates among the built-ins", () => {
    const names = builtinTemplates()

    for (const name of pairs.map(([, html]) => html)) assert.ok(names.includes(name), `${name} is a built-in`)
  })
})
