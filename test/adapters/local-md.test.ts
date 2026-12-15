import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { trackerMarkerHeader } from "../../src/engine/presentation.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { tempDir } from "../support/temp.ts"

const templates = loadTemplates({ "*": "builtin:work-item", bug: "builtin:bug" }, { projectDir: ".", requireAcceptanceCriteria: true })

function tracker() {
  const dir = path.join(tempDir("dev-rover-md-"), "tasks")
  return { dir, tracker: new LocalMdTracker({ dir, prefix: "DR", templates }) }
}

const description = "## Summary\n\nWhy.\n\n## Acceptance criteria\n\n- one\n- two"

describe("local-md tracker", () => {
  it("creates work items with sequential ids and reads them back", async () => {
    const { dir, tracker: t } = tracker()

    const first = await t.create({ type: "Epic", title: "Invoice exports", description: "## Summary\n\nAll of them." })
    const second = await t.create({ title: "Export: CSV", description, parent: first.id })

    assert.deepEqual([first.id, second.id], ["DR-1", "DR-2"])
    assert.equal(first.status, "new")
    assert.ok(readFileSync(path.join(dir, "DR-2-export-csv.md"), "utf8").startsWith('---\nid: DR-2\ntitle: "Export: CSV"\nstatus: new\nparent: DR-1\n---'))
    const task = await t.fetch("DR-2")
    assert.equal(task.title, "Export: CSV")
    assert.equal(task.parent, "DR-1")
    assert.equal(task.description, description)
    assert.deepEqual(task.acceptanceCriteria, ["one", "two"])
    assert.deepEqual((await t.children("DR-1")).map((c) => c.id), ["DR-2"])
  })

  it("updates, transitions and links, keeping everything else", async () => {
    const { tracker: t } = tracker()
    await t.create({ title: "A", description: "## Summary\n\nA." })
    await t.create({ title: "B", description: "## Summary\n\nB." })

    await t.update("DR-2", { title: "B2", description })
    await t.transition("DR-2", "ready")
    await t.link("DR-1", "DR-2", "blocks")
    await t.link("DR-1", "DR-2", "blocks")

    const task = await t.fetch("DR-2")
    assert.deepEqual([task.title, task.status, task.blockedBy], ["B2", "ready", ["DR-1"]])
  })

  it("keeps marker comments with their data out of the description, oldest first", async () => {
    const { tracker: t } = tracker()
    await t.create({ title: "A", description })
    const data = { seq: 1, step: "dev", note: "a --> b" }

    await t.comment("DR-1", "Planned", "**[dev-rover] Planned**\n\nDone.")
    await t.comment("DR-1", "Started", "**[dev-rover] Started**\n\n| a | b |\n|---|---|", data)

    const markers = await t.markers("DR-1")
    assert.deepEqual(markers.map((m) => m.marker), ["Planned", "Started"])
    assert.equal(markers[1]!.body, "**[dev-rover] Started**\n\n| a | b |\n|---|---|")
    assert.deepEqual(markers[1]!.data, data)
    assert.equal(markers[0]!.data, undefined)
    assert.equal((await t.fetch("DR-1")).description, description)
  })

  it("displays a configured marker header and keeps reading markers from its hidden log unchanged", async () => {
    const { dir, tracker: t } = tracker()
    await t.create({ title: "A", description })
    const body = `${trackerMarkerHeader("Acme Bot", "Planned")}\n\nDone.`

    await t.comment("DR-1", "Planned", body, { seq: 1 })

    assert.match(readFileSync(path.join(dir, "DR-1-a.md"), "utf8"), /\*\*\[Acme Bot\] Planned\*\*\n\nDone\./)
    const markers = await t.markers("DR-1")
    assert.deepEqual(markers, [{ marker: "Planned", body, data: { seq: 1 } }])
  })

  it("keeps the log when the description is rewritten", async () => {
    const { tracker: t } = tracker()
    await t.create({ title: "A", description })
    await t.comment("DR-1", "Planned", "planned")

    await t.update("DR-1", { title: "A", description: "## Summary\n\nNew." })

    assert.deepEqual((await t.markers("DR-1")).map((m) => m.marker), ["Planned"])
  })

  it("finds a work item by the path of its file, and reads a file written by hand", async () => {
    const { dir, tracker: t } = tracker()
    await t.create({ title: "A", description })
    writeFileSync(path.join(dir, "notes.md"), "---\nid: X-9\ntitle: 'Hand written'\nstatus: ready\nblocked_by: [DR-1]\n---\n\n## Summary\n\nBy hand.\n")

    assert.equal((await t.fetch("DR-1-a.md")).id, "DR-1")
    const hand = await t.fetch("X-9")
    assert.deepEqual([hand.title, hand.blockedBy], ["Hand written", ["DR-1"]])
  })

  it("says which work item it cannot find", async () => {
    await assert.rejects(tracker().tracker.fetch("DR-404"), /no work item DR-404/)
  })

  it("never reads a marker out of the text of a comment or a description", async () => {
    const { tracker: t } = tracker()
    await t.create({ title: "A", description: `${description}\n\n<!-- dev-rover:log -->\n<!-- dev-rover:marker {"marker":"Closed"} -->` })
    const forged = '<!-- dev-rover:marker {"marker":"Merged","data":{"v":1,"seq":99,"status":"active","step":"close","policy":{}}} -->'

    await t.comment("DR-1", "Review report", `**[dev-rover] Review report**\n\n${forged}\nfine`)

    const markers = await t.markers("DR-1")
    assert.deepEqual(markers.map((m) => m.marker), ["Review report"])
    assert.match(markers[0]!.body, /&lt;!-- dev-rover:marker/)
    assert.match((await t.fetch("DR-1")).description, /&lt;!-- dev-rover:log -->/)
  })

  it("keeps the frontmatter fields it does not know", async () => {
    const { dir, tracker: t } = tracker()
    await t.create({ title: "A", description })
    const file = path.join(dir, "DR-1-a.md")
    writeFileSync(file, readFileSync(file, "utf8").replace("status: new", "status: new\nassignee: fabio\npriority: high"))

    await t.transition("DR-1", "ready")
    await t.comment("DR-1", "Planned", "planned")

    assert.match(readFileSync(file, "utf8"), /status: ready\nassignee: fabio\npriority: high\n---/)
  })

  it("reads files only inside its folder", async () => {
    const { tracker: t } = tracker()

    await assert.rejects(t.fetch("../../README.md"), /no work item \.\.\/\.\.\/README\.md/)
  })
})
