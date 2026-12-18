import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { PR_INPUT } from "../../src/index.ts"
import { PULL_STEP_ACTION_TABLE } from "../../src/engine/pull.ts"
import { prToolInput } from "../../src/plugin/runtime.ts"

/** What the agent reads when it decides how to record an explanation or a choice. */
describe("the dev_rover_pr input", () => {
  it("says the head may be any prefix of at least seven characters", () => {
    const head = PR_INPUT.properties.head
    assert.equal(head.type, "string")
    assert.match(head.description, /prefix of at least 7 characters/)
  })

  it("accepts the four explanation actions and every step action by key or fixed label, without an enum that rejects labels or variants", () => {
    const action = PR_INPUT.properties.action
    assert.equal(action.type, "string")
    assert.equal("enum" in action, false)
    for (const entry of PULL_STEP_ACTION_TABLE) {
      assert.match(action.description, new RegExp(entry.label))
      assert.match(action.description, new RegExp(`\\b${entry.key}\\b`))
    }
  })

  it("parses every step action by key or exact fixed label, trimmed and case-insensitive", () => {
    for (const entry of PULL_STEP_ACTION_TABLE) {
      for (const value of [entry.key, entry.label, `  ${entry.label.toUpperCase()}  `, `\t${entry.key}\n`]) {
        const parsed = prToolInput({ number: 7, action: value })
        assert.deepEqual(parsed, { kind: "explain", number: 7, action: entry.key }, `action ${JSON.stringify(value)}`)
      }
      const withHead = prToolInput({ number: 7, head: "a".repeat(40), action: entry.label })
      assert.deepEqual(withHead, { kind: "explain", number: 7, head: "a".repeat(40), action: entry.key })
    }
  })

  it("refuses an unknown step action in one line naming the allowed values", () => {
    for (const action of ["Ship it", "Redo the reviewer", "publish findings", "  "]) {
      const parsed = prToolInput({ number: 7, action })
      assert.ok("error" in parsed)
      assert.doesNotMatch(parsed.error, /\n/, "the refusal is one line")
      for (const entry of PULL_STEP_ACTION_TABLE) assert.ok(parsed.error.includes(entry.key), `names ${entry.key}`)
    }
  })

  it("keeps Comment as a step intent without text or delivery and as a verdict when text or delivery is present", () => {
    assert.deepEqual(prToolInput({ number: 7, action: "Comment" }), { kind: "explain", number: 7, action: "comment" })
    assert.deepEqual(prToolInput({ number: 7, action: "comment", text: "Looks good", delivery: "verbatim" }), {
      kind: "verdict", number: 7, action: "comment", text: "Looks good", refine: false,
    })
    const refined = prToolInput({ number: 7, action: "comment", delivery: "refine" })
    assert.ok("kind" in refined && refined.kind === "verdict")
  })
})
