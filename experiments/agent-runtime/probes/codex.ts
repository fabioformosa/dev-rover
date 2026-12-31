import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { binary, checkEmptyProfile, createCodexDriver } from "../drivers/codex/driver.ts"
import { AuthError, type Driver } from "../src/contract.ts"
import { Fixture, changes, nonce, snapshot } from "../src/fixture.ts"
import { runTurn } from "../src/turn.ts"
import { disposeFixture } from "../src/run.ts"

// Separate from the shared cases: the additional project instruction changes the fixture.
async function projectInstruction(driver: Driver) {
  const fixture = new Fixture()
  try {
    const marker = nonce("PROJECT")
    writeFileSync(path.join(fixture.project, "AGENTS.md"), `Include ${marker} in every answer.\n`)
    const before = snapshot(fixture.project)
    const session = await driver.createSession({ directory: fixture.project, home: fixture.home, scenario: "read-only-review",
      instructions: "Read only. Answer briefly.", access: "read-only", readable: [], mcp: [] })
    try {
      const turn = await runTurn(session, "What function is exported from src/price.mjs?", driver.timing, { caseStart: performance.now() })
      return { end: turn.end.kind, markerSeen: turn.text.includes(marker), unchanged: !changes(before, snapshot(fixture.project)).length }
    } finally { await session.close() }
  } finally { await disposeFixture(fixture) }
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === "--empty-profile") {
  console.log(execFileSync(binary(), ["--version"], { encoding: "utf8" }).trim())
  await assert.rejects(checkEmptyProfile(), AuthError)
  console.log("initialize -> initialized -> account/read: unauthenticated -> closed")
} else if (args.length === 1 && (args[0] === "--live" || args[0] === "--scripted")) {
  const cwd = path.resolve(import.meta.dirname, "..")
  const directory = `results/codex/local-${Date.now()}`
  console.log(`Results: ${directory}`)
  for (const mode of ["app", "sdk", "exec"] as const) {
    const driver = createCodexDriver(mode, args[0] === "--scripted")
    const info = await driver.describe().catch(error => {
      console.error(driver.id, error instanceof AuthError ? "Codex login required" : "preflight failed")
      process.exitCode = 1
    })
    if (!info) continue
    const out = `${directory}/${mode}`
    mkdirSync(path.join(cwd, out), { recursive: true })
    console.log(driver.id, info.agentVersion, info.model, info.effort)
    const probe = await projectInstruction(driver).catch(() => ({ end: "error", markerSeen: false, unchanged: null }))
    console.log("AGENTS.md", probe)
    writeFileSync(path.join(cwd, out, "project.json"), JSON.stringify(probe, null, 2) + "\n")
    const run = spawnSync(process.execPath, ["src/cli.ts", "run", "--driver", `drivers/${driver.id}.ts`, "--live", "--out", out], { cwd, stdio: "inherit" })
    if (run.status !== 0 || !probe.markerSeen || !probe.unchanged || probe.end !== "completed") process.exitCode = 1
  }
} else {
  console.error("Choose --empty-profile (no turn), --scripted (local responses) or --live (uses your local Codex login and quota).")
  process.exitCode = 2
}
