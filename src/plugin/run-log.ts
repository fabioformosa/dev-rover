import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/**
 * Where a card writes: one line per milestone, in the order the run produces them.
 *
 * The card of a `dev_rover_run` call is an ephemeral event (`session.tool.progress`): it is shown
 * while the call is open, in the client that receives it, and it is never stored. A tab that was
 * closed, or a run looked at after the fact, therefore shows an empty card — and a resumed run
 * starts from nothing, because nothing of the previous turn survived. This file is the durable
 * copy: the human can read it while a long check runs and after the run is over.
 */
export interface RunLogPort {
  readonly path: string
  /** Appends a line. Never throws: the log is not a reason for a run to fail. */
  write(line: string): void
  /** The last `count` lines, for a run that resumes. */
  tail(count: number): string[]
}

/** One file per work item, kept across resumes: `%TEMP%/dev-rover/runs/MOSS-0000.log`. */
export class RunLog implements RunLogPort {
  readonly path: string

  constructor(taskId: string, directory = join(tmpdir(), "dev-rover", "runs")) {
    this.path = join(directory, `${safeName(taskId)}.log`)
  }

  write(line: string): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, `${line}\n`)
    } catch {
      // A read-only temp directory must not stop the run it was meant to describe.
    }
  }

  tail(count: number): string[] {
    try {
      const lines = readFileSync(this.path, "utf8").split("\n").filter((line) => line.trim() !== "")
      return lines.slice(-count).map((line) => (line.length > 400 ? `${line.slice(0, 399)}…` : line))
    } catch {
      return []
    }
  }
}

function safeName(taskId: string): string {
  const name = taskId.replace(/[^A-Za-z0-9._-]+/g, "-")
  let start = 0
  let end = name.length
  while (start < end && name[start] === "-") start++
  while (end > start && name[end - 1] === "-") end--
  return name.slice(start, end) || "run"
}
