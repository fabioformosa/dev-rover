import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { formatQuestion, SetupChat } from "../../src/plugin/setup-chat.ts"
import type { SetupQuestion } from "../../src/plugin/setup.ts"

const choice: SetupQuestion = {
  header: "dev-rover setup",
  question: "Choose what to configure.",
  options: [
    { label: "Task Tracker", description: "Where dev-rover reads and updates tickets." },
    { label: "Repository", description: "How task branches are named and how they merge." },
  ],
}

const freeText: SetupQuestion = {
  header: "Markdown directory",
  question: "Dev-rover reads and writes one Markdown file per task here.\nCurrent: tasks (default).",
  options: [],
  example: "docs/work-items",
}

describe("setup question layout", () => {
  it("numbers every option with its icon, bold label and original description", () => {
    const message = formatQuestion(choice)
    assert.match(message, /^1\. \+ \*\*Task Tracker\*\* — Where dev-rover reads and updates tickets\.$/m)
    assert.match(message, /^2\. ⊕ \*\*Repository\*\* — How task branches are named and how they merge\.$/m)
    assert.ok(message.startsWith("? dev-rover▸ setup - Choose a section\n\nChoose what to configure.\n\n"), "the menu question starts with the setup header and keeps its body")
  })

  it("starts any other setup question with its section in the grammar header", () => {
    const message = formatQuestion(freeText)
    assert.ok(message.startsWith("? dev-rover▸ setup - Markdown directory\n\nDev-rover reads and writes"))
    assert.match(message, /^\*\*What do I do now\?\*\*$/m)
  })

  it("closes a question with options with three actions, the free value carrying the example", () => {
    const message = formatQuestion({ ...choice, example: "tasks" })
    const block = message.split("**What do I do now?**")[1]!
    assert.match(block, /^1\. ↩︎ \*\*Answer with a number\*\* — `\/dev-rover setup answer #1`/m)
    assert.match(block, /^2\. ✎ \*\*Type a value\*\* — `\/dev-rover setup answer <value>`.*\(for example tasks\)$/m)
    assert.match(block, /^3\. ✗ \*\*Cancel\*\* — `\/dev-rover setup cancel` exits without saving$/m)
    assert.ok(message.trimEnd().endsWith("exits without saving"), "the block is the last text")
  })

  it("closes a free-text question with two actions", () => {
    const block = formatQuestion(freeText).split("**What do I do now?**")[1]!
    assert.match(block, /^1\. ✎ \*\*Type a value\*\* — `\/dev-rover setup answer <value>`.*\(for example docs\/work-items\)$/m)
    assert.match(block, /^2\. ✗ \*\*Cancel\*\* — `\/dev-rover setup cancel` exits without saving$/m)
    assert.doesNotMatch(block, /Answer with a number/)
  })
})

describe("setup answers", () => {
  const chat = () => new SetupChat(async () => {}, new AbortController().signal)

  it("selects the second option from #2", async () => {
    const instance = chat()
    const asked = instance.ask([choice])
    assert.equal(instance.answer("#2"), true)
    assert.deepEqual(await asked, [["Repository"]])
  })

  it("accepts a typed value for a free-text field", async () => {
    const instance = chat()
    const asked = instance.ask([freeText])
    assert.equal(instance.answer("work-items"), true)
    assert.deepEqual(await asked, [["work-items"]])
  })

  it("refuses a number that names no option", () => {
    const instance = chat()
    void instance.ask([choice])
    assert.equal(instance.answer("#9"), false)
  })

  it("repeats the current question while pending and refuses after it is answered", async () => {
    const posted: string[] = []
    const instance = new SetupChat(async (report) => { posted.push(report) }, new AbortController().signal)
    const asked = instance.ask([choice])
    assert.equal(await instance.repeat(), true, "the current question is posted again")
    assert.equal(posted.length, 2)
    assert.equal(posted[1], posted[0])
    assert.equal(instance.answer("#1"), true)
    await asked
    assert.equal(await instance.repeat(), false, "no question waits after the answer")
    assert.equal(instance.answer("#1"), false)
  })

  it("ends a pending question without answers when the wizard is cancelled", async () => {
    const controller = new AbortController()
    const instance = new SetupChat(async () => {}, controller.signal)
    const asked = instance.ask([choice])
    controller.abort()
    assert.equal(await asked, undefined)
    assert.equal(instance.answer("#1"), false)
    assert.equal(await instance.repeat(), false)
  })
})
