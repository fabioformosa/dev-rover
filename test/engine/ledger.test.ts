import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { GreenLedger, normalizeCommand, type Greens } from "../../src/engine/ledger.ts"

describe("green ledger", () => {
  it("takes the same command written another way as the same command", () => {
    assert.equal(normalizeCommand("  npm   run test "), "npm test")
    assert.equal(normalizeCommand("npm t -- --watch=false"), "npm test -- --watch=false")
    assert.equal(normalizeCommand("npm run-script lint"), "npm run lint")
    assert.equal(normalizeCommand("npm run testing"), "npm run testing")
  })

  it("answers only for the checks of the repository, on the content they passed on", () => {
    const greens: Greens = {}
    const ledger = new GreenLedger(greens, () => "", () => [{ id: "test", run: "npm test" }])

    assert.equal(ledger.isCheck(".", "npm run test"), true)
    assert.equal(ledger.isCheck(".", "npm run test:all"), false)
    ledger.record(".", "npm test", "tree1", "a\nb\nc\nd\ne\nf\n")

    assert.equal(ledger.green(".", "npm   test", "tree1")?.tail, "b\nc\nd\ne\nf")
    assert.equal(ledger.green(".", "npm test", "tree2"), undefined)
    assert.equal(ledger.green("other", "npm test", "tree1"), undefined)
  })

  it("refreshes the declared checks and prunes the greens no longer declared", () => {
    const greens: Greens = {}
    const ledger = new GreenLedger(greens, () => "", () => [{ id: "test", run: "npm test" }, { id: "lint", run: "npm run lint" }])
    ledger.record(".", "npm test", "tree1")
    ledger.record(".", "npm run lint", "tree1")

    ledger.declareChecks(".", [{ id: "test", run: "npm test" }, { id: "e2e", run: "npm run e2e" }])

    assert.equal(ledger.isCheck(".", "npm run lint"), false, "a removed check is no longer declared")
    assert.equal(ledger.isCheck(".", "npm run e2e"), true, "a newly declared check is recognized")
    assert.equal(greens["."]?.[normalizeCommand("npm run lint")], undefined, "its green was pruned")
    assert.ok(greens["."]?.[normalizeCommand("npm test")], "a still declared green stays")
  })

  it("makes every green stale when what the content does not show changes", () => {
    let artifacts = "billing-model 2.1.0-SNAPSHOT"
    const ledger = new GreenLedger({}, () => artifacts, () => [])
    ledger.record(".", "npm test", "tree1")

    assert.ok(ledger.green(".", "npm test", "tree1"))
    artifacts = "billing-model 2.2.0-SNAPSHOT"
    assert.equal(ledger.green(".", "npm test", "tree1"), undefined)
  })
})
