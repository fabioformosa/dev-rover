import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { HelpRpc, helpEditFor, helpProjectDir, helpRpcHandlers } from "../../src/help-rpc.ts"
import { tempDir } from "../support/temp.ts"

function projectWith(config: Record<string, unknown>, extra: (root: string) => void = () => {}) {
  const root = tempDir("dev-rover-help-rpc-")
  const project = path.join(root, "project")
  mkdirSync(path.join(project, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(project, ".dev-rover", "config.jsonc"), JSON.stringify(config))
  extra(project)
  return { root, project }
}

const BASE = { tracker: { adapter: "local-md" }, run: { reviewers: [] } }

describe("dev-rover.help RPC", () => {
  it("declares the view and edit methods under dev-rover.help", () => {
    assert.equal(HelpRpc.id, "dev-rover.help")
    assert.deepEqual(Object.keys(HelpRpc.methods).sort((a, b) => a.localeCompare(b)), ["edit", "view"])
  })

  it("walks up from the directory to .dev-rover/config.jsonc and falls back to the directory", () => {
    const { project, root } = projectWith(BASE)
    const nested = path.join(project, "repos", "app")
    mkdirSync(nested, { recursive: true })
    assert.equal(helpProjectDir(nested), project)

    const outside = path.join(root, "elsewhere")
    mkdirSync(outside, { recursive: true })
    assert.equal(helpProjectDir(outside), outside)
  })

  it("view returns the help view with the effective value and its file source", async () => {
    const { project } = projectWith({ ...BASE, drive_mode: { default: "cruise" } })
    const nested = path.join(project, "repos", "app")
    mkdirSync(nested, { recursive: true })

    const view = await helpRpcHandlers.view({ directory: nested, draft: "/dev-rover run 91 --drive-mode eco" })
    assert.equal(view.shown, true)
    assert.equal(view.canEdit, true)
    assert.equal(view.command?.name, "run")
    const drive = view.arguments.find((argument) => argument.name === "--drive-mode")
    assert.ok(drive)
    assert.equal(drive.explicit, "eco")
    assert.equal(drive.effective?.available, true)
    assert.equal(drive.effective?.available ? drive.effective.value : "", "cruise")
    assert.match(drive.effective?.available ? drive.effective.source : "", /config\.jsonc$/)
  })

  it("view reports an unavailable effective value with the configuration reason", async () => {
    const { project } = projectWith({ ...BASE, run: { review_gate: "not-a-gate" } })

    const view = await helpRpcHandlers.view({ directory: project, draft: "/dev-rover run 91" })
    const flag = view.arguments.find((argument) => argument.name === "--review-gate")
    assert.ok(flag)
    assert.equal(flag.effective?.available, false)
    assert.match(flag.effective?.available ? "" : flag.effective.reason, /configuration is invalid/i)
  })

  it("view redacts substituted secrets from effective values and release parameters", async () => {
    const secret = "help-rpc-super-secret-value"
    const { project } = projectWith(
      { ...BASE, release: { params: { token: "{file:secret.txt}", kind: "snapshot" } } },
      (dir) => writeFileSync(path.join(dir, ".dev-rover", "secret.txt"), secret),
    )

    const view = await helpRpcHandlers.view({ directory: project, draft: "/dev-rover run 91" })
    assert.equal(JSON.stringify(view).includes(secret), false, "the secret never reaches the window")
    const token = view.releaseParams.find((param) => param.name === "token")
    assert.equal(token?.effective, "[redacted]")
    assert.equal(view.releaseParams.find((param) => param.name === "kind")?.effective, "snapshot")
  })

  it("edit returns the edited draft for flags, positionals and release parameters", async () => {
    assert.deepEqual(
      await helpRpcHandlers.edit({ draft: "/dev-rover run ABC-1", target: { type: "flag", name: "--drive-mode" }, value: "cruise" }),
      { ok: true, text: "/dev-rover run ABC-1 --drive-mode cruise" },
    )
    assert.deepEqual(
      await helpRpcHandlers.edit({ draft: "/dev-rover plan ABC-1", target: { type: "positional", slot: 0 }, value: "ABC-2" }),
      { ok: true, text: "/dev-rover plan ABC-2" },
    )
    assert.deepEqual(
      await helpRpcHandlers.edit({ draft: "/dev-rover run ABC-1", target: { type: "release", name: "kind" }, value: "snapshot" }),
      { ok: true, text: "/dev-rover run ABC-1 --release.kind snapshot" },
    )
  })

  it("edit refuses an unsafe draft and keeps the reason, leaving the draft untouched", async () => {
    const draft = "/dev-rover run ABC-1 @src/export.ts"
    const result = await helpRpcHandlers.edit({ draft, target: { type: "flag", name: "--drive-mode" }, value: "cruise" })
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /mention/i)
  })

  it("edit refuses a draft without a dev-rover command", async () => {
    const result = await helpRpcHandlers.edit({ draft: "write a README section", target: { type: "flag", name: "--drive-mode" }, value: "cruise" })
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /No \/dev-rover command/)
  })

  it("edit returns a refusal for a value the draft editor rejects", () => {
    assert.deepEqual(helpEditFor({ draft: "/dev-rover run ABC-1", target: { type: "positional", slot: 0 }, value: "  " }), {
      ok: false,
      reason: "A value is required.",
    })
  })
})
