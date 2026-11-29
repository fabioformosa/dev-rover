import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { reapLogs, tempDir } from "./temp.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** A check log of the given age, under `<root>/<branch>/`: the layout `ShellChecks` writes. */
function writeLog(root: string, branch: string, name: string, ageMs: number): string {
  const dir = path.join(root, branch)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  writeFileSync(file, "$ npm test\nexit 0\n")
  const when = new Date(Date.now() - ageMs)
  utimesSync(file, when, when)
  return file
}

describe("reapLogs", () => {
  it("removes the logs of a run that ended more than a day ago, and the branch folder it empties", () => {
    const root = path.join(tempDir(), "logs")
    const old = writeLog(root, "task-1", "unit-1700000000000.log", DAY + HOUR)
    const fresh = writeLog(root, "task-2", "unit-1700000000000.log", HOUR)
    assert.equal(reapLogs({ logDir: root }), 1)
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(path.dirname(old)), false)
    assert.equal(existsSync(fresh), true)
  })

  it("keeps a log a run may still be writing, and every file that is not a log", () => {
    const root = path.join(tempDir(), "logs")
    const young = writeLog(root, "task-1", "unit.log", 29 * MINUTE)
    const notes = writeLog(root, "task-1", "notes.txt", DAY + HOUR)
    assert.equal(reapLogs({ logDir: root }), 0)
    assert.equal(existsSync(young), true)
    assert.equal(existsSync(notes), true)
  })

  it("stops at max, leaving the rest for the next run", () => {
    const root = path.join(tempDir(), "logs")
    for (const name of ["a", "b", "c"]) writeLog(root, "task-1", `${name}.log`, DAY + HOUR)
    assert.equal(reapLogs({ logDir: root, max: 2 }), 2)
    assert.equal(readdirSync(path.join(root, "task-1")).length, 1)
  })

  it("honours an explicit age", () => {
    const root = path.join(tempDir(), "logs")
    const log = writeLog(root, "task-1", "unit.log", 2 * HOUR)
    assert.equal(reapLogs({ logDir: root, ageMs: HOUR }), 1)
    assert.equal(existsSync(log), false)
  })

  it("does nothing when no check has run on this machine", () => {
    assert.equal(reapLogs({ logDir: path.join(tempDir(), "logs") }), 0)
  })
})
