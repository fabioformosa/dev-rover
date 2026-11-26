import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { STOPPED_BY_HUMAN } from "../../src/engine/engine.ts"
import { beaconLabel, beaconTitle, Notifier } from "../../src/plugin/notify.ts"

describe("session beacon", () => {
  it("keeps four icons and shows the detail only while the run works or waits", () => {
    assert.equal(beaconTitle("running", "ABC-1", "Wire the label", "review #2"), "⚙️ ABC-1 · review #2 · Wire the label")
    assert.equal(beaconTitle("waiting", "ABC-1", "Wire the label", "merge approval"), "🟥 ABC-1 · merge approval · Wire the label")
    assert.equal(beaconTitle("paused", "ABC-1", "Wire the label", "stopped"), "⏸️ ABC-1 · Wire the label")
    assert.equal(beaconTitle("done", "ABC-1", "Wire the label"), "✅ ABC-1 · Wire the label")
    assert.equal(beaconTitle("running", "ABC-1", undefined, "starting"), "⚙️ ABC-1 · starting")
  })

  it("shortens the work item title to six words", () => {
    assert.equal(beaconLabel("  Say   hello "), "Say hello")
    assert.equal(beaconLabel("Wire the shared label snapshot into sample order"), "Wire the shared label snapshot into…")
    assert.ok(beaconLabel("Averyveryverylongwordthatkeepsgoingandgoingandgoingforever").length <= 50)
  })

  it("maps run events to the four states", async () => {
    const titles: string[] = []
    const notifier = new Notifier({ session: { update: async ({ title }: { title: string }) => void titles.push(title), synthetic: async () => ({}) } } as never, "ses")
    notifier.label("ABC-1", "Say hello")
    const observe = notifier.observer("ABC-1")
    observe({ type: "step", step: "dev", turn: 1, phase: "pre-merge", leg: 1 })
    observe({ type: "step", step: "pullRequest", turn: 1, phase: "pre-merge", leg: 1 })
    observe({ type: "gate", action: "merge", approved: true })
    observe({ type: "stopped", reason: "checks failed", mainRed: true })
    observe({ type: "stopped", reason: STOPPED_BY_HUMAN, mainRed: false })
    observe({ type: "done" })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(titles, [
      "⚙️ ABC-1 · development #1 · Say hello",
      "🟥 ABC-1 · pull request to merge · Say hello",
      "⚙️ ABC-1 · merge approved · Say hello",
      "🟥 ABC-1 · MAIN IS RED · Say hello",
      "⏸️ ABC-1 · Say hello",
      "✅ ABC-1 · Say hello",
    ])
  })
})
