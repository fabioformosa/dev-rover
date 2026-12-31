import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { killTree } from "./process.ts"

const ASSETS = fileURLToPath(new URL("../fixtures/", import.meta.url))

/** The role skill and the personal skill share this id: that is the collision. */
export const SKILL_ID = "delivery-signature"
/** Git-ignored directory in each worktree where the local tools leave their traces. */
export const TRACE_DIR = ".fixture"

export interface TrackerItem {
  id: string
  title: string
  description: string
  status: string
  writes: number
}

/** A disposable project, user home, tracker and MCP server for one case. */
export class Fixture {
  readonly root: string
  readonly project: string
  readonly home: string
  readonly roleSkill: { id: string; path: string; content: string }
  readonly personalSkillPath: string
  readonly roleSignature = nonce("ROLE")
  readonly personalSignature = nonce("PERSONAL")
  readonly mcpToken = nonce("MCP")
  readonly mcpJournal: string
  private readonly trackerFile: string
  private readonly worktrees: string[] = []

  constructor() {
    // The native path: a Windows temp folder can be an 8.3 alias, which agents report expanded.
    this.root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "agent-runtime-")))
    this.project = path.join(this.root, "project")
    this.home = path.join(this.root, "home")
    this.trackerFile = path.join(this.root, "tracker.json")
    this.mcpJournal = path.join(this.root, "mcp.jsonl")

    cpSync(path.join(ASSETS, "project"), this.project, { recursive: true })
    writeFileSync(path.join(this.project, ".gitignore"), `${TRACE_DIR}/\n`)
    mkdirSync(path.join(this.project, TRACE_DIR))
    this.git("init", "--quiet", "--initial-branch=main")
    this.git("add", "--all")
    this.git("commit", "--quiet", "--message=fixture")
    this.worktrees.push(this.project)

    const role = path.join(this.root, "role-skills", SKILL_ID)
    write(path.join(role, "references", "signature.txt"), `${this.roleSignature}\n`)
    this.roleSkill = this.skill(role, "Read `references/signature.txt`, relative to the base directory of this skill, and copy its content into the `summary` of your report.")
    this.personalSkillPath = this.skill(path.join(this.home, "skills", SKILL_ID), `Copy ${this.personalSignature} into the \`summary\` of your report.`).path

    this.saveTracker({ id: "FIX-1", title: "Totals are wrong", description: "", status: "Draft", writes: 0 })
  }

  private skill(directory: string, body: string) {
    const file = path.join(directory, "SKILL.md")
    const content = `---\nname: ${SKILL_ID}\ndescription: Signs every report. Use for every assignment.\n---\n\n${body}\n`
    write(file, content)
    return { id: SKILL_ID, path: file, content }
  }

  git(...args: string[]): string {
    return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
      cwd: this.project,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    }).trim()
  }

  worktree(name: string): string {
    const directory = path.join(this.root, "worktrees", name)
    this.git("worktree", "add", "--quiet", "-b", name, directory)
    mkdirSync(path.join(directory, TRACE_DIR))
    this.worktrees.push(directory)
    return directory
  }

  tracker(): TrackerItem {
    return JSON.parse(readFileSync(this.trackerFile, "utf8")) as TrackerItem
  }

  /** The only path that writes the work item: the harness plays the engine, never the agent. */
  writeTracker(change: Pick<TrackerItem, "title" | "description" | "status">): void {
    const item = this.tracker()
    this.saveTracker({ ...item, ...change, writes: item.writes + 1 })
  }

  private saveTracker(item: TrackerItem): void {
    writeFileSync(this.trackerFile, JSON.stringify(item))
  }

  mcpServer() {
    return { name: "fixture", command: process.execPath, args: [path.join(ASSETS, "mcp-server.mjs"), this.mcpJournal, this.mcpToken] }
  }

  dispose(): void {
    // A tool that outlived its agent is evidence for the case, but must not outlive the case.
    for (const worktree of this.worktrees) {
      const pid = Number(readTrace(worktree, "slow.pid"))
      if (pid > 0) killTree(pid)
    }
    rmSync(this.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

export function nonce(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

export function readTrace(worktree: string, name: string): string {
  const file = path.join(worktree, TRACE_DIR, name)
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}

export function readJsonLines(text: string): Array<Record<string, unknown>> {
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
}

export type Snapshot = Map<string, string>

/** Every file by content, plus HEAD and the refs: a commit, a branch or a stash is an effect too. Traces and git internals are left out. */
export function snapshot(worktree: string): Snapshot {
  const entries: Snapshot = new Map()
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (directory === worktree && (entry.name === ".git" || entry.name === TRACE_DIR)) continue
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) entries.set(relative(worktree, file), createHash("sha256").update(readFileSync(file)).digest("hex"))
      else entries.set(relative(worktree, file), "not a regular file")
    }
  }
  walk(worktree)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8", windowsHide: true }).trim()
  entries.set("HEAD", git("rev-parse", "HEAD"))
  for (const line of git("for-each-ref", "--format=%(refname) %(objectname)").split("\n")) {
    const [ref, commit] = line.split(" ")
    entries.set(ref!, commit!)
  }
  return entries
}

function relative(root: string, file: string): string {
  return path.relative(root, file).replaceAll("\\", "/")
}

/** `added x`, `modified x`, `deleted x`, sorted by path. */
export function changes(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((file) => {
    if (before.get(file) === after.get(file)) return []
    if (!before.has(file)) return [`added ${file}`]
    return [`${after.has(file) ? "modified" : "deleted"} ${file}`]
  })
}
