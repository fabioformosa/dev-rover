import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { parseModelRef, resolveModel } from "../../src/config/index.ts"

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

describe("resolveModel", () => {
  const modes = {
    cruise: {
      "*": "p/default#high",
      reviewer: "p/review",
      "reviewer.security": "p/secure#xhigh",
      dev: "p/dev",
    },
  }

  it("uses the exact role when it is mapped", () => {
    assert.deepEqual(resolveModel(modes, "cruise", "reviewer.security"), { providerID: "p", id: "secure", variant: "xhigh" })
  })

  it("falls back from a specific reviewer to the generic reviewer", () => {
    assert.deepEqual(resolveModel(modes, "cruise", "reviewer.code"), { providerID: "p", id: "review" })
  })

  it("falls back to the mode default", () => {
    assert.deepEqual(resolveModel(modes, "cruise", "ci-fixer"), { providerID: "p", id: "default", variant: "high" })
  })

  it("inherits the main session model when the mode maps nothing", () => {
    assert.equal(resolveModel({ manual: {} }, "manual", "dev"), "inherit")
  })
})
