import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ACTION_ICONS, actionsBlock, optionIcon } from "../../src/plugin/presentation.ts"

describe("actions block", () => {
  it("renders nothing when there is no action, so a caller can append it unconditionally", () => {
    assert.equal(actionsBlock([]), "")
  })

  it("renders one numbered row with its icon, label and detail", () => {
    assert.equal(
      actionsBlock([{ kind: "run", label: "Run the work item", detail: "`/dev-rover run 39` in a new session" }]),
      "**What do I do now?**\n\n1. ▶️ **Run the work item** — `/dev-rover run 39` in a new session",
    )
  })

  it("numbers many rows in order", () => {
    const block = actionsBlock([
      { kind: "plan", label: "Plan", detail: "`/dev-rover plan 39`" },
      { kind: "explore", label: "Explore", detail: "`/dev-rover explore 39`" },
      { kind: "cancel", label: "Cancel", detail: "`/dev-rover setup cancel`" },
    ])
    assert.deepEqual(block.split("\n").slice(2), [
      "1. 📝 **Plan** — `/dev-rover plan 39`",
      "2. 🧭 **Explore** — `/dev-rover explore 39`",
      "3. ✖️ **Cancel** — `/dev-rover setup cancel`",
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

  it("keeps the icon vocabulary closed", () => {
    assert.equal(ACTION_ICONS.answer, "↩️")
    assert.equal(ACTION_ICONS.value, "✍️")
    assert.equal(ACTION_ICONS.cancel, "✖️")
    assert.equal(ACTION_ICONS.run, "▶️")
    assert.equal(ACTION_ICONS.plan, "📝")
    assert.equal(ACTION_ICONS.explore, "🧭")
    assert.equal(ACTION_ICONS.doctor, "🩺")
    assert.equal(ACTION_ICONS.resume, "🔁")
    assert.equal(ACTION_ICONS.merge, "🔀")
    assert.equal(ACTION_ICONS.status, "📊")
    assert.equal(ACTION_ICONS.capture, "➕")
  })
})

describe("setup option icons", () => {
  it("gives sections and known adapters their icon", () => {
    assert.equal(optionIcon("Task Tracker"), "➕")
    assert.equal(optionIcon("Repository"), "🔀")
    assert.equal(optionIcon("CI"), "📊")
    assert.equal(optionIcon("local-md"), "📝")
    assert.equal(optionIcon("jira"), "➕")
    assert.equal(optionIcon("github-issues"), "➕")
    assert.equal(optionIcon("none"), "✖️")
    assert.equal(optionIcon("github-actions"), "▶️")
    assert.equal(optionIcon("jenkins"), "▶️")
  })

  it("falls back to the neutral marker for every other option", () => {
    assert.equal(optionIcon("Keep current"), "▸")
    assert.equal(optionIcon("squash"), "▸")
  })
})
