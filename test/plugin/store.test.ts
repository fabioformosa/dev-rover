import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { PluginStore, type KeyValue } from "../../src/plugin/store.ts"
import type { PullRecord } from "../../src/engine/types.ts"

/** The plugin storage of one machine: a map that outlives the store instances over it. */
function storage(): KeyValue & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  const storage = {
    values,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: never) {
      values.set(key, value)
    },
    async scan(options: { prefix: string; after?: string; limit?: number }) {
      const entries = [...values.entries()]
        .filter(([key]) => key.startsWith(options.prefix))
        .map(([key, value]) => ({ key, value }))
      return { entries: options.limit === undefined ? entries : entries.slice(0, options.limit) }
    },
  }
  return storage
}

function record(number: number, seenAt = "2026-01-01T00:00:00.000Z"): PullRecord {
  return {
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    headSha: "a".repeat(40),
    commentIds: ["issue:1"],
    seenAt,
  }
}

describe("plugin store: pull request records", () => {
  it("keeps two pull requests apart and reads both back after a restart", async () => {
    const disk = storage()
    const before = new PluginStore(disk, "project1")
    await before.savePull(record(7))
    await before.savePull(record(9, "2026-01-02T00:00:00.000Z"))
    // A second instance over the same storage is dev-rover after the OpenCode process restarted.
    const after = new PluginStore(disk, "project1")
    assert.deepEqual(await after.loadPull("acme/app", 7), record(7))
    assert.deepEqual(await after.loadPull("acme/app", 9), record(9, "2026-01-02T00:00:00.000Z"))
    assert.deepEqual([...disk.values.keys()], [
      "projects/project1/prs/acme/app/7",
      "projects/project1/prs/acme/app/9",
    ])
  })

  it("answers nothing for a pull request it has never seen", async () => {
    const store = new PluginStore(storage(), "project1")
    assert.equal(await store.loadPull("acme/app", 7), undefined)
  })

  it("keys the repository without regard to letter case", async () => {
    const disk = storage()
    const store = new PluginStore(disk, "project1")
    await store.savePull(record(7))
    assert.deepEqual(await new PluginStore(disk, "project1").loadPull("ACME/App", 7), record(7))
  })
})

describe("plugin store: automatic plan recordings", () => {
  it("answers an empty log when none exists and refuses a malformed recording", async () => {
    const disk = storage()
    const store = new PluginStore(disk, "project1")
    assert.deepEqual(await store.loadAutoPlanLog("DR-1", "ses_plan"), [])
    await disk.set("projects/project1/auto-plan-log/DR-1/ses_plan", "not a log" as never)
    await assert.rejects(() => store.loadAutoPlanLog("DR-1", "ses_plan"), /recording/)
  })
})
