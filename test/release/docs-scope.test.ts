import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

test("testing docs cover reuse, slots, timing refresh, changed-test mapping and the CI layout", () => {
  const contributing = read("CONTRIBUTING.md")
  const reference = read("docs/reference.md")
  const design = read("docs/design.md")
  for (const [name, text] of [["CONTRIBUTING.md", contributing], ["docs/reference.md", reference], ["docs/design.md", design]] as const) {
    assert.match(text, /reuse/i, `${name} documents green-result reuse`)
    assert.match(text, /slot/i, `${name} documents the machine-wide slot pool`)
    assert.match(text, /test:timings|refresh-shard-timings/i, `${name} documents timing refresh`)
    assert.match(text, /test:changed/, `${name} documents changed-test mapping`)
    assert.match(text, /ci\.yml|CI /, `${name} documents the CI layout`)
  }
  assert.match(contributing, /DEFAULT_WEIGHT_MS/)
  assert.match(reference, /coverage\/web\/lcov\.info/)
  assert.match(design, /coverage merge|coverage artifacts|merges coverage/i)
})
