import assert from "node:assert/strict"
import { test } from "node:test"
import { hash } from "../../scripts/suite-lock.ts"

test("suite lock hashes distinguish supplementary Unicode characters", () => {
  assert.notEqual(hash("repo-😀"), hash("repo-😁"))
  assert.equal(hash("abc"), "17862")
})
