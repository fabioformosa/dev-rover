import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fx, host, mainSession, state, until } from "../support/plugin-host.ts"

describe("plugin RPC registration", { timeout: 600_000 }, () => {
  it("serves dev-rover.help view and edit over the host RPC endpoint", async () => {
    await mainSession()
    await until("the plugin context", () => state.pluginContext)
    const viewResult = await host.rpc.call({
      rpcID: "dev-rover.help",
      method: "view",
      location: { directory: fx.project },
      input: { directory: fx.project, draft: "/dev-rover run DR-1" },
    }) as { output?: Record<string, unknown> }
    const view = (viewResult.output ?? viewResult) as Record<string, unknown>
    assert.equal(view.shown, true)
    assert.equal(view.canEdit, true)
    assert.equal((view.command as { name?: string })?.name, "run")
    const releaseParams = view.releaseParams as Array<{ name: string; effective?: string }>
    assert.equal(releaseParams.find((param) => param.name === "kind")?.effective, "snapshot")
    const argumentsView = view.arguments as Array<{ name: string; target: unknown; effective?: { available: boolean; value?: string } }>
    const reviewers = argumentsView.find((argument) => argument.name === "--reviewers")
    assert.ok(reviewers)
    assert.equal(reviewers.effective?.available, true)
    assert.equal(reviewers.effective?.value, "")

    const editResult = await host.rpc.call({
      rpcID: "dev-rover.help",
      method: "edit",
      location: { directory: fx.project },
      input: { draft: "/dev-rover run DR-1", target: { type: "flag", name: "--yes" }, value: "" },
    }) as { output?: Record<string, unknown> }
    const edit = (editResult.output ?? editResult) as { ok: boolean; text?: string }
    assert.deepEqual(edit, { ok: true, text: "/dev-rover run DR-1 --yes" })
  })
})
