import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { COMMAND, commsRules, commsText } from "../../src/comms/index.ts"

/**
 * The comms rules are how the harness talks back: delivery only, never the work. They ship next to
 * the module, so the plugin never depends on a rules file the project could move or shadow.
 */
describe("dev-rover comms", () => {
  it("ships the rules next to the module", () => {
    const rules = commsRules()
    assert.ok(rules, "rules.md must resolve from src/comms")
    assert.match(rules, /^# DEV-ROVER Comms/)
    assert.match(rules, /First line is the answer/)
  })

  it("injects the rules when the session has them on", () => {
    const rules = commsRules()!
    const text = commsText(true, rules)
    assert.ok(text)
    assert.match(text, /^DEV-ROVER COMMS ACTIVE\./)
    assert.ok(text.endsWith(rules))
  })

  it("injects a positive suspension, without the rules, when the session turned them off", () => {
    const text = commsText(false, commsRules()!)
    assert.ok(text)
    assert.match(text, /^DEV-ROVER COMMS SUSPENDED/)
    assert.match(text, /\/dev-rover-comms on/)
    assert.ok(!text.includes("First line is the answer"))
  })

  it("injects nothing when the rules file is missing, instead of failing the session", () => {
    assert.equal(commsRules(new URL("file:///nonexistent-dev-rover/rules.md")), null)
    assert.equal(commsText(true, null), null)
    assert.equal(commsText(false, null), null)
  })

  it("registers the command under the name the suspension text points at", () => {
    assert.equal(COMMAND, "dev-rover-comms")
  })
})
