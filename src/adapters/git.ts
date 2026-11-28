import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { HookRejected, type Commit, type GitPort, type MergeResult, type PushResult, type Workspace } from "../engine/types.ts"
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

/** The name, email and date a commit records, kept as they are when its subject is rewritten. */
interface Identity {
  name: string
  email: string
  date: string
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
  private options: GitCliOptions
  private remote: string
  /** The common directory of each repository asked so far: it does not move during a run. */
  private commonDirs = new Map<string, string>()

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
    const exists = (branch: string) => new RegExp(`^[0-9a-f]+\\trefs/heads/${branch}$`, "m").test(result.stdout)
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
      const published = await this.remoteHead(workspace.path, workspace.branch)
      // The branch was reworded after it was published: same commits and trees, new SHAs, so the
      // remote's head is not an ancestor. Replace the task branch only, and only if its head is
      // still the one just read: a colleague's push in between makes the lease fail.
      const lease = published !== undefined && published !== sha && !(await this.isAncestor(workspace.path, published, sha))
        ? `--force-with-lease=refs/heads/${workspace.branch}:${published}`
        : undefined
      const pushed = await this.run(workspace.path, ["push", "--porcelain", ...(lease ? [lease] : []), this.remote, `${sha}:refs/heads/${workspace.branch}`])
      if (pushed.code !== 0) {
        const detail = tail(`${pushed.stderr}\n${pushed.stdout}`, 20)
        if (/stale info/i.test(detail)) {
          throw new GitError("push", `${this.remote}/${workspace.branch} moved after dev-rover read ${published}: refusing to overwrite it. The remote branch is untouched; fetch it and resume once the other change has landed.`)
        }
        if (await this.hookRefused(workspace.path, pushed.stdout)) throw new HookRejected(detail)
        throw new GitError("push", detail)
      }
      return sha
    })
  }

  async reword(workspace: Workspace, message: string, mainBranch: string): Promise<string> {
    return this.locked(workspace.repo, () => this.rewordCommits(workspace, message, mainBranch))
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
    const range = from ? [`${from}..${to}`] : (await this.git(repoDir, ["rev-list", "--parents", "-n", "1", to])).split(" ").length > 2 ? [`${to}^1..${to}`] : ["-1", to]
    const log = await this.git(repoDir, ["log", "--reverse", "--format=%H%x09%s", ...range, "--"])
    return log.split("\n").filter(Boolean).map((line) => {
      const [sha, ...subject] = line.split("\t")
      return { sha: sha!, subject: subject.join("\t") }
    })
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
      return { kind: "conflict", files }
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
    // One `rev-parse` answers the three questions: the root, the repository it belongs to, the branch.
    const args = ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"]
    if (branch !== undefined) args.push("--abbrev-ref", "HEAD")
    const probe = await this.run(dir, args)
    if (probe.code !== 0) return false
    const [top, mine, current] = probe.stdout.trim().split(/\r?\n/)
    const theirs = await this.commonDir(repoDir)
    if (!top || !mine || !theirs || !samePath(top, dir) || !samePath(mine, theirs)) return false
    return branch === undefined || current === branch
  }

  private async requireOwned(workspace: Workspace) {
    if (!(await this.owns(workspace.path, this.options.repoDir(workspace.repo)))) {
      throw new GitError("worktree", `${workspace.path} is not a worktree of ${workspace.repo}: refusing to touch it`)
    }
  }

  private async commonDir(dir: string): Promise<string | undefined> {
    const cached = this.commonDirs.get(dir)
    if (cached !== undefined) return cached
    const result = await this.run(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    if (result.code !== 0) return undefined
    const common = result.stdout.trim()
    // The common directory of a repository does not move during a run: ask once.
    if (common) this.commonDirs.set(dir, common)
    return common || undefined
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

  private async hasRef(cwd: string, ref: string): Promise<boolean> {
    return (await this.run(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0
  }

  private async hasLocalBranch(repoDir: string, branch: string): Promise<boolean> {
    return this.hasRef(repoDir, `refs/heads/${branch}`)
  }

  /** The head of a branch on the remote, read without touching the local repository. */
  private async remoteHead(cwd: string, branch: string): Promise<string | undefined> {
    const listed = await this.run(cwd, ["ls-remote", this.remote, `refs/heads/${branch}`])
    if (listed.code !== 0) throw new GitError("ls-remote", tail(listed.stderr || listed.stdout, 3))
    const line = listed.stdout.split(/\r?\n/).find((entry) => entry.endsWith(`\trefs/heads/${branch}`))
    return line?.split("\t")[0]?.trim() || undefined
  }

  /** Fetches the published branch; false when the remote does not have it. */
  private async fetchBranch(repoDir: string, branch: string): Promise<boolean> {
    const fetched = await this.run(repoDir, ["fetch", "--quiet", this.remote, `+refs/heads/${branch}:${this.remoteRef(branch)}`])
    if (fetched.code === 0) return true
    const why = tail(fetched.stderr || fetched.stdout, 3)
    // "No such ref" is an answer about the branch; a stop, a timeout or a transport error is an
    // answer about the repository, and must not be read as "this branch does not exist".
    if (fetched.killed || !/could ?n[o']t find remote ref/i.test(why)) {
      throw new GitError("fetch", fetched.killed ? `git ${fetched.killed === "timeout" ? "timed out" : "was stopped before it answered"}` : why)
    }
    return false
  }

  /** What the folder holds, said so that a wrong branch and an unreadable repository read differently. */
  private async currentBranch(dir: string): Promise<string> {
    const result = await this.run(dir, ["branch", "--show-current"])
    if (result.killed) return `git ${result.killed === "timeout" ? "timed out" : "was stopped before it answered"}`
    if (result.code !== 0) return `git could not read it: ${tail(result.stderr || result.stdout, 3) || `exit ${result.code}`}`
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

  /**
   * Rewrites the subject of the branch's own commits, keeping each original message in the body and
   * each tree as it is. A commit keeps its SHA when neither its message nor its parents change, so a
   * second run on an unchanged branch is a no-op. Commits published before the setting applied (or
   * before the previous rewrite) do change SHA: `publish` then leases the task branch.
   */
  private async rewordCommits(workspace: Workspace, message: string, mainBranch: string): Promise<string> {
    if (workspace.branch === mainBranch) throw new GitError("reword", "the task branch must differ from the target branch")
    if (!(await this.owns(workspace.path, this.options.repoDir(workspace.repo), workspace.branch))) {
      throw new GitError("reword", `expected task branch ${workspace.branch} in ${workspace.path}: ${await this.currentBranch(workspace.path)}`)
    }
    // Ownership is decided against what the target branch holds now, not against a stale tracking ref.
    await this.git(workspace.path, ["fetch", "--quiet", this.remote, mainBranch])
    await this.commitPending(workspace)
    const head = await this.git(workspace.path, ["rev-parse", "HEAD"])
    const range = `${workspace.baseSha}..HEAD`
    const commits = await this.branchCommits(workspace.path, range)
    if (commits.length === 0) return head
    // Commits main already holds reached the branch through a merge: they are not its work.
    const own = await this.ownCommits(workspace.path, range, mainBranch)
    const remapped = new Map<string, string>()
    for (const commit of commits) {
      const parents = commit.parents.map((parent) => remapped.get(parent) ?? parent)
      const subject = commit.message.split(/\r?\n/, 1)[0] ?? ""
      const rewrite = own.has(commit.sha) && subject !== message
      const text = rewrite ? `${message}\n\n${commit.message}` : commit.message
      const parentMoved = parents.some((parent, index) => parent !== commit.parents[index])
      remapped.set(commit.sha, rewrite || parentMoved ? await this.commitTree(workspace.path, commit, parents, text) : commit.sha)
    }
    const rewritten = remapped.get(commits.at(-1)!.sha)!
    if (rewritten === head) return head
    await this.git(workspace.path, ["update-ref", `refs/heads/${workspace.branch}`, rewritten, head])
    return rewritten
  }

  /**
   * `base..HEAD` oldest first, with the parents each commit had. One `git log` carries every field
   * of every commit: a rewrite of N commits then costs one process, not two per commit. Records are
   * NUL-separated so no text of a commit message can forge a boundary; `--no-show-signature` keeps a
   * user's `log.showSignature` from adding text, and `--encoding=UTF-8` fixes the bytes of `%B`.
   */
  private async branchCommits(cwd: string, range: string): Promise<Array<{ sha: string; parents: string[]; tree: string; message: string; author: Identity; committer: Identity }>> {
    const fields = ["%H", "%P", "%T", "%an", "%ae", "%aI", "%cn", "%ce", "%cI", "%B"]
    const listed = await this.git(cwd, ["log", "--topo-order", "--reverse", "--no-show-signature", "--encoding=UTF-8", "-z", `--format=${fields.join("%x1f")}`, range])
    return listed.split("\x00").filter(Boolean).map((record) => {
      const [sha, parents, tree, authorName, authorEmail, authorDate, committerName, committerEmail, committerDate, ...body] = record.split("\x1f")
      return {
        sha: sha!,
        parents: parents ? parents.split(" ").filter(Boolean) : [],
        tree: tree!,
        message: body.join("\x1f").replace(/(?:\r?\n)+$/, ""),
        author: { name: authorName!, email: authorEmail!, date: authorDate! },
        committer: { name: committerName!, email: committerEmail!, date: committerDate! },
      }
    })
  }

  /**
   * The commits of the range that are the branch's own: not merge commits, and not the ones the target
   * branch already holds. Ownership is decided against the target branch, never against the parents of
   * a merge: when a dev session brings the branch up to date with `git merge origin/main`, the branch
   * tip is the *first* parent and main's commits are the second, so following the first parent would
   * hand colleagues' commits to the rewrite and leave the branch's own pre-merge work untouched.
   */
  private async ownCommits(cwd: string, range: string, mainBranch: string): Promise<Set<string>> {
    const target = this.remoteRef(mainBranch)
    const known = await this.hasRef(cwd, target)
    const listed = await this.git(cwd, ["rev-list", "--no-merges", range, ...(known ? ["--not", target] : [])])
    return new Set(listed.split("\n").filter(Boolean))
  }

  /** A commit with exactly the tree, parents, message and identities of another; only its SHA differs. */
  private async commitTree(
    cwd: string,
    commit: { tree: string; author: Identity; committer: Identity },
    parents: string[],
    message: string,
  ): Promise<string> {
    const result = await this.run(cwd, ["commit-tree", commit.tree, ...parents.flatMap((parent) => ["-p", parent]), "-F", "-"], {
      input: `${message}\n`,
      env: {
        GIT_AUTHOR_NAME: commit.author.name, GIT_AUTHOR_EMAIL: commit.author.email, GIT_AUTHOR_DATE: commit.author.date,
        GIT_COMMITTER_NAME: commit.committer.name, GIT_COMMITTER_EMAIL: commit.committer.email, GIT_COMMITTER_DATE: commit.committer.date,
      },
    })
    if (result.code !== 0) throw new GitError("commit-tree", result.killed === "timeout" ? "timed out" : tail(result.stderr || result.stdout, 5))
    return result.stdout.trim()
  }

  private async requireRemote(repoDir: string) {
    const remote = await this.run(repoDir, ["remote", "get-url", this.remote])
    if (remote.code !== 0) throw new GitError("remote", `${repoDir} has no remote "${this.remote}": dev-rover merges by pushing to it`)
  }

  private async isAncestor(cwd: string, ancestor: string, of: string): Promise<boolean> {
    return (await this.run(cwd, ["merge-base", "--is-ancestor", ancestor, of])).code === 0
  }

  private run(cwd: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) {
    // The signal stops the run, and kills a command that hangs: a command started after the stop is
    // the stop's own bookkeeping (publishing the branch, recording the marker), and must still run,
    // or the tracker never learns what happened.
    const signal = this.options.signal
    return exec("git", args, {
      cwd,
      env: { ...UNATTENDED, ...options.env },
      timeout: this.options.timeout ?? 10 * 60_000,
      ...(options.input !== undefined ? { input: options.input } : {}),
      ...(signal && !signal.aborted ? { signal } : {}),
    })
  }

  private async git(cwd: string, args: string[], trim = true): Promise<string> {
    const result = await this.run(cwd, args)
    if (result.code !== 0) {
      const why = result.killed === "timeout" ? "timed out" : result.killed === "aborted" ? "stopped" : tail(result.stderr || result.stdout, 10)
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
