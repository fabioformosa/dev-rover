import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { HookRejected, type Commit, type GitPort, type MergeResult, type PullCheckout, type PushResult, type Workspace } from "../engine/types.ts"
import { exec, tail } from "./exec.ts"
import { contentFingerprint } from "./fingerprint.ts"
import { prePushHook } from "./hooks.ts"

export interface GitCliOptions {
  /** Directory of a repository, by name ("." is the project's own repository). */
  repoDir(repo: string): string
  /** Where the worktrees of the tasks are created: <root>/<task>/<repository>. */
  worktreeRoot: string
  remote?: string
  /** Per git command, in milliseconds. */
  timeout?: number
  /** The run's stop: kills a git command that hangs (network, credentials). */
  signal?: AbortSignal
}

export class GitError extends Error {
  constructor(command: string, detail: string) {
    super(`git ${command} failed: ${detail}`)
    this.name = "GitError"
  }
}

/**
 * The forge's head could not be materialised: the message is the whole sentence, so the review's
 * `failedReviewLine` adds only its standard prefix and no raw git stderr reaches the human.
 */
export class PullHeadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PullHeadError"
  }
}

/** Never prompt: a run is unattended, and a credential window would block it forever. */
const UNATTENDED = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }

/**
 * Worktrees of one repository share its refs and locks: two runs fetching or adding a worktree at
 * the same time can fail on "cannot lock ref". Operations on the same repository go one at a time,
 * across every run of this process.
 */
const queues = new Map<string, Promise<unknown>>()

function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(work, work)
  queues.set(key, next.catch(() => undefined))
  return next
}

/**
 * The git port on the git command line. The task branch lives in a worktree of its own; the main
 * branch is only ever changed by pushing a verified commit to the remote, never by force.
 */
export class GitCli implements GitPort {
  private readonly options: GitCliOptions
  private readonly remote: string

  constructor(options: GitCliOptions) {
    this.options = options
    this.remote = options.remote ?? "origin"
  }

  async createWorkspace(input: { taskId: string; repo: string; branch: string; mainBranch: string }): Promise<Workspace> {
    return this.locked(input.repo, () => this.create(input))
  }

  /**
   * Asks the remote which branch its HEAD points to, without touching the local repository: the
   * default is not always `main` (older repositories still call it `master`), and a run must not
   * guess it. When the remote's HEAD names nothing usable, the two historical names decide: `main`
   * or `master`, whichever exists alone.
   */
  async defaultBranch(repo: string): Promise<string> {
    const repoDir = this.options.repoDir(repo)
    await this.requireRemote(repoDir)
    // One round trip answers both questions: what HEAD names, and whether main and master exist.
    const result = await this.run(repoDir, ["ls-remote", "--symref", this.remote, "HEAD", "refs/heads/main", "refs/heads/master"])
    if (result.code !== 0) throw new GitError("ls-remote", tail(result.stderr || result.stdout, 3))
    const named = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(result.stdout)?.[1]
    if (named) await this.checkMainBranch(repoDir, named)
    const exists = (branch: string) => new RegExp(String.raw`^[0-9a-f]+\trefs/heads/${branch}$`, "m").test(result.stdout)
    if (named && (!["main", "master"].includes(named) || exists(named))) return named
    const known = ["main", "master"].filter(exists)
    if (known.length === 1) return known[0]!
    throw new GitError("ls-remote", known.length === 0
      ? `${this.remote} names no default branch, and has neither main nor master for ${repoDir}: set vcs.main_branch`
      : `${this.remote} has both main and master for ${repoDir} and its HEAD names neither: set vcs.main_branch`)
  }

  async restoreWorkspace(workspace: Workspace, mainBranch: string, integratedSha?: string): Promise<Workspace> {
    return this.locked(workspace.repo, () => integratedSha === undefined
      ? this.restore(workspace)
      : this.restoreIntegrated(workspace, mainBranch, integratedSha))
  }

  async publish(workspace: Workspace, mainBranch = "main"): Promise<string> {
    return this.locked(workspace.repo, async () => {
      if (workspace.branch === mainBranch) throw new GitError("push", "the task branch must differ from the target branch")
      if (!(await this.owns(workspace.path, this.options.repoDir(workspace.repo), workspace.branch))) {
        throw new GitError("push", `expected task branch ${workspace.branch} in ${workspace.path}: ${await this.currentBranch(workspace.path)}`)
      }
      await this.commitPending(workspace)
      const sha = await this.git(workspace.path, ["rev-parse", "HEAD"])
      const pushed = await this.run(workspace.path, ["push", "--porcelain", this.remote, `${sha}:refs/heads/${workspace.branch}`])
      if (pushed.code !== 0) {
        const detail = tail(`${pushed.stderr}\n${pushed.stdout}`, 20)
        if (await this.hookRefused(workspace.path, pushed.stdout)) throw new HookRejected(detail)
        throw new GitError("push", detail)
      }
      return sha
    })
  }

  async merge(workspace: Workspace, mainBranch: string, expectedHead?: string): Promise<MergeResult> {
    return this.locked(workspace.repo, () => this.mergeInto(workspace, mainBranch, expectedHead))
  }

  async push(workspace: Workspace, sha: string, mainBranch: string): Promise<PushResult> {
    return this.locked(workspace.repo, () => this.pushTo(workspace, sha, mainBranch))
  }

  async cleanup(workspace: Workspace, what: string[]): Promise<void> {
    return this.locked(workspace.repo, () => this.clean(workspace, what))
  }

  fingerprint(workspace: Workspace): Promise<string> {
    return contentFingerprint(workspace.path, this.options.signal)
  }

  /**
   * Read in the repository, not the worktree: the commits stay after the worktree is removed. Without
   * `from`, a merge commit brings what its other parents hold that its first parent does not; any
   * other commit (a squash, a rebase) is itself the change.
   */
  async log(workspace: Workspace, to: string, from?: string): Promise<Commit[]> {
    const repoDir = this.options.repoDir(workspace.repo)
    let range: string[]
    if (from) range = [`${from}..${to}`]
    else {
      const parents = (await this.git(repoDir, ["rev-list", "--parents", "-n", "1", to])).split(" ")
      range = parents.length > 2 ? [`${to}^1..${to}`] : ["-1", to]
    }
    const log = await this.git(repoDir, ["log", "--reverse", "--format=%H%x09%s", ...range, "--"])
    return log.split("\n").filter(Boolean).map((line) => {
      const [sha, ...subject] = line.split("\t")
      return { sha: sha!, subject: subject.join("\t") }
    })
  }

  async fetchPull(input: { number: number; repo: string; mainBranch: string; headSha: string; headRef: string; fork: boolean }): Promise<PullCheckout> {
    return this.locked(input.repo, () => this.openPull(input))
  }

  async releasePull(checkout: PullCheckout): Promise<void> {
    return this.locked(checkout.workspace.repo, () => this.removePull(checkout))
  }

  async contains(workspace: Workspace, sha: string): Promise<boolean> {
    // A recorded head is git's own object name: anything else cannot be an ancestor, and must not reach argv.
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return false
    return this.locked(workspace.repo, async () => {
      const head = await this.git(workspace.path, ["rev-parse", "HEAD"])
      return this.isAncestor(workspace.path, sha, head)
    })
  }

  async remoteTip(repo: string, branch: string): Promise<string> {
    if (!executableRef(branch)) throw new GitError("ls-remote", `invalid branch name ${JSON.stringify(branch)}`)
    const repoDir = this.options.repoDir(repo)
    await this.requireRemote(repoDir)
    const result = await this.run(repoDir, ["ls-remote", this.remote, `refs/heads/${branch}`])
    if (result.code !== 0) throw new GitError("ls-remote", tail(result.stderr || result.stdout, 3))
    const sha = result.stdout.trim().split(/\s+/)[0]
    if (sha === undefined || !COMMIT.test(sha)) throw new GitError("ls-remote", `${this.remote} names no ${branch} branch for ${repoDir}`)
    return sha
  }

  async integratedCommit(input: { repo: string; mainBranch: string; baseSha: string; headSha: string }): Promise<string> {
    return this.locked(input.repo, () => this.landingCommit(input))
  }

  /**
   * The landing commit, proved from git instead of guessed from the forge: a merge commit's second
   * parent is the reviewed head, a fast-forward leaves the head itself at the tip, and a squash is
   * the one commit after the recorded base whose patch equals the reviewed range. Anything else is
   * refused in one line, so a run lands nothing it cannot prove.
   */
  private async landingCommit(input: { repo: string; mainBranch: string; baseSha: string; headSha: string }): Promise<string> {
    const { mainBranch, baseSha, headSha } = input
    if (!COMMIT.test(baseSha) || !COMMIT.test(headSha)) {
      throw new GitError("integrated-commit", "the recorded base or the reviewed head is not a commit hash")
    }
    const repoDir = this.options.repoDir(input.repo)
    await this.checkMainBranch(repoDir, mainBranch)
    await this.requireRemote(repoDir)
    const fetched = await this.run(repoDir, ["fetch", "--quiet", this.remote, mainBranch])
    if (fetched.code !== 0) throw new GitError("fetch", tail(fetched.stderr || fetched.stdout, 3))
    const main = this.remoteRef(mainBranch)
    if (!(await this.isAncestor(repoDir, baseSha, main))) {
      throw new GitError("integrated-commit", `${this.remote}/${mainBranch} no longer contains the recorded base ${short(baseSha)}: read the pull request again before landing`)
    }
    const chain = (await this.git(repoDir, ["rev-list", "--first-parent", `${baseSha}..${main}`])).split("\n").filter(Boolean)
    // The merge commit whose second parent is exactly the reviewed head, even if main moved since.
    for (const commit of chain) {
      const parents = (await this.git(repoDir, ["rev-list", "--parents", "-n", "1", commit])).split(" ")
      if (parents[2] === headSha) return commit
    }
    if (chain[0] === headSha) return headSha
    if (await this.isAncestor(repoDir, headSha, main)) {
      throw new GitError("integrated-commit", `${short(headSha)} is already on ${this.remote}/${mainBranch}, but no longer as the landing commit: the branch moved after the review. Read the pull request again and land nothing`)
    }
    // A squash: exactly one commit after the base whose patch equals merge-base(base, head)..head.
    const mergeBase = await this.run(repoDir, ["merge-base", baseSha, headSha])
    if (mergeBase.code !== 0) {
      throw new GitError("merge-base", `${short(headSha)} shares no history with ${short(baseSha)}: the reviewed branch was rewritten. Land nothing`)
    }
    const wanted = await this.patchId(repoDir, mergeBase.stdout.trim(), headSha)
    if (wanted === undefined || wanted === "") {
      throw new GitError("integrated-commit", `the change reviewed at ${short(headSha)} has no patch to match on ${this.remote}/${mainBranch}: land nothing`)
    }
    const matches: string[] = []
    for (const commit of chain) {
      if (await this.patchId(repoDir, `${commit}^`, commit) === wanted) matches.push(commit)
    }
    if (matches.length === 1) return matches[0]!
    if (matches.length === 0) {
      throw new GitError("integrated-commit", `no commit on ${this.remote}/${mainBranch} after ${short(baseSha)} carries the change reviewed at ${short(headSha)} (a rebase, or the branch moved): land nothing and check the pull request`)
    }
    throw new GitError("integrated-commit", `${matches.length} commits on ${this.remote}/${mainBranch} carry the change reviewed at ${short(headSha)}: land nothing and record the landing commit by hand`)
  }

  /** The stable patch id of a diff range: equal patches, whatever line numbers they sit at. */
  private async patchId(cwd: string, from: string, to: string): Promise<string | undefined> {
    const diff = await this.run(cwd, ["diff", "--no-ext-diff", "--no-color", from, to])
    if (diff.code !== 0) return undefined
    const result = await exec("git", ["patch-id", "--stable"], {
      cwd, input: diff.stdout, env: UNATTENDED, timeout: this.options.timeout ?? 10 * 60_000,
    })
    return result.code === 0 ? result.stdout.trim().split(/\s+/)[0] ?? "" : undefined
  }

  /**
   * The head and the base branch in one invocation, each candidate in a ref of our own so the detached
   * worktree has something to check out. Nothing is checked out before a candidate is proven to serve
   * exactly the forge's head: a moved ref is remembered, and a fetch that leaves no exact match throws
   * one sentence naming what was tried. A leftover worktree from a crash is removed before a fresh one
   * is added; a leftover that no longer exists is pruned.
   */
  private async openPull(input: { number: number; repo: string; mainBranch: string; headSha: string; headRef: string; fork: boolean }): Promise<PullCheckout> {
    const repoDir = this.options.repoDir(input.repo)
    await this.checkMainBranch(repoDir, input.mainBranch)
    await this.requireRemote(repoDir)
    await this.git(repoDir, ["fetch", "--quiet", this.remote, `+refs/heads/${input.mainBranch}:${this.remoteRef(input.mainBranch)}`])
    const candidates = pullHeadCandidates(input)
    const written: string[] = []
    let moved: { ref: string; sha: string } | undefined
    let matched: string | undefined
    try {
      for (const candidate of candidates) {
        const fetched = await this.run(repoDir, ["fetch", "--quiet", this.remote, `+${candidate.source}:${candidate.ref}`])
        if (fetched.code !== 0) continue
        written.push(candidate.ref)
        const served = (await this.run(repoDir, ["rev-parse", "--verify", `${candidate.ref}^{commit}`])).stdout.trim()
        if (served.toLowerCase() === input.headSha.toLowerCase()) {
          matched = candidate.ref
          break
        }
        moved ??= { ref: candidate.shown, sha: served }
      }
      if (matched === undefined) throw new PullHeadError(moved ? movedHeadSentence(input, moved) : unavailableHeadSentence(input, candidates))
      const ref = matched
      const headSha = (await this.run(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim()
      const baseSha = await this.git(repoDir, ["merge-base", ref, this.remoteRef(input.mainBranch)])
      const dir = this.worktreePath(`pr-${input.number}`, input.repo, repoDir)
      const workspace: Workspace = { repo: input.repo, path: dir, branch: `pull/${input.number}/head`, baseSha }
      // A leftover worktree of the same head is reused; one of another head, or no worktree at all, is pruned first.
      if (await this.owns(dir, repoDir) && await this.git(dir, ["rev-parse", "HEAD"]) === headSha) {
        return { workspace, refs: written }
      }
      if (await this.owns(dir, repoDir)) await this.removeWorktree(repoDir, dir)
      else await this.git(repoDir, ["worktree", "prune"])
      mkdirSync(path.dirname(dir), { recursive: true })
      await this.git(repoDir, ["worktree", "add", "--quiet", "--detach", dir, ref])
      return { workspace, refs: written }
    } catch (error) {
      // No checkout was handed over, so nothing else would ever delete what the attempt wrote.
      for (const ref of written) await this.run(repoDir, ["update-ref", "-d", ref])
      throw error
    }
  }

  private async removePull(checkout: PullCheckout): Promise<void> {
    const repoDir = this.options.repoDir(checkout.workspace.repo)
    try {
      if (await this.owns(checkout.workspace.path, repoDir)) await this.removeWorktree(repoDir, checkout.workspace.path)
    } finally {
      for (const ref of checkout.refs) await this.run(repoDir, ["update-ref", "-d", ref])
    }
  }

  private async removeWorktree(repoDir: string, dir: string): Promise<void> {
    const removed = await this.run(repoDir, ["worktree", "remove", "--force", dir])
    if (removed.code !== 0) throw new GitError("worktree", tail(removed.stderr, 3))
  }

  async commitFile(workspace: Workspace, file: string, update: (current: string | undefined) => string, message: string): Promise<void> {
    const target = path.resolve(workspace.path, file)
    const relative = path.relative(workspace.path, target)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new GitError("commit", `${file} is outside the worktree`)
    const current = existsSync(target) ? readFileSync(target, "utf8") : undefined
    const next = update(current)
    if (next === current) return
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, next)
    const spec = relative.split(path.sep).join("/")
    await this.git(workspace.path, ["add", "--", spec])
    await this.git(workspace.path, ["commit", "--quiet", "--no-verify", "-m", message, "--", spec])
  }

  private locked<T>(repo: string, work: () => Promise<T>): Promise<T> {
    return oneAtATime(path.resolve(this.options.repoDir(repo)).toLowerCase(), work)
  }

  private async create(input: { taskId: string; repo: string; branch: string; mainBranch: string }): Promise<Workspace> {
    const repoDir = this.options.repoDir(input.repo)
    if (input.branch === input.mainBranch) throw new GitError("branch", "the task branch must differ from the target branch")
    await this.checkBranch(repoDir, input.branch)
    await this.checkMainBranch(repoDir, input.mainBranch)
    await this.requireRemote(repoDir)
    await this.git(repoDir, ["fetch", "--quiet", this.remote, input.mainBranch])
    const base = this.remoteRef(input.mainBranch)
    const dir = this.worktreePath(input.taskId, input.repo, repoDir)
    if (!(await this.owns(dir, repoDir, input.branch))) {
      await this.git(repoDir, ["worktree", "prune"])
      mkdirSync(path.dirname(dir), { recursive: true })
      const start = await this.startingPoint(repoDir, input.branch, base)
      await this.git(repoDir, ["worktree", "add", "--quiet", ...start.flags, dir, start.from])
    }
    const baseSha = await this.git(dir, ["merge-base", "HEAD", base])
    return { repo: input.repo, path: dir, branch: input.branch, baseSha }
  }

  private async restore(workspace: Workspace): Promise<Workspace> {
    const repoDir = this.options.repoDir(workspace.repo)
    if (await this.owns(workspace.path, repoDir, workspace.branch)) return workspace
    // The task folder of the machine that wrote the checkpoint, whatever its path separator.
    const task = workspace.path.split(/[\\/]/).filter(Boolean).at(-2) ?? "task"
    const dir = this.worktreePath(task, workspace.repo, repoDir)
    if (await this.owns(dir, repoDir, workspace.branch)) return { ...workspace, path: dir }
    await this.checkBranch(repoDir, workspace.branch)
    await this.git(repoDir, ["worktree", "prune"])
    const remote = await this.fetchBranch(repoDir, workspace.branch)
    const local = await this.hasLocalBranch(repoDir, workspace.branch)
    mkdirSync(path.dirname(dir), { recursive: true })
    if (local && (!remote || (await this.isAncestor(repoDir, this.remoteRef(workspace.branch), `refs/heads/${workspace.branch}`)))) {
      // The local branch holds everything published, and perhaps more: keep it.
      await this.git(repoDir, ["worktree", "add", "--quiet", dir, workspace.branch])
    } else if (remote) {
      await this.git(repoDir, ["worktree", "add", "--quiet", "-B", workspace.branch, dir, this.remoteRef(workspace.branch)])
    } else {
      throw new GitError("worktree", `branch ${workspace.branch} is neither on this machine nor on ${this.remote}: the run cannot be resumed here`)
    }
    return { ...workspace, path: dir }
  }

  /** A forge can squash the PR and delete its branch. Recover the actual commit from the target ref. */
  private async restoreIntegrated(workspace: Workspace, mainBranch: string, sha: string): Promise<Workspace> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) throw new GitError("worktree", "invalid integrated commit SHA")
    const repoDir = this.options.repoDir(workspace.repo)
    await this.checkMainBranch(repoDir, mainBranch)
    await this.git(repoDir, ["fetch", "--quiet", this.remote, mainBranch])
    if (!(await this.isAncestor(repoDir, sha, this.remoteRef(mainBranch)))) {
      throw new GitError("worktree", `commit ${sha} is not on ${this.remote}/${mainBranch}`)
    }
    const task = workspace.path.split(/[\\/]/).filter(Boolean).at(-2) ?? "task"
    const dir = this.worktreePath(task, workspace.repo, repoDir)
    if (await this.owns(dir, repoDir)) {
      if (!await this.owns(dir, repoDir, workspace.branch) && (await this.git(dir, ["rev-parse", "HEAD"])) !== sha) {
        throw new GitError("worktree", `${dir} is not on ${workspace.branch} or ${sha}`)
      }
      if (await this.git(dir, ["status", "--porcelain"])) throw new GitError("worktree", `${dir} contains local changes`)
      await this.git(dir, ["checkout", "--quiet", "--detach", sha])
    } else {
      mkdirSync(path.dirname(dir), { recursive: true })
      await this.git(repoDir, ["worktree", "add", "--quiet", "--detach", dir, sha])
    }
    return { ...workspace, path: dir }
  }

  async diff(workspace: Workspace, fromSha: string): Promise<string> {
    // Untracked files become visible to diff without staging their content.
    await this.git(workspace.path, ["add", "--intent-to-add", "--all"])
    // A fixed format, whatever the user's git configuration: the integrity guard parses it.
    return this.git(workspace.path, ["diff", "--no-ext-diff", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", fromSha], false)
  }

  async head(workspace: Workspace): Promise<string> {
    return this.git(workspace.path, ["rev-parse", "HEAD"])
  }

  /**
   * Fast-forward when the branch already contains main; otherwise a merge commit with main as first
   * parent. The branch is moved to the result, so later fixes build on what is pushed. Idempotent:
   * when main already contains the branch, main is returned as it is.
   */
  private async mergeInto(workspace: Workspace, mainBranch: string, expectedHead?: string): Promise<MergeResult> {
    await this.requireOwned(workspace)
    await this.checkMainBranch(this.options.repoDir(workspace.repo), mainBranch)
    await this.commitPending(workspace)
    await this.git(workspace.path, ["checkout", "--quiet", workspace.branch])
    await this.git(workspace.path, ["fetch", "--quiet", this.remote, mainBranch])
    const main = await this.git(workspace.path, ["rev-parse", this.remoteRef(mainBranch)])
    const head = await this.git(workspace.path, ["rev-parse", "HEAD"])
    if (expectedHead && head !== expectedHead) throw new GitError("merge", `the head changed from ${expectedHead} to ${head} after branch CI`)
    if (await this.isAncestor(workspace.path, head, main)) {
      await this.git(workspace.path, ["reset", "--quiet", "--hard", main])
      return { kind: "fast-forward", sha: main, base: main }
    }
    if (await this.isAncestor(workspace.path, main, head)) return { kind: "fast-forward", sha: head, base: main }

    await this.git(workspace.path, ["checkout", "--quiet", "--detach", main])
    const merged = await this.run(workspace.path, ["merge", "--no-ff", "--no-edit", "-m", `Merge ${workspace.branch}`, workspace.branch])
    if (merged.code !== 0) {
      const files = (await this.git(workspace.path, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean)
      await this.run(workspace.path, ["merge", "--abort"])
      await this.git(workspace.path, ["checkout", "--quiet", workspace.branch])
      if (files.length === 0) throw new GitError("merge", tail(merged.stderr || merged.stdout, 10))
      return { kind: "conflict", files, base: main }
    }
    await this.git(workspace.path, ["checkout", "--quiet", "-B", workspace.branch])
    return { kind: "merge-commit", sha: await this.git(workspace.path, ["rev-parse", "HEAD"]), base: main }
  }

  private async pushTo(workspace: Workspace, sha: string, mainBranch: string): Promise<PushResult> {
    await this.requireOwned(workspace)
    const result = await this.run(workspace.path, ["push", "--porcelain", this.remote, `${sha}:refs/heads/${mainBranch}`])
    if (result.code === 0) return { ok: true }
    const detail = tail(`${result.stderr}\n${result.stdout}`, 10)
    if (await this.hookRefused(workspace.path, result.stdout)) return { ok: false, reason: "hook", detail: tail(`${result.stderr}\n${result.stdout}`, 20) }
    if (/non-fast-forward|fetch first|stale info|\[rejected\].*behind/i.test(detail)) return { ok: false, reason: "main-moved", detail }
    return { ok: false, reason: "rejected", detail }
  }

  /**
   * A failed push the remote never answered (`--porcelain` prints no "To <remote>" line), from a
   * repository with a pre-push hook: the hook refused it. git does not say so by itself.
   */
  private async hookRefused(cwd: string, porcelain: string): Promise<boolean> {
    if (/^To /m.test(porcelain)) return false
    return (await prePushHook(cwd)) !== undefined
  }

  private async clean(workspace: Workspace, what: string[]): Promise<void> {
    const repoDir = this.options.repoDir(workspace.repo)
    const problems: string[] = []
    if (what.includes("worktree") && (await this.owns(workspace.path, repoDir))) {
      const removed = await this.run(repoDir, ["worktree", "remove", "--force", workspace.path])
      if (removed.code !== 0) problems.push(`worktree: ${tail(removed.stderr, 3)}`)
    }
    if (what.includes("local-branch") && (await this.hasLocalBranch(repoDir, workspace.branch))) {
      const deleted = await this.run(repoDir, ["branch", "--quiet", "-D", "--", workspace.branch])
      if (deleted.code !== 0) problems.push(`local branch: ${tail(deleted.stderr, 3)}`)
    }
    if (what.includes("remote-branch")) {
      const deleted = await this.run(repoDir, ["push", "--quiet", this.remote, `:refs/heads/${workspace.branch}`])
      if (deleted.code !== 0 && !/remote ref does not exist/i.test(deleted.stderr)) problems.push(`remote branch: ${tail(deleted.stderr, 3)}`)
    }
    if (problems.length > 0) throw new GitError("cleanup", problems.join("; "))
  }

  /**
   * The branch to put in a new worktree: the local branch, or the published one, when they hold work
   * not merged yet (a run started again); otherwise a fresh branch from main, even if an old branch
   * with that name was left behind after its merge.
   */
  private async startingPoint(repoDir: string, branch: string, base: string): Promise<{ flags: string[]; from: string }> {
    if (await this.hasLocalBranch(repoDir, branch)) {
      if (!(await this.isAncestor(repoDir, `refs/heads/${branch}`, base))) return { flags: [], from: branch }
      return { flags: ["-B", branch], from: base }
    }
    if ((await this.fetchBranch(repoDir, branch)) && !(await this.isAncestor(repoDir, this.remoteRef(branch), base))) {
      return { flags: ["-b", branch], from: this.remoteRef(branch) }
    }
    return { flags: ["-b", branch], from: base }
  }

  private worktreePath(taskId: string, repo: string, repoDir: string): string {
    const safe = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "x"
    return path.join(this.options.worktreeRoot, safe(taskId), safe(repo === "." ? path.basename(path.resolve(repoDir)) : repo))
  }

  /** The folder is a worktree of this very repository, at its root, and (when given) on the branch. */
  private async owns(dir: string, repoDir: string, branch?: string): Promise<boolean> {
    if (!existsSync(dir)) return false
    const top = await this.run(dir, ["rev-parse", "--show-toplevel"])
    if (top.code !== 0 || !samePath(top.stdout.trim(), dir)) return false
    const [mine, theirs] = await Promise.all([this.commonDir(dir), this.commonDir(repoDir)])
    if (!mine || !theirs || !samePath(mine, theirs)) return false
    return branch === undefined || (await this.run(dir, ["branch", "--show-current"])).stdout.trim() === branch
  }

  private async requireOwned(workspace: Workspace) {
    if (!(await this.owns(workspace.path, this.options.repoDir(workspace.repo)))) {
      throw new GitError("worktree", `${workspace.path} is not a worktree of ${workspace.repo}: refusing to touch it`)
    }
  }

  private async commonDir(dir: string): Promise<string | undefined> {
    const result = await this.run(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    return result.code === 0 ? result.stdout.trim() : undefined
  }

  /** A task id can be any text, and a team can configure the branch name: git must accept it as a branch. */
  private checkBranch(repoDir: string, branch: string): Promise<void> {
    return this.checkBranchName(repoDir, branch, "branch", "change vcs.branch or the work item id")
  }

  /**
   * The main branch goes into `git fetch` as a positional argument, and a ref name may begin with
   * "-": a remote can publish `refs/heads/--upload-pack=payload` and name it HEAD, which git would
   * then read as an option and run. Every main branch spliced into argv passes through here.
   */
  private checkMainBranch(repoDir: string, mainBranch: string): Promise<void> {
    return this.checkBranchName(repoDir, mainBranch, "main branch", "change vcs.main_branch")
  }

  private async checkBranchName(repoDir: string, branch: string, what: "branch" | "main branch", hint: string) {
    const refused = () => new GitError("branch", `"${branch}" is not a valid ${what} name: ${hint}`)
    if (branch.startsWith("-")) throw refused()
    const checked = await this.run(repoDir, ["check-ref-format", "--branch", branch])
    if (checked.code === 0) return
    // A check that never answered says nothing about the name: a stopped, timed-out or broken git
    // must not be reported as an invalid branch, or the run hides its real cause behind the wrong message.
    if (checked.killed) {
      throw new GitError("branch", `the ${what} name "${branch}" could not be verified in ${repoDir}: git ${checked.killed === "timeout" ? "timed out" : "was stopped before it answered"}`)
    }
    const why = tail(checked.stderr || checked.stdout, 3)
    // git names the refusal itself ("is not a valid branch name"); anything else is about the folder.
    if (why && !/is not a valid branch name/i.test(why)) {
      throw new GitError("branch", `the ${what} name "${branch}" could not be verified in ${repoDir}: ${why}`)
    }
    throw refused()
  }

  private remoteRef(branch: string): string {
    return `refs/remotes/${this.remote}/${branch}`
  }

  private async hasLocalBranch(repoDir: string, branch: string): Promise<boolean> {
    return (await this.run(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0
  }

  /** Fetches the published branch; false when the remote does not have it. */
  private async fetchBranch(repoDir: string, branch: string): Promise<boolean> {
    const fetched = await this.run(repoDir, ["fetch", "--quiet", this.remote, `+refs/heads/${branch}:${this.remoteRef(branch)}`])
    if (fetched.code === 0) return true
    const why = tail(fetched.stderr || fetched.stdout, 3)
    // "No such ref" is an answer about the branch; a stop, a timeout or a transport error is an
    // answer about the repository, and must not be read as "this branch does not exist".
    if (fetched.killed || !/could ?n[o']t find remote ref/i.test(why)) {
      const stopped = fetched.killed === "timeout" ? "timed out" : "was stopped before it answered"
      throw new GitError("fetch", fetched.killed ? `git ${stopped}` : why)
    }
    return false
  }

  /** What the folder holds, said so that a wrong branch and an unreadable repository read differently. */
  private async currentBranch(dir: string): Promise<string> {
    const result = await this.run(dir, ["branch", "--show-current"])
    if (result.killed) return `git ${result.killed === "timeout" ? "timed out" : "was stopped before it answered"}`
    if (result.code !== 0) {
      const detail = tail(result.stderr || result.stdout, 3) || `exit ${result.code}`
      return `git could not read it: ${detail}`
    }
    const branch = result.stdout.trim()
    return branch ? `the worktree is on ${branch}` : "the worktree is on no branch"
  }

  /** Whatever a worker left uncommitted becomes a commit, so that nothing is lost on merge or resume. */
  private async commitPending(workspace: Workspace) {
    const status = await this.git(workspace.path, ["status", "--porcelain"])
    if (!status) return
    await this.git(workspace.path, ["add", "--all"])
    await this.git(workspace.path, ["commit", "--quiet", "--no-verify", "-m", `dev-rover: work in progress on ${workspace.branch}`])
  }

  private async requireRemote(repoDir: string) {
    const remote = await this.run(repoDir, ["remote", "get-url", this.remote])
    if (remote.code !== 0) throw new GitError("remote", `${repoDir} has no remote "${this.remote}": dev-rover merges by pushing to it`)
  }

  private async isAncestor(cwd: string, ancestor: string, of: string): Promise<boolean> {
    return (await this.run(cwd, ["merge-base", "--is-ancestor", ancestor, of])).code === 0
  }

  private run(cwd: string, args: string[]) {
    // The signal stops the run, and kills a command that hangs: a command started after the stop is
    // the stop's own bookkeeping (publishing the branch, recording the marker), and must still run,
    // or the tracker never learns what happened.
    const signal = this.options.signal
    return exec("git", args, {
      cwd,
      env: UNATTENDED,
      timeout: this.options.timeout ?? 10 * 60_000,
      ...(signal && !signal.aborted ? { signal } : {}),
    })
  }

  private async git(cwd: string, args: string[], trim = true): Promise<string> {
    const result = await this.run(cwd, args)
    if (result.code !== 0) {
      let why: string
      if (result.killed === "timeout") why = "timed out"
      else if (result.killed === "aborted") why = "stopped"
      else why = tail(result.stderr || result.stdout, 10)
      throw new GitError(args[0]!, why)
    }
    return trim ? result.stdout.trim() : result.stdout
  }
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync.native(p)
    } catch {
      return path.resolve(p)
    }
  }
  const [x, y] = [real(a), real(b)]
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** A commit git wrote: only these may reach an argv position. */
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

/** One place the forge's head may be found: what is fetched, the ref it lands in, how a failure names it. */
interface PullHeadCandidate {
  source: string
  ref: string
  shown: string
}

/**
 * The candidates, in the order they are tried: the pull ref of both forges, the source branch when
 * the head is not a fork — a fork's same-named branch of the base repository is another commit — and
 * the head commit itself when the forge named a valid git object.
 */
function pullHeadCandidates(input: { number: number; headSha: string; headRef: string; fork: boolean }): PullHeadCandidate[] {
  const pull = `refs/dev-rover/pulls/${input.number}`
  const candidates: PullHeadCandidate[] = [
    { source: `refs/pull/${input.number}/head`, ref: `${pull}/pull`, shown: `\`refs/pull/${input.number}/head\`` },
  ]
  if (!input.fork && executableRef(input.headRef)) {
    candidates.push({ source: `refs/heads/${input.headRef}`, ref: `${pull}/branch`, shown: `\`refs/heads/${input.headRef}\`` })
  }
  if (COMMIT.test(input.headSha)) {
    candidates.push({ source: input.headSha, ref: `${pull}/commit`, shown: `the head commit \`${short(input.headSha)}\`` })
  }
  return candidates
}

/** No candidate served anything: one sentence naming what was tried and the one step left. */
function unavailableHeadSentence(input: { number: number }, candidates: PullHeadCandidate[]): string {
  const labels = candidates.map((candidate) => candidate.shown)
  const served = labels.length === 1 ? `origin served no ${labels[0]}` : `origin served neither ${labels.join(", nor ")}`
  return `${served}. Check that the source branch still exists and that origin is reachable, then run \`/dev-rover pr ${input.number}\` again.`
}

/** A candidate served another commit than the forge named: the ref, the commit it served, the forge's head. */
function movedHeadSentence(input: { number: number; headSha: string }, moved: { ref: string; sha: string }): string {
  return `the head moved since the read: ${moved.ref} now serves \`${short(moved.sha)}\`, not the \`${short(input.headSha)}\` the forge read. Run \`/dev-rover pr ${input.number}\` again.`
}

/** A branch name safe to put in `refs/heads/`: a ref never starts with a dash. */
const BRANCH_REF = /^\w[\w.\/-]*$/

function executableRef(branch: string): boolean {
  return BRANCH_REF.test(branch)
}

/** The short form a message uses for a commit. */
function short(sha: string): string {
  return sha.slice(0, 7)
}

