import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { COMMANDS } from "../../src/command/catalog.ts"
import type { EffectiveConfig } from "../../src/gui/effective.ts"
import { buildHelpView } from "../../src/gui/help-view.ts"

const configured: EffectiveConfig = {
  unavailable: undefined,
  releaseParams: { kind: "snapshot" },
  values: new Map([
    ["drive_mode.default", { value: "cruise", source: ".dev-rover/config.jsonc" }],
    ["run.reviewers", { value: "code,test", source: ".dev-rover/config.jsonc" }],
  ]),
}

describe("buildHelpView", () => {
  it("hides the view for drafts without a dev-rover command", () => {
    assert.equal(buildHelpView("explain the exporter", configured).shown, false)
  })

  it("covers the command's arguments and distinguishes draft and effective values", () => {
    const view = buildHelpView("/dev-rover run ABC-1 --drive-mode eco", configured)
    assert.equal(view.shown, true)
    assert.equal(view.command?.name, "run")

    const drive = view.arguments.find((argument) => argument.name === "--drive-mode")
    assert.ok(drive)
    assert.equal(drive.explicit, "eco")
    assert.deepEqual(drive.effective, { available: true, value: "cruise", source: ".dev-rover/config.jsonc" })

    const reviewers = view.arguments.find((argument) => argument.name === "--reviewers")
    assert.equal(reviewers?.explicit, undefined)
    assert.deepEqual(reviewers?.effective, { available: true, value: "code,test", source: ".dev-rover/config.jsonc" })
  })

  it("marks a valueless flag that is in the draft without inventing a value", () => {
    const view = buildHelpView("/dev-rover run ABC-1 --yes", configured)
    const yes = view.arguments.find((argument) => argument.name === "--yes")
    assert.ok(yes)
    assert.equal(yes.inDraft, true)
    assert.equal(yes.explicit, undefined)
  })

  it("reports an unavailable effective value with its reason", () => {
    const unavailable: EffectiveConfig = {
      values: new Map(),
      releaseParams: {},
      unavailable: "dev-rover is not configured for this project: run /dev-rover setup",
    }
    const view = buildHelpView("/dev-rover run ABC-1", unavailable)
    const drive = view.arguments.find((argument) => argument.name === "--drive-mode")
    assert.deepEqual(drive?.effective, {
      available: false,
      reason: "dev-rover is not configured for this project: run /dev-rover setup",
    })
  })

  it("keeps help readable but blocks editing for unsafe drafts", () => {
    const view = buildHelpView("/dev-rover run ABC-1 @src/export.ts", configured)
    assert.equal(view.shown, true)
    assert.equal(view.canEdit, false)
    assert.match(view.restriction ?? "", /mention/i)
    assert.ok(view.arguments.length > 0)
  })

  it("lists the draft's release parameters and the configured values without a fixed name list", () => {
    const view = buildHelpView("/dev-rover run ABC-1 --release.kind=release", configured)
    const param = view.releaseParams.find((entry) => entry.name === "kind")
    assert.ok(param)
    assert.equal(param.explicit, "release")
    assert.equal(param.effective, "snapshot")
    assert.ok(view.releaseNote.includes("release logic"))
  })

  it("offers release parameters for run only", () => {
    for (const draft of ["/dev-rover plan ABC-1", "/dev-rover doctor", "/dev-rover setup", "/dev-rover status"]) {
      const view = buildHelpView(draft, configured)
      assert.deepEqual(view.releaseParams, [], draft)
    }

    const run = buildHelpView("/dev-rover run ABC-1", configured)
    assert.equal(run.releaseParams.some((entry) => entry.name === "kind"), true)
  })

  it("lists every catalogued command read-only for a bare /dev-rover draft", () => {
    const view = buildHelpView("/dev-rover", configured)
    assert.equal(view.shown, true)
    assert.equal(view.canEdit, false)
    assert.equal(view.arguments.length, 0)
    assert.deepEqual(view.commands?.map((entry) => entry.name), COMMANDS.map((entry) => entry.name))
    assert.ok(view.commands?.every((entry) => entry.summary.length > 0))
    assert.ok(view.restriction)
  })

  it("shows each finite flag value with its description", () => {
    const view = buildHelpView("/dev-rover run ABC-1", configured)
    const drive = view.arguments.find((argument) => argument.name === "--drive-mode")
    assert.ok(drive?.values)
    assert.equal(drive.values.length > 0, true)
    assert.ok(drive.values.every((value) => value.description.length > 0))
    assert.equal(drive.kind, "string")
  })

  it("describes every command it is asked about", () => {
    for (const draft of ["/dev-rover bot", "/dev-rover explore new idea", "/dev-rover plan ABC-1", "/dev-rover status", "/dev-rover setup chat", "/dev-rover init", "/dev-rover doctor", "/dev-rover config", "/dev-rover help"]) {
      const view = buildHelpView(draft, configured)
      assert.equal(view.shown, true, draft)
      assert.ok(view.command?.usage, draft)
      assert.ok(view.arguments.length > 0 || ["doctor", "bot"].includes(view.command?.name ?? ""), draft)
    }
  })
})
