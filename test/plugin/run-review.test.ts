import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import type { PullRecord, Workspace } from "../../src/engine/types.ts"
import { SessionWorker } from "../../src/plugin/worker.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"
import {
  REPORT,
  type SessionInfo,
  briefOfRequest,
  childrenOf,
  commandReport,
  fx,
  host,
  launch,
  mainSession,
  messages,
  planned,
  projectKeyOf,
  requestsOf,
  root,
  state,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode - review and rework", { timeout: 1_500_000 }, () => {
  it("denies a build in a review session with the verified evidence, and lets it read the diff", async () => {
    const id = await planned("Review the evidence")
    const sessionID = await mainSession(fx.project, "main")
    const sentinel = path.join(root, "review-sentinel.txt")
    const sentinelPath = sentinel.replaceAll("\\", "/")
    const sentinelCommand = `node -e "require('node:fs').writeFileSync('${sentinelPath}','x')"`
    // The apostrophe in `it's` is literal inside double quotes: it must not pair with the one around
    // `x` and let `${IFS}--output` through. Executed, git log writes the sentinel.
    const quoteTrick = `git log "it's" \${IFS}--output=${sentinelPath} 'x'`
    let reviewer: SessionInfo | undefined
    let coordinator: SessionInfo | undefined
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      const session = await host.session.get({ sessionID: requester })
      const answers = request.body.messages?.filter((message) => message.role === "tool").length ?? 0
      if (session.title?.includes(" · reviewer.code turn #")) {
        reviewer = session
        // Read-only git goes through; anything else would be denied.
        return answers === 0 ? { tool: { name: "shell", input: { command: "git diff HEAD~1 --stat" } } } : { text: REPORT }
      }
      if (session.title?.includes(" · coordinator turn #")) {
        coordinator = session
        // The declared check is already green on this content: a review must neither replay nor run it.
        if (answers === 0) return { tool: { name: "shell", input: { command: "node --version" } } }
        // A build would write this file: the review must never run it, even behind a read-only git command.
        if (answers === 1) return { tool: { name: "shell", input: { command: `git diff && ${sentinelCommand}` } } }
        // A substitution hidden behind a literal apostrophe: it must be denied like any other.
        return answers === 2 ? { tool: { name: "shell", input: { command: quoteTrick } } } : { text: REPORT }
      }
      return { text: REPORT }
    }

    await launch(sessionID, `run ${id} --reviewers=code`)
    await until("the done message", async () => (await messages(sessionID)).some((text) => text.includes(`${id} is done`)))

    assert.ok(reviewer, "the reviewer ran")
    assert.ok(coordinator, "the coordinator ran")
    assert.equal(existsSync(sentinel), false, "the denied command created nothing")
    const toolResults = (session: SessionInfo) =>
      (requestsOf(session.id).at(-1)?.body.messages ?? []).filter((message) => message.role === "tool").map((message) => String(message.content))
    const denied = toolResults(coordinator)
    assert.equal(denied.length, 3)
    assert.match(denied[0]!, /does not run builds or tests/, "the declared check is denied in a review")
    assert.doesNotMatch(denied[0]!, /already passed on exactly the content/, "the review is not answered with a replay")
    assert.match(denied[1]!, /does not run builds or tests/, "the chained build is denied")
    assert.match(denied[1]!, /`verified`/)
    assert.doesNotMatch(denied[1]!, /already passed on exactly the content/)
    assert.match(denied[2]!, /does not run builds or tests/, "the substitution behind a literal apostrophe is denied")
    assert.match(denied[2]!, /`verified`/)
    assert.doesNotMatch(denied[2]!, /already passed on exactly the content/)
    const diff = toolResults(reviewer)
    assert.equal(diff.length, 1)
    assert.doesNotMatch(diff[0]!, /does not run builds or tests/, "read-only git is not denied")
    assert.match(diff[0]!, /\|/, "git diff returned its stat")
    const coordinatorMessages = requestsOf(coordinator.id)
      .flatMap((request) => request.body.messages ?? [])
      .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
      .join("\n")
    assert.match(coordinatorMessages, /"verified":/, "the coordinator's brief carries the green evidence")
  })
  it("lets a pull request reviewer read the head worktree it was handed, and denies the same read to a review role the checkout was not handed", async () => {
    // The pull request lives in its own project: a head reachable only as refs/pull/7/head on origin,
    // a forge module and the configured reviewers. The review's git reads target a worktree outside
    // the trusted project, so they go through OpenCode's external-directory permission.
    const pr = gitFixture("pr-review")
    const author = pr.clone("author")
    mkdirSync(path.join(author, "src"), { recursive: true })
    writeFileSync(path.join(author, "src", "export.ts"), "export const rows: string[] = []\n")
    git(author, "add", ".")
    git(author, "commit", "--quiet", "-m", "Add the export endpoint")
    const head = git(author, "rev-parse", "HEAD")
    git(author, "push", "--quiet", "origin", `${head}:refs/pull/7/head`)

    const roverDir = path.join(pr.project, ".dev-rover")
    mkdirSync(roverDir, { recursive: true })
    const answersFile = path.join(roverDir, "pull.json")
    const forgeCalls = path.join(roverDir, "forge-calls.log")
    writeFileSync(answersFile, JSON.stringify({
      "7": {
        number: 7, url: "https://github.com/acme/app/pull/7", title: "Export invoices as CSV",
        description: "Users need a CSV export of the invoice list.", author: "octocat",
        state: "open", merged: false, draft: false, base: "main", headSha: head,
        headRef: "pr-7", headRepo: "acme/app", fork: false,
        commits: [{ sha: head, subject: "Add the export endpoint", author: "octocat" }],
        files: [{ path: "src/export.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@" }],
        filesTruncated: false, comments: [],
      },
    }))
    writeFileSync(path.join(pr.project, "fake-forge.mjs"), `
import { appendFileSync, readFileSync } from "node:fs"
export default function create() {
  return {
    async pull({ number }) { return JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))[String(number)] },
    async open() { appendFileSync(${JSON.stringify(forgeCalls)}, "open\\n"); throw new Error("the fake forge opens nothing") },
    async read() { appendFileSync(${JSON.stringify(forgeCalls)}, "read\\n"); throw new Error("the fake forge reads no status") },
  }
}
`)
    writeFileSync(path.join(roverDir, "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      forge: { adapter: "script", options: { module: "./fake-forge.mjs" } },
      run: { reviewers: ["code"] },
    }))

    const sessionID = await mainSession(pr.project, "main")
    let reviewer: SessionInfo | undefined
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      const session = await host.session.get({ sessionID: requester })
      if (session.title?.includes(" · reviewer.code PR #")) {
        reviewer = session
        const answered = request.body.messages?.filter((message) => message.role === "tool").length ?? 0
        if (answered === 0) {
          // The brief names the checkout: the reviewer must pass it as the shell's `workdir`.
          const brief = briefOfRequest(request)
          const repo = brief.repos[0]!
          return { tool: { name: "shell", input: { command: `git diff ${repo.baseSha}`, workdir: repo.path } } }
        }
        return { text: REPORT }
      }
      return { text: REPORT }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "pr 7" })
    await host.session.wait({ sessionID })
    // The explanation's choice: the live head was explained and the human chose the reviewers.
    const keyPrefix = `projects/${projectKeyOf(pr.project)}/prs/`
    const read = await state.pluginContext!.storage.scan({ prefix: keyPrefix })
    assert.equal(read.entries.length, 1, "the read stored the pull request record")
    const entry = read.entries[0]!
    const seeded = entry.value as unknown as PullRecord
    await state.pluginContext!.storage.set(String(entry.key), { ...seeded, lastExplainedHead: head, nextAction: "review", chosenAt: "2026-01-02T00:00:00.000Z" } as never)

    await host.session.command({ sessionID, name: "dev-rover", text: "pr 7" })
    await host.session.wait({ sessionID })

    assert.ok(reviewer, "the reviewer ran")
    assert.equal(path.normalize(reviewer!.location.directory), path.normalize(pr.project), "the reviewer stays in the trusted project")
    const worktree = path.resolve(pr.project, "..", "worktrees", "pr-7", path.basename(pr.project))
    const reviewerCalls = requestsOf(reviewer!.id).flatMap((request) => request.body.messages ?? [])
    assert.ok(JSON.stringify(reviewerCalls).includes(worktree.replaceAll("\\", "\\\\")), "the shell call names the brief's worktree as its workdir")
    const reviewerTools = reviewerCalls.filter((message) => message.role === "tool").map((message) => String(message.content)).join("\n")
    assert.match(reviewerTools, /^\+\+\+ b\/src\/export\.ts$/m, "the allowed read returns the pull request's own file")
    assert.match(reviewerTools, /^\+export const rows: string\[\] = \[\]$/m)
    assert.equal(existsSync(path.join(pr.project, "src", "export.ts")), false, "the project itself never held the head's file")
    assert.equal(existsSync(forgeCalls), false, "the review wrote nothing to the forge")
    const reviewed = (await state.pluginContext!.storage.scan({ prefix: keyPrefix })).entries[0]!.value as unknown as PullRecord
    assert.equal(reviewed.lastReviewedHead, head, "the completed review was recorded once")

    // The same read from a review role handed a different checkout: the review boundary is path
    // scoped, so the directory this turn was not given stays closed.
    const external = gitFixture("external-read")
    mkdirSync(path.join(external.project, "src"), { recursive: true })
    commitFile(external.project, "src/export.ts", "export const rows: string[] = []\n")
    const base = git(external.project, "rev-parse", "HEAD~1")
    const elsewhere = gitFixture("elsewhere")
    const handed: Workspace = { repo: ".", path: elsewhere.project, branch: "main", baseSha: git(elsewhere.project, "rev-parse", "HEAD") }
    let outsider: SessionInfo | undefined
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      const session = await host.session.get({ sessionID: requester })
      if (session.title?.includes("reviewer.code no scope")) {
        outsider = session
        const answered = request.body.messages?.filter((message) => message.role === "tool").length ?? 0
        return answered === 0
          ? { tool: { name: "shell", input: { command: `git diff ${base}`, workdir: external.project } } }
          : { text: JSON.stringify({ status: "DONE", summary: "the read was denied", verdict: "GO", findings: [] }) }
      }
      return { text: REPORT }
    }
    const worker = new SessionWorker({ session: state.pluginContext!.session, skill: state.pluginContext!.skill }, { mainSessionID: sessionID })
    await worker.run({
      role: "reviewer.code", name: "reviewer.code no scope", model: "inherit", workspaces: [handed], directory: pr.project,
      brief: { role: "reviewer.code", task: { id: "PR-7", title: "Read a checkout", description: "", acceptanceCriteria: [] }, turn: 1, phase: "pre-merge", changeRequest: [], verified: [], repos: [handed] },
    })

    assert.ok(outsider, "the review turn ran")
    const outsiderTools = requestsOf(outsider!.id).flatMap((request) => request.body.messages ?? [])
      .filter((message) => message.role === "tool").map((message) => String(message.content)).join("\n")
    assert.match(outsiderTools, /external_directory/, "the same external read is denied without the scope")
    assert.doesNotMatch(outsiderTools, /src\/export\.ts/, "the denied read returned no diff")
  })
  it("asks a worker again when its turn ends on a progress note instead of the report", async () => {
    const id = await planned("Say hello")
    const sessionID = await mainSession(fx.project, "main")
    const asked = new Map<string, number>()
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      if (request.body.messages?.some((message) => message.role === "tool")) return { text: REPORT }
      const session = await host.session.get({ sessionID: requester })
      if (session.title?.includes(" · coordinator turn #")) {
        const count = (asked.get(requester) ?? 0) + 1
        asked.set(requester, count)
        // A turn that ends while its background command still runs: prose, no report.
        if (count === 1) return { text: "Reviewing the change now; the test suite is still running in the background." }
      }
      return { text: REPORT }
    }

    await launch(sessionID, `run ${id}`)
    await until("the done message", async () => (await messages(sessionID)).some((text) => text.includes(`${id} is done`)))

    const coordinator = (await childrenOf(sessionID)).find((child) => child.title?.includes("coordinator turn #"))
    assert.ok(coordinator, "the coordinator ran")
    const requests = requestsOf(coordinator.id)
    assert.equal(requests.length, 2, "the engine asked again in the same session")
    assert.match(JSON.stringify(requests[1]!.body.messages), /not the JSON report/)
    assert.doesNotMatch(JSON.stringify(requests[0]!.body.messages), /not the JSON report/)
  })
})
