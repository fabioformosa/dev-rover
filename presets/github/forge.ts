import { exec } from "../../src/adapters/exec.ts"
import type { ScriptContext } from "../../src/adapters/registry.ts"
import { isPlainObject } from "../../src/config/jsonc.ts"
import type { ForgeCommit, ForgeFile, ForgePort, ForgePull, PullRequest } from "../../src/engine/types.ts"

const GITHUB_REMOTE = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+?)\/?$/i
const SHA = /^[0-9a-f]{40}$/i
const env = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }
/** GitHub stops the changed-file list here: past it the list is incomplete, and the report says so. */
const FILE_CAP = 3000
/** The flags every paginated list of the REST API is read with. */
const PAGES = ["--method", "GET", "--paginate", "--slurp", "-f", "per_page=100"]

export async function githubRepository(dir: string, signal?: AbortSignal): Promise<string> {
  const read = async (flags: string[]) => {
    const remote = await exec("git", ["remote", "get-url", ...flags, "origin"], { cwd: dir, ...(signal ? { signal } : {}) })
    const match = GITHUB_REMOTE.exec(remote.stdout.trim().replace(/\.git\/?$/i, ""))
    if (remote.code !== 0 || !match || /^\.+$/.test(match[2]!)) throw new Error("the github forge requires a GitHub.com origin (HTTPS or SSH)")
    return `${match[1]}/${match[2]}`
  }
  const [fetchRepo, pushRepo] = await Promise.all([read([]), read(["--push", "--all"])])
  if (fetchRepo.toLowerCase() !== pushRepo.toLowerCase()) throw new Error("the github forge requires the same origin repository for fetch and push")
  return pushRepo
}

export default async function create(_options: Record<string, unknown>, context: ScriptContext): Promise<ForgePort> {
  const repository = await githubRepository(context.projectDir, context.signal)
  return githubForge(repository, async (args, stdin) => {
    let result
    try {
      result = await exec("gh", ["api", ...args, "--hostname", "github.com"], {
        cwd: context.projectDir, env, timeout: 60_000,
        ...(context.signal ? { signal: context.signal } : {}), ...(stdin !== undefined ? { input: stdin } : {}),
      })
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") throw error
      throw new Error("the GitHub CLI (gh) is not installed: install it from https://cli.github.com and run `gh auth login --hostname github.com`")
    }
    if (result.code !== 0) throw new Error(ghFailure(result.stderr.trim() || String(result.killed || result.code)))
    return JSON.parse(result.stdout) as unknown
  })
}

/**
 * A failed `gh api` as the human must read it: the one thing to fix, not the CLI's raw status. A
 * missing, expired or under-scoped sign-in is the common case of a 401/403, and it is actionable on
 * its own.
 */
export function ghFailure(detail: string): string {
  if (/\b(?:401|403)\b|authenticat|bad credentials|not logged in/i.test(detail)) {
    return "the GitHub CLI is not authenticated or does not have access to this repository: run `gh auth login --hostname github.com`"
  }
  return `GitHub CLI request failed: ${detail}`
}

/** REST exposes the actual merge SHA for all three merge methods, unlike the MCP's trimmed PR response. */
export function githubForge(repository: string, api: (args: string[], stdin?: string) => Promise<unknown>): ForgePort {
  const endpoint = `repos/${repository}/pulls`
  const comments = `repos/${repository}/issues`
  const owner = repository.split("/")[0]!
  const isBranch = (branch: unknown, ref: string) => isPlainObject(branch) && branch.ref === ref
    && isPlainObject(branch.repo) && typeof branch.repo.full_name === "string" && branch.repo.full_name.toLowerCase() === repository.toLowerCase()
  function pull(raw: unknown, head: string, base: string): PullRequest & { headSha: string; raw: Record<string, unknown> } {
    if (!isPlainObject(raw) || typeof raw.number !== "number" || !Number.isSafeInteger(raw.number) || raw.number < 1
      || !isPlainObject(raw.head) || typeof raw.head.sha !== "string" || !SHA.test(raw.head.sha)
      || !isBranch(raw.head, head) || !isBranch(raw.base, base)
      || typeof raw.html_url !== "string" || raw.html_url.toLowerCase() !== `https://github.com/${repository}/pull/${raw.number}`.toLowerCase()) {
      throw new Error("GitHub returned an unexpected pull request for the configured repository and branches")
    }
    return { number: raw.number, url: raw.html_url, headSha: raw.head.sha, raw }
  }
  return {
    async open({ head, base, sha, title, body }) {
      const find = async () => {
        const pages = await api([endpoint, "--method", "GET", "--paginate", "--slurp",
          "-f", `head=${owner}:${head}`, "-f", `base=${base}`, "-f", "state=all", "-f", "per_page=100"])
        if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("GitHub returned an invalid pull request list")
        const found = pages.flat().map((raw) => pull(raw, head, base))
        const existing = found.find((p) => p.raw.state === "open")
          ?? found.find((p) => p.headSha === sha && (p.raw.merged === true || typeof p.raw.merged_at === "string"))
        if (existing && existing.headSha !== sha) throw new Error(`existing pull request has a different head SHA: ${existing.url}`)
        return existing
      }
      let pr = await find()
      if (!pr) {
        try {
          pr = pull(await api([endpoint, "--method", "POST", "--input", "-"], JSON.stringify({ head, base, title, body })), head, base)
        } catch (error) {
          // A concurrent or timed-out creation may already have opened it.
          pr = await find()
          if (!pr) throw error
        }
      }
      if (pr.headSha !== sha) throw new Error(`pull request head differs from the reviewed SHA: ${pr.url}`)
      return { number: pr.number, url: pr.url }
    },
    async read({ number, url, head, base }) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request number")
      const pr = pull(await api([`${endpoint}/${number}`]), head, base)
      if (pr.number !== number || pr.url !== url) throw new Error("GitHub returned an unexpected pull request identity")
      const { raw, headSha } = pr
      if (raw.state === "open" && raw.merged === false) return { status: "open", headSha }
      if (raw.state === "closed" && raw.merged === false) return { status: "closed", headSha }
      if (raw.state === "closed" && raw.merged === true && typeof raw.merge_commit_sha === "string" && SHA.test(raw.merge_commit_sha)) {
        return { status: "merged", headSha, mergeSha: raw.merge_commit_sha }
      }
      throw new Error("GitHub did not report a valid pull request state or merge SHA")
    },
    async pull({ number }) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request number")
      const raw = await readOne(number)
      const [commitPages, filePages, issueComments, reviewComments] = await Promise.all([
        pages(`${endpoint}/${number}/commits`, number),
        pages(`${endpoint}/${number}/files`, number),
        pages(`${comments}/${number}/comments`, number),
        pages(`${endpoint}/${number}/comments`, number),
      ])
      return detail(repository, number, raw, commitPages, filePages, issueComments, reviewComments)
    },
  }

  /** The pull request itself, a missing one named as such instead of as a raw CLI failure. */
  async function readOne(number: number): Promise<Record<string, unknown>> {
    try {
      const raw = await api([`${endpoint}/${number}`])
      if (!isPlainObject(raw)) throw new Error(shapeError(repository, number))
      return raw
    } catch (error) {
      if (error instanceof Error && /\b404\b|not found/i.test(error.message)) throw new Error(`pull request #${number} was not found in ${repository}`)
      throw error
    }
  }

  /** One paginated list, every page flattened; a page that is not a list of objects is an unexpected answer. */
  async function pages(path: string, number: number): Promise<Record<string, unknown>[]> {
    const raw = await api([path, ...PAGES])
    if (!Array.isArray(raw) || !raw.every(Array.isArray) || !raw.flat().every(isPlainObject)) throw new Error(shapeError(repository, number))
    return raw.flat()
  }
}

/** The unexpected answer of one read, as the human must read it. */
function shapeError(repository: string, number: number): string {
  return `GitHub returned an unexpected answer for pull request #${number} of ${repository}: check that \`gh\` is authenticated for that repository`
}

/** The pull request, its commits, its files and its comment ids, from the answers of one read. */
function detail(
  repository: string,
  number: number,
  raw: Record<string, unknown>,
  commits: Record<string, unknown>[],
  files: Record<string, unknown>[],
  issueComments: Record<string, unknown>[],
  reviewComments: Record<string, unknown>[],
): ForgePull {
  const head = isPlainObject(raw.head) ? raw.head : undefined
  const base = isPlainObject(raw.base) ? raw.base : undefined
  const user = isPlainObject(raw.user) ? raw.user : undefined
  if (typeof raw.number !== "number" || raw.number !== number
    || typeof raw.html_url !== "string" || raw.html_url.toLowerCase() !== `https://github.com/${repository}/pull/${number}`.toLowerCase()
    || typeof raw.title !== "string" || typeof user?.login !== "string"
    || (raw.state !== "open" && raw.state !== "closed")
    || typeof base?.ref !== "string"
    || typeof head?.ref !== "string" || typeof head.sha !== "string" || !SHA.test(head.sha)) {
    throw new Error(shapeError(repository, number))
  }
  const headRepo = isPlainObject(head.repo) && typeof head.repo.full_name === "string" ? head.repo.full_name : undefined
  return {
    number,
    url: raw.html_url,
    title: raw.title,
    ...(typeof raw.body === "string" ? { description: raw.body } : {}),
    author: user.login,
    state: raw.state,
    merged: raw.merged === true,
    draft: raw.draft === true,
    base: base.ref,
    headSha: head.sha,
    headRef: head.ref,
    ...(headRepo !== undefined ? { headRepo } : {}),
    fork: headRepo !== undefined && headRepo.toLowerCase() !== repository.toLowerCase(),
    commits: commits.map((commit) => commitOf(commit, repository, number)),
    files: files.map((file) => fileOf(file, repository, number)),
    filesTruncated: files.length >= FILE_CAP,
    comments: [
      ...issueComments.map((comment) => `issue:${idOf(comment, repository, number)}`),
      ...reviewComments.map((comment) => `review:${idOf(comment, repository, number)}`),
    ].sort((a, b) => a.localeCompare(b)),
  }
}

function commitOf(raw: Record<string, unknown>, repository: string, number: number): ForgeCommit {
  const commit = isPlainObject(raw.commit) ? raw.commit : undefined
  const author = isPlainObject(raw.author) ? raw.author : undefined
  const message = typeof commit?.message === "string" ? commit.message : undefined
  if (typeof raw.sha !== "string" || !SHA.test(raw.sha) || message === undefined) throw new Error(shapeError(repository, number))
  return { sha: raw.sha, subject: message.split("\n")[0]!.trim(), author: authorOf(author, commit, repository, number) }
}

/** Who made the commit: the GitHub login when the account still exists, else the name in the commit. */
function authorOf(author: Record<string, unknown> | undefined, commit: Record<string, unknown> | undefined, repository: string, number: number): string {
  if (typeof author?.login === "string") return author.login
  const committed = commit && isPlainObject(commit.author) ? commit.author : undefined
  if (typeof committed?.name === "string") return committed.name
  throw new Error(shapeError(repository, number))
}

function fileOf(raw: Record<string, unknown>, repository: string, number: number): ForgeFile {
  if (typeof raw.filename !== "string" || typeof raw.status !== "string"
    || typeof raw.additions !== "number" || typeof raw.deletions !== "number") {
    throw new Error(shapeError(repository, number))
  }
  return {
    path: raw.filename,
    status: raw.status,
    additions: raw.additions,
    deletions: raw.deletions,
    ...(typeof raw.patch === "string" ? { patch: raw.patch } : {}),
  }
}

function idOf(raw: Record<string, unknown>, repository: string, number: number): number {
  if (typeof raw.id !== "number" || !Number.isSafeInteger(raw.id)) throw new Error(shapeError(repository, number))
  return raw.id
}
