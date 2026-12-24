import { exec } from "../../src/adapters/exec.ts"
import type { ScriptContext } from "../../src/adapters/registry.ts"
import { isPlainObject } from "../../src/config/jsonc.ts"
import { mergeMethodOf } from "../../src/engine/verdict.ts"
import type {
  ForgeComment, ForgeCommit, ForgeConversation, ForgeFile, ForgePort, ForgePull, ForgeReply, ForgeReplyForm, ForgeReview,
  ForgeReviewInput, ForgeReviewThread, MergeMethod, PullRequest, VerdictAction,
} from "../../src/engine/types.ts"

const GITHUB_REMOTE = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+?)\/?$/i
const SHA = /^[0-9a-f]{40}$/i
const env = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }
/** GitHub stops the changed-file list here: past it the list is incomplete, and the report says so. */
const FILE_CAP = 3000
/** The flags every paginated list of the REST API is read with. */
const PAGES = ["--method", "GET", "--paginate", "--slurp", "-f", "per_page=100"]
/**
 * The review threads of one pull request, with their resolution: REST exposes the comments but not
 * whether a thread was resolved, so the threads are read from the GraphQL API, the pagination gh
 * drives through `$endCursor`.
 */
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 100) {
            nodes { databaseId author { login } body createdAt path line originalLine replyTo { databaseId } }
          }
        }
      }
    }
  }
}`
/** The decisions this forge performs, in the order the engine offers them. */
const ACTIONS: readonly VerdictAction[] = ["approve", "request-changes", "comment", "merge", "close"]

/** The owner/repository a GitHub.com origin URL names, or undefined for any other origin. */
export function githubOriginSlug(origin: string | undefined): string | undefined {
  if (!origin) return undefined
  const match = GITHUB_REMOTE.exec(origin.trim().replace(/\.git\/?$/i, ""))
  if (!match || /^\.+$/.test(match[2]!)) return undefined
  return `${match[1]}/${match[2]}`
}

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

export default async function create(options: Record<string, unknown>, context: ScriptContext): Promise<ForgePort> {
  // The configuration schema leaves forge.options free-form, so the preset is where a merge method
  // that GitHub would refuse is rejected, before anything reaches the forge.
  const mergeMethod = mergeMethodOf(options)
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
  }, { mergeMethod })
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
export function githubForge(
  repository: string,
  api: (args: string[], stdin?: string) => Promise<unknown>,
  options: { mergeMethod?: MergeMethod } = {},
): ForgePort {
  const endpoint = `repos/${repository}/pulls`
  const comments = `repos/${repository}/issues`
  const mergeMethod = options.mergeMethod ?? "merge"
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
    async actions() {
      return ACTIONS
    },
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
    async verdict({ number, action, headSha, text, mergeMethod: method }) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request number")
      if (!ACTIONS.includes(action)) throw new Error(`the github forge performs no "${action}" verdict`)
      if (!SHA.test(headSha)) throw new Error("the verdict must name the confirmed head SHA")
      switch (action) {
        case "approve":
        case "request-changes": {
          if (action === "request-changes" && !hasText(text)) throw new Error("request changes needs the human's text")
          const event = action === "approve" ? "APPROVE" : "REQUEST_CHANGES"
          const body = hasText(text) ? { event, body: text } : { event }
          return urlOf(await api([`${endpoint}/${number}/reviews`, "--method", "POST", "--input", "-"], JSON.stringify(body)))
        }
        case "comment": {
          if (!hasText(text)) throw new Error("a comment needs the human's text")
          return urlOf(await api([`${comments}/${number}/comments`, "--method", "POST", "--input", "-"], JSON.stringify({ body: text })))
        }
        case "merge": {
          // The head is part of the body: GitHub answers 409 when it has moved since the human confirmed it.
          const body = { merge_method: method ?? mergeMethod, sha: headSha }
          try {
            return urlOf(await api([`${endpoint}/${number}/merge`, "--method", "PUT", "--input", "-"], JSON.stringify(body)))
          } catch (error) {
            throw mergeFailure(error)
          }
        }
        case "close":
          return urlOf(await api([`${endpoint}/${number}`, "--method", "PATCH", "--input", "-"], JSON.stringify({ state: "closed" })))
      }
    },
    async publishReview(input) {
      const review = await publish(input)
      // The inline ids live on the review's own comment list: the creation answer does not carry them.
      const commentIds = input.comments.length === 0 ? [] : (await pages(`${endpoint}/${input.number}/reviews/${review.reviewId}/comments`, input.number))
        .map((comment) => idOf(comment, repository, input.number))
      return { ...review, commentIds }
    },
    async conversation({ number }) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request number")
      const [user, threadPages, issues] = await Promise.all([
        api(["user"]),
        readThreads(number),
        pages(`${comments}/${number}/comments`, number),
      ])
      if (!isPlainObject(user) || typeof user.login !== "string" || user.login.trim().length === 0) {
        throw new Error("GitHub did not report the authenticated login: run `gh auth login --hostname github.com` and try again")
      }
      return {
        login: user.login,
        threads: threadPages.flatMap((page) => reviewThreadsOf(page, repository, number).map((thread) => threadOf(thread, repository, number))),
        general: issues.map((comment) => commentOf(comment, repository, number)),
      } satisfies ForgeConversation
    },
    async reply({ number, commentId, form, body }) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request number")
      if (!Number.isSafeInteger(commentId) || commentId < 1) throw new Error("the reply must name the comment it answers")
      if (!hasText(body)) throw new Error("the reply needs its text")
      const path = replyPath(endpoint, comments, number, commentId, form)
      const raw = await api([path, "--method", "POST", "--input", "-"], JSON.stringify({ body }))
      if (!isPlainObject(raw) || typeof raw.id !== "number" || !Number.isSafeInteger(raw.id) || raw.id < 1) {
        throw new Error(shapeError(repository, number))
      }
      return { commentId: raw.id, ...(typeof raw.html_url === "string" ? { url: raw.html_url } : {}) } satisfies ForgeReply
    },
  }

  /**
   * One `POST /pulls/<n>/reviews` with `COMMENT`, pinned to the confirmed head: the verdict is never
   * moved by publishing findings, and a review on one head cannot land on another.
   */
  async function publish(input: ForgeReviewInput): Promise<ForgeReview> {
    if (!Number.isSafeInteger(input.number) || input.number < 1) throw new Error("invalid pull request number")
    if (!SHA.test(input.headSha)) throw new Error("the review must name the confirmed head SHA")
    if (!hasText(input.body)) throw new Error("the review needs its summary body")
    for (const comment of input.comments) {
      if (!hasText(comment.path) || !Number.isSafeInteger(comment.line) || comment.line < 1 || !hasText(comment.body)) {
        throw new Error("every inline comment needs a path, a positive line and a body")
      }
    }
    const body: Record<string, unknown> = { commit_id: input.headSha, event: "COMMENT", body: input.body }
    if (input.comments.length > 0) {
      body.comments = input.comments.map((comment) => ({ path: comment.path, line: comment.line, side: "RIGHT", body: comment.body }))
    }
    const raw = await api([`${endpoint}/${input.number}/reviews`, "--method", "POST", "--input", "-"], JSON.stringify(body))
    if (!isPlainObject(raw) || typeof raw.id !== "number" || !Number.isSafeInteger(raw.id) || raw.id < 1) {
      throw new Error(shapeError(repository, input.number))
    }
    return { reviewId: raw.id, commentIds: [], ...(typeof raw.html_url === "string" ? { url: raw.html_url } : {}) }
  }

  /**
   * The review threads of the pull request, every page: an answer that is not a page of threads is an
   * unexpected one, never an empty conversation. GitHub returns up to 100 threads per page and up to
   * 100 comments per thread; a longer thread is read as its first 100 comments.
   */
  async function readThreads(number: number): Promise<unknown[]> {
    const name = repository.split("/")[1]!
    const raw = await api(["graphql", "--paginate", "--slurp",
      "-f", `query=${THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])
    if (!Array.isArray(raw)) throw new Error(shapeError(repository, number))
    return raw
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

/** Where the verdict landed, when GitHub reports it: a review, a comment, or the pull request. */
function urlOf(raw: unknown): { url?: string } {
  return isPlainObject(raw) && typeof raw.html_url === "string" ? { url: raw.html_url } : {}
}

function hasText(text: string | undefined): text is string {
  return typeof text === "string" && text.trim().length > 0
}

/**
 * A refused merge, as the human must read it: GitHub answers 405 when the pull request is not
 * mergeable and 409 when its head moved after the confirmation. The CLI's own message stays.
 */
function mergeFailure(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/\b405\b/.test(message)) return new Error(`GitHub refused the merge: the pull request is not mergeable (HTTP 405). ${message}`)
  if (/\b409\b/.test(message)) return new Error(`GitHub refused the merge: the pull request head moved after you confirmed it (HTTP 409). ${message}`)
  return error instanceof Error ? error : new Error(message)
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

/** Where one reply is posted: the thread's replies, or the pull request's general comments. */
function replyPath(endpoint: string, comments: string, number: number, commentId: number, form: ForgeReplyForm): string {
  if (form === "thread") return `${endpoint}/${number}/comments/${commentId}/replies`
  if (form === "general") return `${comments}/${number}/comments`
  throw new Error(`the github forge posts no "${String(form)}" reply`)
}

/** The `reviewThreads.nodes` of one GraphQL page, or an unexpected answer. */
function reviewThreadsOf(page: unknown, repository: string, number: number): unknown[] {
  const data = isPlainObject(page) ? page.data : undefined
  const repo = isPlainObject(data) ? data.repository : undefined
  const pullRequest = isPlainObject(repo) ? repo.pullRequest : undefined
  const threads = isPlainObject(pullRequest) ? pullRequest.reviewThreads : undefined
  const nodes = isPlainObject(threads) ? threads.nodes : undefined
  if (!Array.isArray(nodes)) throw new Error(shapeError(repository, number))
  return nodes
}

/** One review thread, with the location its first located comment names. */
function threadOf(raw: unknown, repository: string, number: number): ForgeReviewThread {
  const comments = isPlainObject(raw) && isPlainObject(raw.comments) ? raw.comments.nodes : undefined
  if (!isPlainObject(raw) || typeof raw.isResolved !== "boolean" || !Array.isArray(comments)) {
    throw new Error(shapeError(repository, number))
  }
  const read = comments.map((comment) => reviewCommentOf(comment, repository, number))
  const located = read.find((entry) => entry.path !== undefined && entry.line !== undefined)
  return {
    ...(typeof raw.id === "string" || typeof raw.id === "number" ? { id: raw.id } : {}),
    resolved: raw.isResolved,
    ...(located?.path !== undefined ? { path: located.path } : {}),
    ...(located?.line !== undefined ? { line: located.line } : {}),
    comments: read.map((entry) => entry.comment),
  }
}

/** One review comment, with the file and line it hangs on when the thread names them. */
function reviewCommentOf(raw: unknown, repository: string, number: number): { comment: ForgeComment; path?: string; line?: number } {
  const author = isPlainObject(raw) ? raw.author : undefined
  if (!isPlainObject(raw) || typeof raw.databaseId !== "number" || !Number.isSafeInteger(raw.databaseId)
    || !isPlainObject(author) || typeof author.login !== "string"
    || typeof raw.body !== "string" || typeof raw.createdAt !== "string") {
    throw new Error(shapeError(repository, number))
  }
  const path = typeof raw.path === "string" ? raw.path : undefined
  const line = namedLine(raw)
  const replyTo = isPlainObject(raw.replyTo) && typeof raw.replyTo.databaseId === "number" ? raw.replyTo.databaseId : undefined
  return {
    comment: {
      id: raw.databaseId,
      author: author.login,
      body: raw.body,
      createdAt: raw.createdAt,
      ...(replyTo !== undefined ? { replyToId: replyTo } : {}),
    },
    ...(path !== undefined ? { path } : {}),
    ...(line !== undefined ? { line } : {}),
  }
}

/** The line a review comment hangs on: the current one, or the original line of an outdated thread. */
function namedLine(raw: Record<string, unknown>): number | undefined {
  if (typeof raw.line === "number") return raw.line
  if (typeof raw.originalLine === "number") return raw.originalLine
  return undefined
}

/** One general comment of the pull request. */
function commentOf(raw: Record<string, unknown>, repository: string, number: number): ForgeComment {
  const user = isPlainObject(raw.user) ? raw.user : undefined
  if (typeof raw.id !== "number" || !Number.isSafeInteger(raw.id) || typeof user?.login !== "string"
    || typeof raw.body !== "string" || typeof raw.created_at !== "string") {
    throw new Error(shapeError(repository, number))
  }
  return { id: raw.id, author: user.login, body: raw.body, createdAt: raw.created_at }
}
