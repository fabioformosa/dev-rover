import { test } from "node:test"
import assert from "node:assert/strict"
import { checkRelease, lookupFacts } from "../../scripts/release-guards.ts"

const valid = { tag: "v1.2.3", version: "1.2.3", onMain: true, published: false }

test("allows a matching stable unpublished release on main", () => {
  assert.doesNotThrow(() => checkRelease(valid))
})

test("rejects unstable or malformed tags", () => {
  for (const tag of ["v1.2.3-dev.0", "1.2.3", "v01.2.3"]) {
    assert.throws(() => checkRelease({ ...valid, tag }), /stable tag/)
  }
})

test("rejects a version mismatch", () => {
  assert.throws(() => checkRelease({ ...valid, version: "1.2.4" }), /version.*match/)
})

test("rejects a commit outside main", () => {
  assert.throws(() => checkRelease({ ...valid, onMain: false }), /main/)
})

test("rejects an already published version", () => {
  assert.throws(() => checkRelease({ ...valid, published: true }), /published/)
})

test("lookup failures abort except for an npm E404", () => {
  const success = { status: 0, stdout: "", stderr: "" }
  assert.deepEqual(lookupFacts((command, args) => command === "npm"
    ? { status: 1, stdout: JSON.stringify({ error: { code: "E404" } }), stderr: "" }
    : success, valid.version), { onMain: true, published: false })
  assert.throws(() => lookupFacts((command) => command === "npm"
    ? { status: 1, stdout: JSON.stringify({ error: { code: "E500" } }), stderr: "" }
    : success, valid.version), /npm/)
  assert.throws(() => lookupFacts((command) => command === "npm"
    ? { status: null, stdout: JSON.stringify({ error: { code: "E404" } }), stderr: "" }
    : success, valid.version), /npm/)
  assert.throws(() => lookupFacts((_command, args) => args[0] === "fetch"
    ? { status: 1, stdout: "", stderr: "offline" }
    : success, valid.version), /fetch/)
  assert.throws(() => lookupFacts((_command, args) => args[0] === "merge-base"
    ? { status: 128, stdout: "", stderr: "bad revision" }
    : success, valid.version), /merge-base/)
  assert.equal(lookupFacts((_command, args) => args[0] === "merge-base"
    ? { status: 1, stdout: "", stderr: "" }
    : success, valid.version).onMain, false)
})
