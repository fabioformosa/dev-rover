import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { ApprovalPrompts } from "../../src/plugin/approvals.ts"
import { PermissionGate } from "../../src/plugin/gate.ts"

type AssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]
type GateContext = Pick<Plugin.Context, "permission">

/** A permission service that records what the gate asked, and answers through `reply`. */
function permissionService(assert: (input: AssertInput) => Promise<void>): GateContext {
  return { permission: { assert } } as unknown as GateContext
}

function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe("the permission gate", () => {
  it("asks with `save: [\"*\"]`, so an `always` covers the action for every resource", async () => {
    const calls: AssertInput[] = []
    const gate = new PermissionGate(permissionService(async (input) => { calls.push(input) }), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
    })

    assert.equal(await gate.approve({ action: "merge", taskId: "DR-1", summary: "Merge the branch" }), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.action, "dev-rover.merge")
    assert.deepEqual(calls[0]!.resources, ["DR-1"])
    assert.deepEqual(calls[0]!.save, ["*"])
  })

  it("uses `new` as the resource of a gate that creates the first work item", async () => {
    const calls: AssertInput[] = []
    const gate = new PermissionGate(permissionService(async (input) => { calls.push(input) }), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
    })

    await gate.approve({ action: "explore", summary: "Create one work item" })
    assert.deepEqual(calls[0]!.resources, ["new"])
  })

  it("announces nothing when the gate resolves without a prompt: no rule, or an `allow`", async () => {
    const prompts = new ApprovalPrompts()
    const said: string[] = []
    const waited: string[] = []
    const gate = new PermissionGate(permissionService(async () => {}), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
      prompts,
      announce: async (text) => { said.push(text) },
      asking: async (action) => { waited.push(action) },
    })

    assert.equal(await gate.approve({ action: "run", taskId: "DR-7", summary: "Start the run" }), true)
    assert.deepEqual(said, [], "`allow` posts no approval line")
    assert.deepEqual(waited, [], "`allow` sets no waiting beacon")
  })

  it("announces the line and the beacon from the `permission.asked` event, not before asking", async () => {
    const prompts = new ApprovalPrompts()
    const said: string[] = []
    const waited: string[] = []
    const announced = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    const gate = new PermissionGate(permissionService(async (input) => {
      // The host emits `permission.asked` as it opens the prompt; the plugin's one subscription reads it.
      await prompts.asked({ sessionID: input.sessionID, action: input.action, resources: input.resources })
      await answer.promise
    }), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
      prompts,
      announce: async (text) => { said.push(text); announced.resolve() },
      asking: async (action) => { waited.push(action) },
    })

    const approving = gate.approve({ action: "merge", taskId: "DR-1", summary: "Merge the branch" })
    await announced.promise
    assert.deepEqual(said, ["🟥 dev-rover▸ approval - merge DR-1\n\nMerge the branch"])
    assert.deepEqual(waited, ["merge"], "the beacon waits only while the prompt waits")

    answer.resolve()
    assert.equal(await approving, true)
    // A prompt is announced once: the event can be read again without repeating the line.
    await prompts.asked({ sessionID: "ses_gate", action: "dev-rover.merge", resources: ["DR-1"] })
    await settled()
    assert.equal(said.length, 1)
  })

  it("announces a gate without an id with the same grammar and keeps the summary below", async () => {
    const prompts = new ApprovalPrompts()
    const said: string[] = []
    const gate = new PermissionGate(permissionService(async (input) => {
      await prompts.asked({ sessionID: input.sessionID, action: input.action, resources: input.resources })
    }), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
      prompts,
      announce: async (text) => { said.push(text) },
    })

    await gate.approve({ action: "capture", summary: "Create one work item" })
    assert.deepEqual(said, ["🟥 dev-rover▸ approval - capture\n\nCreate one work item"])
  })

  it("treats a rejection or a `deny` as a no, never as an error", async () => {
    const prompts = new ApprovalPrompts()
    const said: string[] = []
    const rejected = new PermissionGate(permissionService(async (input) => {
      await prompts.asked({ sessionID: input.sessionID, action: input.action, resources: input.resources })
      throw new Error("the human denied the permission")
    }), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
      prompts,
      announce: async (text) => { said.push(text) },
    })
    assert.equal(await rejected.approve({ action: "push", taskId: "DR-1", summary: "Push it" }), false)
    assert.equal(said.length, 1, "the prompt that was rejected still announced itself")

    const denied = new PermissionGate(permissionService(async () => { throw new Error("denied by a rule") }), {
      sessionID: "ses_gate" as AssertInput["sessionID"],
      prompts,
      announce: async (text) => { said.push(text) },
    })
    assert.equal(await denied.approve({ action: "push", taskId: "DR-2", summary: "Push it" }), false)
    assert.equal(said.length, 1, "a `deny` refuses without a prompt, so nothing is announced")
  })
})
