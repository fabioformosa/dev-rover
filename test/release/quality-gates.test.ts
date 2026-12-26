import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

test("the test-budget gate thresholds and package script stay unchanged", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["test:budget"], "node scripts/test-budget.ts")
  const budget = read("scripts/test-budget.ts")
  assert.match(budget, /name: "unit"[\s\S]*?wall: Number\(process\.env\.DEV_ROVER_BUDGET_UNIT \?\? 30_000\)[\s\S]*?share: 0\.4/)
  assert.match(budget, /name: "contract"[\s\S]*?wall: Number\(process\.env\.DEV_ROVER_BUDGET_CONTRACT \?\? 150_000\)/)
  assert.match(budget, /name: "plugin"[\s\S]*?wall: Number\(process\.env\.DEV_ROVER_BUDGET_PLUGIN \?\? 600_000\)/)
  assert.match(budget, /if \(unit\.wall > unit\.budget\)/)
  assert.match(budget, /if \(unit\.share < 0\.4\)/)
  assert.match(budget, /if \(tier\.wall > tier\.budget\)/)
  assert.doesNotMatch(budget, /process\.exit\(0\)\s*\/\/ bypass/i)
})
