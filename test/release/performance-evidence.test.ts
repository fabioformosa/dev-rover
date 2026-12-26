import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

function seconds(text: string, pattern: RegExp, label: string): number {
  const match = pattern.exec(text)
  assert.ok(match, `missing ${label}`)
  return Number(match[1])
}

test("same-machine measurements record a faster full check:parallel pass and optimized slow paths", () => {
  const design = read("docs/design.md")
  const baselineTotal = seconds(design, /baseline \(ba2a630\) `npm run check:parallel`: total ([\d.]+)s/, "baseline total")
  const postTotal = seconds(design, /post-change `npm run check:parallel`: total ([\d.]+)s/, "post-change total")
  assert.ok(baselineTotal > 0 && postTotal > 0)
  assert.ok(postTotal < baselineTotal, `post-change total ${postTotal}s must be faster than baseline ${baselineTotal}s`)
  for (const check of ["typecheck", "lint", "test-plugin", "test-contract", "test-rest", "test-web", "test-e2e-web"]) {
    assert.match(design, new RegExp(`${check} [\\d.]+s`), `baseline and post-change timings include ${check}`)
  }
  assert.match(design, /test\/ui\/distribution\.test\.ts` 67\.8s -> 60\.3s/)
  assert.match(design, /test\/plugin\/chat\.test\.ts` 60\.6s -> 59\.2s/)

  // The measured improvements come from these concrete harness and slow-file optimizations.
  const pluginHost = read("test/support/plugin-host.ts")
  assert.match(pluginHost, /delay = Math\.min\(50, Math\.round\(delay \* 1\.5\)\)/, "until probes start at 10 ms and back off adaptively")
  assert.match(pluginHost, /sleep\(sessions\.length > 0 \? 50 : 100\)/, "permission polling is quicker while sessions need answers")
  assert.match(pluginHost, /sleep\(scripting \? 10 : 50\)/, "form polling is quicker while a form script is pending")
  assert.match(read("test/support/git.ts"), /if \(!other\)/, "the other-developer clone is created lazily per fixture")
  assert.match(read("test/ui/distribution.test.ts"), /--no-package-lock/, "the distribution install skips the unused package lock")
})
