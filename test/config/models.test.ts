import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { allowedLayers, driveModeProblem, layerModel, parseModelRef } from "../../src/config/index.ts"

describe("parseModelRef", () => {
  it("parses provider, model and variant", () => {
    assert.deepEqual(parseModelRef("github-copilot/claude-opus-5.5#xhigh"), {
      providerID: "github-copilot",
      id: "claude-opus-5.5",
      variant: "xhigh",
    })
  })

  it("parses a reference without variant", () => {
    assert.deepEqual(parseModelRef("fake/fast"), { providerID: "fake", id: "fast" })
  })

  it("keeps slashes inside the model id", () => {
    assert.deepEqual(parseModelRef("openrouter/anthropic/claude-sonnet#high"), {
      providerID: "openrouter",
      id: "anthropic/claude-sonnet",
      variant: "high",
    })
  })

  it("returns inherit for the inherit keyword", () => {
    assert.equal(parseModelRef("inherit"), "inherit")
  })
})

describe("drive modes", () => {
  const modes = { default: "cruise" as const, eco: "p/cheap#low", cruise: "p/strong#medium", expedition: "p/best#high" }

  it("gives each layer its model and effort", () => {
    assert.deepEqual(layerModel(modes, "cruise"), { providerID: "p", id: "strong", variant: "medium" })
    assert.equal(layerModel({ default: "eco" }, "eco"), undefined)
  })

  it("allows a drive mode its own layer and the mapped ones below it, and nothing in manual", () => {
    assert.deepEqual(allowedLayers(modes), ["eco", "cruise"])
    assert.deepEqual(allowedLayers(modes, "expedition"), ["eco", "cruise", "expedition"])
    assert.deepEqual(allowedLayers({ default: "expedition", cruise: "p/strong", expedition: "p/best" }), ["cruise", "expedition"])
    assert.deepEqual(allowedLayers(modes, "manual"), [])
  })

  it("finds a drive mode without its model, never manual", () => {
    assert.match(driveModeProblem({ default: "cruise", eco: "p/cheap" })!, /drive mode "cruise" has no model/)
    assert.equal(driveModeProblem({ default: "manual" }), undefined)
    assert.equal(driveModeProblem(modes), undefined)
  })
})
