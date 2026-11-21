import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { loadConfig } from "../../src/config/index.ts"
import { detectChecks, initDriveModes, initRepo, proposeDriveModes, type OfferedModel } from "../../src/plugin/init.ts"

const efforts = ["low", "medium", "high", "xhigh"]

describe("init: check detection", () => {
  it("suggests Gradle's conventional verification task without assuming Java compilation tasks", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dev-rover-gradle-"))
    writeFileSync(path.join(dir, "build.gradle.kts"), "")
    assert.deepEqual(detectChecks(dir), [{ id: "gradle-check", run: "gradle check" }])

    const wrapper = process.platform === "win32" ? "gradlew.bat" : "./gradlew"
    writeFileSync(path.join(dir, wrapper), "")
    writeFileSync(path.join(dir, "package.json"), '{"scripts":{"test":"my-custom-test"}}')
    assert.deepEqual(detectChecks(dir), [{ id: "test", run: "npm test" }, { id: "gradle-check", run: `${wrapper} check` }])

    await initRepo(dir)
    assert.match(readFileSync(path.join(dir, ".dev-rover", "repo.jsonc"), "utf8"), /https:\/\/dev-rover\.ai\/repo\.schema\.json/)
  })

  it("does not propose make test for a Makefile without a test target", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dev-rover-make-"))
    const file = path.join(dir, "Makefile")
    writeFileSync(file, "test := value\nbuild:\n\t@echo building")
    assert.deepEqual(detectChecks(dir), [])
    writeFileSync(file, "test: build\n\t@echo testing")
    assert.deepEqual(detectChecks(dir), [{ id: "test", run: "make test" }])
  })
})

describe("init: drive modes", () => {
  it("proposes, by price, the cheapest model of the session's provider for eco and the dearest for expedition", () => {
    const models: OfferedModel[] = [
      { providerID: "p", id: "mid", variants: efforts, cost: 10 },
      { providerID: "p", id: "top", variants: efforts, cost: 90 },
      { providerID: "p", id: "small", variants: ["minimal", "medium"], cost: 1 },
      { providerID: "other", id: "cheapest", variants: [], cost: 0.1 },
    ]

    assert.deepEqual(proposeDriveModes(models, { providerID: "p", id: "mid" }), {
      eco: "p/small#minimal",
      cruise: "p/mid#medium",
      expedition: "p/top#high",
    })
  })

  it("without prices, proposes the session's model at a growing effort", () => {
    const models: OfferedModel[] = [{ providerID: "p", id: "a", variants: efforts }, { providerID: "p", id: "b", variants: [] }]

    assert.deepEqual(proposeDriveModes(models, { providerID: "p", id: "a" }), { eco: "p/a#low", cruise: "p/a#medium", expedition: "p/a#high" })
    assert.equal(proposeDriveModes([], undefined), undefined)
  })

  it("writes the proposal to a new user configuration, valid and with eco as default; never over an existing one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dev-rover-init-"))
    const user = path.join(dir, "dev-rover", "config.jsonc")
    const proposal = { eco: "p/small#low", cruise: "p/mid#medium", expedition: "p/top#high" }

    assert.match(initDriveModes(user, proposal)[0]!, /^wrote .*eco p\/small#low/)
    const projectDir = path.join(dir, "project")
    mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(projectDir, ".dev-rover", "config.jsonc"), JSON.stringify({ tracker: { adapter: "local-md" } }))
    const { config } = loadConfig({ projectDir, userConfigPath: user })
    assert.deepEqual(config.drive_mode, { default: "eco", ...proposal })

    const before = readFileSync(user, "utf8")
    assert.match(initDriveModes(user, { ...proposal, eco: "p/other" })[0]!, /already in/)
    assert.equal(readFileSync(user, "utf8"), before)
  })

  it("only shows the proposal when the user configuration exists without drive modes", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dev-rover-init-"))
    const user = path.join(dir, "config.jsonc")
    const content = `{ "policy": { "review_gate": "all" } }`
    writeFileSync(user, content)

    const [note] = initDriveModes(user, { eco: "p/a#low", cruise: "p/a#medium", expedition: "p/a#high" })

    assert.match(note!, /has no drive modes; add, and check/)
    assert.match(note!, /"expedition": "p\/a#high"/)
    assert.equal(readFileSync(user, "utf8"), content)
  })
})
