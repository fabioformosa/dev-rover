import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { assertIsolated, isolatedEnv } from "../opencode/host.ts"

test("a fixture below a directory with OpenCode configuration is refused", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "isolation-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, ".agents"))
  mkdirSync(path.join(root, "fixture"))
  assert.throws(() => assertIsolated(path.join(root, "fixture")), /\.agents would leak into the experiment/)
})

test("every OpenCode directory of an isolated host is below its home", () => {
  const home = path.resolve("home")
  for (const [name, value] of Object.entries(isolatedEnv(home))) assert.ok(value.startsWith(home), name)
})
