import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { MONO, STATE } from "../../src/plugin/format.ts"
import { ACTION_ICONS, actionsBlock, optionIcon } from "../../src/plugin/presentation.ts"

const FORBIDDEN = ["↩️", "📝", "🧭", "🩺", "📊", "➕", "❌", "✖️", "🔀", "🔁", "✍️"]

describe("actions block", () => {
  it("renders nothing when there is no action, so a caller can append it unconditionally", () => {
    assert.equal(actionsBlock([]), "")
  })

  it("renders one numbered row with its icon, label and detail", () => {
    assert.equal(
      actionsBlock([{ kind: "run", label: "Run the work item", detail: "`/dev-rover run 39` in a new session" }]),
      "**What do I do now?**\n\n1. ▸ **Run the work item** — `/dev-rover run 39` in a new session",
    )
  })

  it("numbers many rows in order", () => {
    const block = actionsBlock([
      { kind: "plan", label: "Plan", detail: "`/dev-rover plan 39`" },
      { kind: "explore", label: "Explore", detail: "`/dev-rover explore 39`" },
      { kind: "cancel", label: "Cancel", detail: "`/dev-rover setup cancel`" },
    ])
    assert.deepEqual(block.split("\n").slice(2), [
      "1. ▤ **Plan** — `/dev-rover plan 39`",
      "2. ◎ **Explore** — `/dev-rover explore 39`",
      "3. ✗ **Cancel** — `/dev-rover setup cancel`",
    ])
  })

  it("uses the fallback icon when no kind applies", () => {
    assert.equal(
      actionsBlock([{ label: "Look around", detail: "read the report above" }]),
      "**What do I do now?**\n\n1. ▸ **Look around** — read the report above",
    )
  })

  it("keeps every detail verbatim, including backticks and conditions", () => {
    const detail = "`/dev-rover plan 39` in a new session, then `/dev-rover resume 39` here."
    assert.ok(actionsBlock([{ kind: "plan", label: "Refine", detail }]).endsWith(`— ${detail}`))
  })

  it("keeps the icon vocabulary closed and derived from the shared palette", () => {
    assert.equal(ACTION_ICONS.answer, MONO.reply)
    assert.equal(ACTION_ICONS.value, MONO.edit)
    assert.equal(ACTION_ICONS.cancel, MONO.cross)
    assert.equal(ACTION_ICONS.run, MONO.run)
    assert.equal(ACTION_ICONS.plan, MONO.plan)
    assert.equal(ACTION_ICONS.explore, MONO.explore)
    assert.equal(ACTION_ICONS.doctor, MONO.doctor)
    assert.equal(ACTION_ICONS.resume, MONO.rework)
    assert.equal(ACTION_ICONS.merge, MONO.merge)
    assert.equal(ACTION_ICONS.status, MONO.status)
    assert.equal(ACTION_ICONS.capture, MONO.plus)
    assert.equal(ACTION_ICONS.warning, STATE.attention)
    assert.equal(ACTION_ICONS.error, STATE.blocked)
    assert.deepEqual(Object.values(ACTION_ICONS), [
      "\u21A9\uFE0E", "✎", "✗", "▸", "▤", "◎", "✚", "\u21BB\uFE0E", "⊕", "▦", "+", "⚠️", "🟥",
    ])
  })

  it("never renders an old colored action emoji in an action row", () => {
    for (const kind of Object.keys(ACTION_ICONS) as Array<keyof typeof ACTION_ICONS>) {
      const row = actionsBlock([{ kind, label: "Action", detail: "detail" }])
      for (const icon of FORBIDDEN) assert.ok(!row.includes(icon), `${kind} uses ${icon}`)
    }
  })
})

describe("setup option icons", () => {
  it("gives sections and known adapters their icon from the shared palette", () => {
    assert.equal(optionIcon("Task Tracker"), MONO.plus)
    assert.equal(optionIcon("Repository"), MONO.merge)
    assert.equal(optionIcon("CI"), MONO.status)
    assert.equal(optionIcon("local-md"), MONO.plan)
    assert.equal(optionIcon("jira"), MONO.plus)
    assert.equal(optionIcon("github-issues"), MONO.plus)
    assert.equal(optionIcon("none"), MONO.cross)
    assert.equal(optionIcon("github-actions"), MONO.run)
    assert.equal(optionIcon("jenkins"), MONO.run)
    assert.equal(optionIcon("github"), MONO.merge)
    assert.equal(optionIcon("ai models"), MONO.explore)
    assert.equal(optionIcon("task templates"), MONO.plan)
    assert.equal(optionIcon("skill"), MONO.plan)
    assert.equal(optionIcon("release"), MONO.run)
    assert.equal(optionIcon("run"), MONO.run)
    assert.equal(optionIcon("command"), MONO.run)
  })

  it("falls back to the neutral marker for every other option", () => {
    assert.equal(optionIcon("Keep current"), "▸")
    assert.equal(optionIcon("squash"), "▸")
  })

  it("never uses an old colored emoji for any setup option", () => {
    const labels = ["Task Tracker", "Repository", "CI", "release", "run", "ai models", "task templates", "local-md", "jira", "github-issues", "none", "github-actions", "jenkins", "github", "command", "skill", "Keep current", "squash"]
    for (const label of labels) {
      const icon = optionIcon(label)
      for (const forbidden of FORBIDDEN) assert.ok(!icon.includes(forbidden), `${label} uses ${forbidden}`)
    }
  })
})
