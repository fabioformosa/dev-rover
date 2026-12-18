import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, basename, dirname } from "node:path"
import { describe, it } from "node:test"
import { RunLog } from "../../src/plugin/run-log.ts"

describe("the run log", () => {
  const directory = () => mkdtempSync(join(tmpdir(), "dev-rover-run-log-"))

  it("appends the lines in order, in one file per work item", () => {
    const dir = directory()
    const log = new RunLog("ABC-1", dir)
    log.write("09:00 ▶️ dev-rover▸ run ABC-1 - checks")
    log.write("09:01 ▶️ dev-rover▸ checks - running checks: npm test")
    assert.equal(log.path, join(dir, "ABC-1.log"))
    assert.equal(readFileSync(log.path, "utf8"), "09:00 ▶️ dev-rover▸ run ABC-1 - checks\n09:01 ▶️ dev-rover▸ checks - running checks: npm test\n")
    new RunLog("ABC-2", dir).write("09:02 ▶️ dev-rover▸ run ABC-2 - development, turn 1")
    assert.equal(log.tail(5).join("|"), "09:00 ▶️ dev-rover▸ run ABC-1 - checks|09:01 ▶️ dev-rover▸ checks - running checks: npm test")
  })

  it("gives back the last lines, and nothing at all from a file that is not there", () => {
    const log = new RunLog("ABC-1", directory())
    assert.deepEqual(log.tail(10), [])
    for (const line of ["one", "two", "three"]) log.write(line)
    assert.deepEqual(log.tail(2), ["two", "three"])
  })

  it("keeps the work item inside one file name, never a path of its own", () => {
    const dir = directory()
    const log = new RunLog("../escape/../ABC-1", dir)
    assert.equal(dirname(log.path), dir)
    assert.doesNotMatch(basename(log.path), /[\\/]/)
    assert.match(basename(log.path), /ABC-1\.log$/)
  })

  it("strips leading and trailing hyphens and uses a fallback for an empty name", () => {
    const dir = directory()
    assert.equal(basename(new RunLog("--ABC-1--", dir).path), "ABC-1.log")
    assert.equal(basename(new RunLog("///", dir).path), "run.log")
  })
})
