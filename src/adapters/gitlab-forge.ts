import { isPlainObject } from "../config/jsonc.ts"
import { REVIEW_MARKER } from "../engine/pull-publish.ts"
import { ForgePartialVerdictError } from "../engine/types.ts"
import type {
  ForgeComment, ForgeCommit, ForgeConversation, ForgeFile, ForgePort, ForgePull, ForgeReply, ForgeReplyForm, ForgeReview,
  ForgeReviewInput, ForgeReviewThread, MergeMethod, PullRequest, VerdictAction,
} from "../engine/types.ts"
import { originOf } from "../repos/index.ts"
import { forgeActions } from "./forge-ops.ts"
import { parseAnswer, type Invoker } from "./operations.ts"

/** The only host this forge serves: self-managed GitLab is out of scope and refused when the forge is created. */
const HOST = "gitlab.com"
/** The SHA-1 GitLab reports, and the SHA-256 a project may use instead. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
/** The most inline comments one `submit_review` call carries; the rest go to the summary. */
const INLINE_CAP = 20
/** The `full_patch` pages one read follows before it reports the patch list truncated. */
const PATCH_PAGES = 20
/** The fixed English opening of the request-changes note, which the engine's prose cannot carry. */
const CHANGES_REQUESTED = "Changes requested by dev-rover."

/** The project a GitLab.com origin names. */
export interface GitLabOrigin {
  /** `group/sub/project`, including nested groups: the project path the API calls name. */
  project: string
  /** The project's web url, without a trailing slash. */
  url: string
}

/**
 * The project of a GitLab.com origin, HTTPS or SSH. Any other host is refused: self-managed GitLab is
 * out of scope, and identity has to be checked against a host the preset knows.
 */
export function gitlabOrigin(origin: string | undefined): GitLabOrigin {
  const remote = cleanRemote(origin)
  const parts = remote === undefined ? undefined : remoteParts(remote)
  if (!parts) throw new Error("the gitlab forge requires a GitLab.com origin (HTTPS or SSH)")
  if (parts.host.toLowerCase() !== HOST) {
    throw new Error(`the gitlab forge supports only GitLab.com (${HOST}): ${parts.host} is a self-managed origin`)
  }
  const project = stripSlashes(parts.path)
  if (project.length === 0 || project.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error("the gitlab forge requires a GitLab.com origin naming a project path, such as https://gitlab.com/group/project or git@gitlab.com:group/project")
  }
  return { project, url: `https://${HOST}/${project}` }
}

/** The origin without the shapes Git stores it in around the url. */
function cleanRemote(origin: string | undefined): string | undefined {
  if (origin === undefined) return undefined
  let remote = origin.trim()
  while (remote.endsWith("/")) remote = remote.slice(0, -1)
  if (remote.toLowerCase().endsWith(".git")) remote = remote.slice(0, -4)
  return remote
}

/** The path without its leading and trailing slashes. */
function stripSlashes(path: string): string {
  let trimmed = path
  while (trimmed.startsWith("/")) trimmed = trimmed.slice(1)
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1)
  return trimmed
}

/** The host and the project path of an HTTPS, `ssh://` or scp-style remote; undefined for anything else. */
function remoteParts(remote: string): { host: string; path: string } | undefined {
  if (/^[A-Za-z]:[\\/]/.test(remote)) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    if (!/^(?:https|ssh):\/\//i.test(remote)) return undefined
    try {
      const url = new URL(remote)
      return { host: url.hostname, path: url.pathname }
    } catch {
      return undefined
    }
  }
  const match = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(remote)
  return match ? { host: match[1]!, path: match[2]! } : undefined
}

/**
 * The merge method `forge.options.merge_method` names: `merge` (a merge commit) or `squash`. GitLab
 * decides rebase at project level, so `rebase` is refused at creation rather than silently replaced.
 */
export function gitlabMergeMethod(options: Record<string, unknown>): "merge" | "squash" {
  const value = options.merge_method ?? "merge"
  if (value === "merge" || value === "squash") return value
  throw new Error(`forge.options.merge_method accepts "merge" or "squash": GitLab decides rebase at project level, so ${JSON.stringify(value)} is refused`)
}

export interface GitLabForgeInput {
  /** The adapter name, for the messages a human reads. */
  adapter: string
  options: Record<string, unknown>
  invoker: Invoker
  /** The repository whose origin names the project. */
  repoDir: string
  /** Tests may name the origin instead of reading a repository. */
  origin?: string
}

/**
 * A GitLab.com merge request through the GitLab MCP server's `merge_requests` and `core` toolsets.
 * The preset's operation map declares the tool of each operation and, through it, the capabilities
 * the engine offers; the adapter supplies the GitLab-shaped arguments. Credentials belong to the MCP
 * server: none reaches dev-rover's configuration, its record or its output.
 */
export class GitLabForge implements ForgePort {
  private readonly operations: Record<string, unknown>
  private readonly options: Record<string, unknown>
  private readonly invoker: Invoker
  private readonly adapter: string
  private readonly server: string
  private readonly origin: GitLabOrigin

  constructor(input: GitLabForgeInput) {
    const operations = input.options.operations
    if (!isPlainObject(operations)) throw new Error(`forge adapter "${input.adapter}": options.operations is missing`)
    if (operationOf(operations, "pull") === undefined) {
      throw new Error(`forge adapter "${input.adapter}": options.operations.pull is missing or is not an operation: the merge request read needs it`)
    }
    this.operations = operations
    this.options = input.options
    this.invoker = input.invoker
    this.adapter = input.adapter
    this.server = typeof input.options.server === "string" && input.options.server ? input.options.server : "gitlab"
    this.origin = gitlabOrigin(input.origin ?? originOf(input.repoDir))
    // A merge method GitLab cannot perform is refused before anything reaches the forge.
    gitlabMergeMethod(input.options)
  }

  async actions(): Promise<readonly VerdictAction[]> {
    return forgeActions(this.operations)
  }

  /** The method the confirmation shows: `forge.options.merge_method` decides it for GitLab. */
  mergeMethod(): MergeMethod {
    return gitlabMergeMethod(this.options)
  }

  async open({ head, base, sha, title, body }: { head: string; base: string; sha: string; title: string; body: string }): Promise<PullRequest> {
    if (!SHA.test(sha)) throw new Error("the reviewed SHA is not a commit hash")
    const input = {
      project: this.origin.project, source_branch: head, target_branch: base, title, description: body,
    }
    let answer: unknown
    try {
      answer = await this.run("open", input)
    } catch (error) {
      // A merge request may already be open for these branches: recover it instead of failing a run
      // that opened it, or that a timed-out creation left behind.
      const existing = await this.find(head, base)
      if (!existing) throw error
      answer = existing.raw
    }
    const mr = mergeRequestOf(answer, this.origin, this.adapter)
    if (mr.raw.source_branch !== head || mr.raw.target_branch !== base) {
      throw new Error("GitLab returned an unexpected merge request for the configured branches")
    }
    const live = headShaOf(mr)
    if (live !== sha) throw new Error(`merge request head differs from the reviewed SHA: ${mr.url}`)
    return { number: mr.number, url: mr.url }
  }

  async read({ number, url, head, base }: { number: number; url: string; head: string; base: string }): Promise<
    { status: "open" | "closed"; headSha: string } | { status: "merged"; headSha: string; mergeSha: string }
  > {
    const mr = await this.mergeRequest(validNumber(number), ["diffs"])
    if (mr.url.toLowerCase() !== url.toLowerCase() || mr.raw.source_branch !== head || mr.raw.target_branch !== base) {
      throw new Error("GitLab returned an unexpected merge request identity")
    }
    return readStateOf(mr, this.origin)
  }

  async pull({ number }: { number: number }): Promise<ForgePull> {
    const mr = await this.mergeRequest(validNumber(number))
    const read = patchRead(mr.raw.diffs_overflow === true)
    await this.patches(mr.number, read)
    const changes = changesOf(mr.raw, this.adapter)
    const commits = commitsOf(mr.raw.commits, this.adapter, mr.number)
    const general = notesOf(mr.raw.notes, this.adapter, mr.number)
    const discussions = discussionsOf(mr.raw.discussions, this.adapter, mr.number)
    const headRepo = headRepoOf(mr.raw, this.origin)
    const threads = threadsOf(general, discussions)
    return {
      number: mr.number,
      url: mr.url,
      title: titleOf(mr.raw, this.adapter, mr.number),
      ...(typeof mr.raw.description === "string" ? { description: mr.raw.description } : {}),
      author: authorOf(mr.raw, this.adapter, mr.number),
      state: payloadState(mr.raw),
      merged: mr.raw.state === "merged",
      draft: mr.raw.draft === true,
      base: branchOf(mr.raw.target_branch, this.adapter, mr.number),
      headSha: headShaOf(mr),
      headRef: branchOf(mr.raw.source_branch, this.adapter, mr.number),
      ...(headRepo !== undefined ? { headRepo } : {}),
      fork: headRepo !== undefined && headRepo.toLowerCase() !== this.origin.project.toLowerCase(),
      commits,
      files: changes.map((change) => fileOf(change, read.patches, this.adapter)),
      filesTruncated: read.truncated,
      comments: [
        ...general.map((note) => `comment:${note.id}`),
        ...discussions.flatMap((discussion) => discussion.notes.map((note) => `comment:${note.id}`)),
      ].sort((a, b) => a.localeCompare(b)),
      ...(threads.length > 0 ? { threads } : {}),
    }
  }

  async verdict(input: { number: number; action: VerdictAction; headSha: string; text?: string; mergeMethod?: MergeMethod }): Promise<{ url?: string }> {
    const number = validNumber(input.number)
    if (!forgeActions(this.operations).includes(input.action)) {
      throw new Error(`the ${this.adapter} forge performs no "${input.action}" verdict`)
    }
    if (!SHA.test(input.headSha)) throw new Error("the verdict must name the confirmed head SHA")
    switch (input.action) {
      case "approve":
        return urlOf(await this.run("approve", {
          project: this.origin.project, merge_request_iid: number, method: "approve", sha: input.headSha,
          ...(hasText(input.text) ? { summary: input.text } : {}),
        }), this.origin)
      case "request-changes":
        return this.requestChanges(number, input.text)
      case "comment": {
        if (!hasText(input.text)) throw new Error("a comment needs the human's text")
        return urlOf(await this.run("comment", { project: this.origin.project, merge_request_iid: number, body: input.text }), this.origin)
      }
      case "merge":
        return this.merge(number, input.headSha)
      case "close":
        return urlOf(await this.run("decline", {
          project: this.origin.project, merge_request_iid: number, state_event: "close",
        }), this.origin)
    }
  }

  /**
   * One `submit_review` call: the anchored findings as inline comments, the rest in the summary. The
   * server takes at most twenty inline comments per call and cannot address a renamed file through
   * this call, so those findings are named in the summary instead. Nothing is sent twice, and a
   * refusal publishes nothing.
   */
  async publishReview(input: ForgeReviewInput): Promise<ForgeReview> {
    const number = validNumber(input.number)
    if (!SHA.test(input.headSha)) throw new Error("the review must name the confirmed head SHA")
    if (!hasText(input.body)) throw new Error("the review needs its summary body")
    for (const comment of input.comments) {
      if (!hasText(comment.path) || !Number.isSafeInteger(comment.line) || comment.line < 1 || !hasText(comment.body)) {
        throw new Error("every inline comment needs a path, a positive line and a body")
      }
    }
    // The merged result is what GitLab can address: a file renamed in this merge request cannot be
    // named through submit_review, so its findings go to the summary.
    const mr = await this.mergeRequest(number, ["diffs"])
    const renamed = renamedPaths(mr.raw, this.adapter)
    const inline: ForgeReviewInput["comments"] = []
    const summarized: ForgeReviewInput["comments"] = []
    for (const comment of input.comments) {
      if (!renamed.has(comment.path) && inline.length < INLINE_CAP) inline.push(comment)
      else summarized.push(comment)
    }
    const summary = summaryWithFallback(input.body, summarized)
    let answer: unknown
    try {
      answer = await this.run("review", {
        project: this.origin.project, merge_request_iid: number, method: "submit_review", sha: input.headSha,
        comments: inline.map((comment) => ({ file: comment.path, new_line: comment.line, body: comment.body })),
        summary,
      })
    } catch (error) {
      const where = inline.length > 0 ? ` on the inline comments (${anchorsOf(inline)})` : ""
      throw new Error(`GitLab refused the review${where}: ${messageOf(error)}. Nothing was published and the call was not retried`)
    }
    if (!isPlainObject(answer)) throw shapeError(this.adapter, number)
    const commentIds = idsOf(answer.notes)
    const reviewId = reportedReviewId(answer) ?? await this.readSummaryNote(number, summary)
    return { reviewId, commentIds, ...urlOf(answer, this.origin) }
  }

  async conversation({ number }: { number: number }): Promise<ForgeConversation> {
    const mr = await this.mergeRequest(validNumber(number), ["notes", "discussions"])
    const login = await this.login()
    return {
      login,
      threads: discussionsOf(mr.raw.discussions, this.adapter, mr.number).map((discussion): ForgeReviewThread => ({
        ...(discussion.id !== undefined ? { id: discussion.id } : {}),
        resolved: discussion.resolved,
        ...(discussion.path !== undefined ? { path: discussion.path } : {}),
        ...(discussion.line !== undefined ? { line: discussion.line } : {}),
        comments: discussion.notes.map((note) => note.comment),
      })),
      general: notesOf(mr.raw.notes, this.adapter, mr.number).map((note) => note.comment),
    } satisfies ForgeConversation
  }

  async reply({ number, commentId, form, body }: { number: number; commentId: number; form: ForgeReplyForm; body: string }): Promise<ForgeReply> {
    const id = validNumber(number)
    if (!Number.isSafeInteger(commentId) || commentId < 1) throw new Error("the reply must name the comment it answers")
    if (!hasText(body)) throw new Error("the reply needs its text")
    if (form !== "thread" && form !== "general") throw new Error(`the ${this.adapter} forge posts no "${String(form)}" reply`)
    // The on-behalf header names the authenticated account: an unreadable login stops before a write.
    await this.login()
    const discussion = form === "thread" ? await this.discussionOf(id, commentId) : undefined
    const answer = await this.run("reply", {
      project: this.origin.project, merge_request_iid: id, body,
      ...(discussion !== undefined ? { discussion_id: discussion, note_id: commentId, reply_discussion: true } : {}),
    })
    if (!isPlainObject(answer)) throw shapeError(this.adapter, id)
    const created = numericId(answer.id)
    if (created === undefined) throw shapeError(this.adapter, id)
    return { commentId: created } satisfies ForgeReply
  }

  /** The merge request, with the facets the caller needs, validated against the configured project. */
  private async mergeRequest(number: number, include: string[] = ["diffs", "commits", "notes", "discussions", "approvals"]): Promise<MergeRequest> {
    const answer = await this.run("pull", {
      project: this.origin.project, merge_request_iid: number, include, detail: "stats",
    })
    return mergeRequestOf(answer, this.origin, this.adapter, number)
  }

  /** The open merge request of the branches, when the server can answer one without an iid. */
  private async find(head: string, base: string): Promise<MergeRequest | undefined> {
    try {
      const answer = await this.run("pull", { project: this.origin.project, source_branch: head, target_branch: base })
      const mr = mergeRequestOf(answer, this.origin, this.adapter)
      return mr.raw.state === "opened" && mr.raw.source_branch === head && mr.raw.target_branch === base ? mr : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The patches of the change, paged with `diffs_after`. A page the server reports as overflowed, or
   * a page limit reached, marks the list truncated; a file the server omits keeps no patch, which the
   * report names as omitted rather than as an empty diff.
   */
  private async patches(number: number, read: PatchRead): Promise<void> {
    let cursor: string | undefined
    for (let page = 0; page < PATCH_PAGES; page++) {
      const answer = await this.run("patch", {
        project: this.origin.project, merge_request_iid: number, ...(cursor !== undefined ? { diffs_after: cursor } : {}),
      })
      cursor = collectPatches(answer, number, read, this.adapter)
      if (cursor.length === 0) return
    }
    read.truncated = true
  }

  /** The authenticated login, read once per invocation with `get_user me: true`. */
  private async login(): Promise<string> {
    const answer = await this.run("login", { me: true })
    const login = isPlainObject(answer) && typeof answer.username === "string" ? answer.username.trim() : ""
    if (login.length === 0) {
      throw new Error(`the GitLab MCP server "${this.server}" did not report the authenticated login: check that its \`core\` toolset is enabled and that the server is signed in`)
    }
    return login
  }

  /** The discussion a note belongs to, for a thread reply. */
  private async discussionOf(number: number, commentId: number): Promise<string | number> {
    const mr = await this.mergeRequest(number, ["discussions"])
    const found = discussionsOf(mr.raw.discussions, this.adapter, number)
      .find((discussion) => discussion.id !== undefined && discussion.notes.some((note) => note.id === commentId))
    if (!found || found.id === undefined) {
      throw new Error(`comment #${commentId} is not in a discussion of merge request #${number}: read the conversation again before replying`)
    }
    return found.id
  }

  /**
   * The note id the server did not report: the merge request's notes are read once, and the note
   * carrying the marker and this summary is the review's face.
   */
  private async readSummaryNote(number: number, summary: string): Promise<number> {
    const mr = await this.mergeRequest(number, ["notes"])
    const note = notesOf(mr.raw.notes, this.adapter, number)
      .find((entry) => entry.body.includes(REVIEW_MARKER) && entry.body.includes(summary))
    if (note === undefined) {
      throw new Error(`GitLab accepted the review of merge request #${number} but did not report its summary note: open the merge request on GitLab to confirm what was posted`)
    }
    return note.id
  }

  /**
   * Request changes has no GitLab state: a note opening with the fixed line says changes were
   * requested, and a standing approval is revoked. When the note succeeds and the revocation fails,
   * the line says the comment stands and the approval remains; the engine records only the note.
   */
  private async requestChanges(number: number, text: string | undefined): Promise<{ url?: string }> {
    if (!hasText(text)) throw new Error("request changes needs the human's text")
    const note = await this.run("request-changes", {
      project: this.origin.project, merge_request_iid: number, body: `${CHANGES_REQUESTED}\n\n${text}`,
    })
    const url = urlOf(note, this.origin).url
    try {
      await this.run("unapprove", { project: this.origin.project, merge_request_iid: number, method: "unapprove" })
    } catch (error) {
      if (NO_APPROVAL.test(messageOf(error))) return { ...(url !== undefined ? { url } : {}) }
      throw new ForgePartialVerdictError(
        `GitLab refused to revoke the approval of merge request #${number}: ${messageOf(error)}. The comment stands and the approval remains; nothing was retried.`,
        { action: "request-changes", ...(url !== undefined ? { url } : {}) },
      )
    }
    return { ...(url !== undefined ? { url } : {}) }
  }

  /**
   * The merge, pinned to the confirmed head: GitLab refuses a moved head with its own message. The
   * merge method is `forge.options.merge_method`; `squash` is sent only when squash is configured.
   */
  private async merge(number: number, headSha: string): Promise<{ url?: string }> {
    const method = gitlabMergeMethod(this.options)
    try {
      return urlOf(await this.run("merge", {
        project: this.origin.project, merge_request_iid: number, sha: headSha, ...(method === "squash" ? { squash: true } : {}),
      }), this.origin)
    } catch (error) {
      throw new Error(`GitLab refused the merge of merge request #${number}: ${messageOf(error)}`)
    }
  }

  /** One operation of the preset's map, as an MCP tool call. */
  private run(name: string, args: Record<string, unknown>): Promise<unknown> {
    const operation = operationOf(this.operations, name)
    if (operation === undefined || typeof operation.tool !== "string") {
      throw new Error(`the ${this.adapter} forge has no "${name}" operation: add options.operations.${name}`)
    }
    return this.invoke(operation.tool, args)
  }

  /**
   * One tool call. A server that is missing, unreachable or not signed in is named with the step that
   * fixes it; a refusal by GitLab itself keeps its own message, which the caller frames.
   */
  private async invoke(tool: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      return parseAnswer(await this.invoker.invoke({ tool }, { args, scope: args }))
    } catch (error) {
      const message = messageOf(error)
      if (!CONNECTION.test(message)) throw error instanceof Error ? error : new Error(message)
      throw new Error(`the GitLab MCP server "${this.server}" could not run ${tool}: ${message}. Connect it in OpenCode (/mcps), check forge.options.server, and enable its merge_requests and core toolsets`)
    }
  }
}

/** The operation a map declares under this name; a scalar left by a merge is not an operation. */
function operationOf(operations: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
  const operation = operations[name]
  return isPlainObject(operation) ? operation : undefined
}

/** A merge request read back, validated against the configured project before anything is returned. */
interface MergeRequest {
  raw: Record<string, unknown>
  number: number
  url: string
}

function mergeRequestOf(value: unknown, origin: GitLabOrigin, adapter: string, expected?: number): MergeRequest {
  if (!isPlainObject(value)) throw shapeError(adapter, expected)
  const iid = value.iid
  if (typeof iid !== "number" || !Number.isSafeInteger(iid) || iid < 1 || (expected !== undefined && iid !== expected)) {
    throw shapeError(adapter, expected ?? (typeof iid === "number" ? iid : undefined))
  }
  const url = `https://${HOST}/${origin.project}/-/merge_requests/${iid}`
  if (typeof value.web_url !== "string" || value.web_url.toLowerCase() !== url.toLowerCase()) throw shapeError(adapter, iid)
  if (typeof value.path_with_namespace === "string" && value.path_with_namespace.toLowerCase() !== origin.project.toLowerCase()) {
    throw new Error(`GitLab returned merge request #${iid} of ${value.path_with_namespace}, not of ${origin.project}: check origin and forge.options.server`)
  }
  return { raw: value, number: iid, url }
}

/** The state a read reports; a merge without a merge commit is refused rather than guessed. */
function readStateOf(mr: MergeRequest, origin: GitLabOrigin): { status: "open" | "closed"; headSha: string } | { status: "merged"; headSha: string; mergeSha: string } {
  const headSha = headShaOf(mr)
  switch (mr.raw.state) {
    case "opened":
      return { status: "open", headSha }
    case "closed":
    case "locked":
      return { status: "closed", headSha }
    case "merged":
      return { status: "merged", headSha, mergeSha: mergeShaOf(mr, origin) }
    default:
      throw new Error(`GitLab returned an unexpected state ${JSON.stringify(mr.raw.state)} for merge request #${mr.number} of ${origin.project}`)
  }
}

function headShaOf(mr: MergeRequest): string {
  const sha = mr.raw.sha
  if (typeof sha !== "string" || !SHA.test(sha)) throw shapeError("gitlab", mr.number)
  return sha
}

function mergeShaOf(mr: MergeRequest, origin: GitLabOrigin): string {
  const sha = mr.raw.merge_commit_sha
  if (typeof sha !== "string" || !SHA.test(sha)) {
    throw new Error(`GitLab reports merge request #${mr.number} of ${origin.project} as merged but names no merge commit: open it on GitLab and read it again`)
  }
  return sha
}

/** The state the read payload carries: a merged merge request is closed too. */
function payloadState(raw: Record<string, unknown>): "open" | "closed" {
  return raw.state === "opened" ? "open" : "closed"
}

function titleOf(raw: Record<string, unknown>, adapter: string, number: number): string {
  if (typeof raw.title !== "string") throw shapeError(adapter, number)
  return raw.title
}

function branchOf(value: unknown, adapter: string, number: number): string {
  if (typeof value !== "string" || value.length === 0) throw shapeError(adapter, number)
  return value
}

function authorOf(raw: Record<string, unknown>, adapter: string, number: number): string {
  const author = isPlainObject(raw.author) ? raw.author : undefined
  if (typeof author?.username !== "string" || author.username.length === 0) throw shapeError(adapter, number)
  return author.username
}

/** `group/sub/project` of the head, when the merge request comes from a fork. */
function headRepoOf(raw: Record<string, unknown>, origin: GitLabOrigin): string | undefined {
  const source = isPlainObject(raw.source_project) ? raw.source_project : undefined
  const path = source?.path_with_namespace
  return typeof path === "string" && path.length > 0 ? path : origin.project
}

interface Change {
  newPath?: string
  oldPath?: string
  status: string
  additions: number
  deletions: number
}

function changesOf(raw: Record<string, unknown>, adapter: string): Change[] {
  if (!Array.isArray(raw.changes)) throw shapeError(adapter)
  return raw.changes.map((value): Change => {
    if (!isPlainObject(value)) throw shapeError(adapter)
    const newPath = typeof value.new_path === "string" ? value.new_path : undefined
    const oldPath = typeof value.old_path === "string" ? value.old_path : undefined
    const stats = isPlainObject(value.stats) ? value.stats : undefined
    if ((newPath === undefined && oldPath === undefined)
      || typeof stats?.additions !== "number" || typeof stats.deletions !== "number") {
      throw shapeError(adapter)
    }
    return {
      ...(newPath !== undefined ? { newPath } : {}),
      ...(oldPath !== undefined ? { oldPath } : {}),
      status: changeStatus(value),
      additions: stats.additions,
      deletions: stats.deletions,
    }
  })
}

/** The status GitLab's flags name, as the read payload reports it. */
function changeStatus(value: Record<string, unknown>): string {
  if (value.new_file === true) return "added"
  if (value.deleted_file === true) return "deleted"
  if (value.renamed_file === true) return "renamed"
  return "modified"
}

/** The files a merge request renamed: `submit_review` cannot address their new path. */
function renamedPaths(raw: Record<string, unknown>, adapter: string): Set<string> {
  if (!Array.isArray(raw.changes)) throw shapeError(adapter)
  const renamed = new Set<string>()
  for (const value of raw.changes) {
    if (isPlainObject(value) && value.renamed_file === true && typeof value.new_path === "string") renamed.add(value.new_path)
  }
  return renamed
}

function fileOf(change: Change, patches: Map<string, string>, adapter: string): ForgeFile {
  const path = change.newPath ?? change.oldPath
  if (path === undefined) throw shapeError(adapter)
  const patch = patches.get(path) ?? (change.oldPath !== undefined ? patches.get(change.oldPath) : undefined)
  return {
    path,
    status: change.status,
    additions: change.additions,
    deletions: change.deletions,
    ...(patch !== undefined ? { patch } : {}),
  }
}

function commitsOf(value: unknown, adapter: string, number: number): ForgeCommit[] {
  if (!Array.isArray(value)) throw shapeError(adapter, number)
  return value.map((item): ForgeCommit => {
    if (!isPlainObject(item) || typeof item.id !== "string" || !SHA.test(item.id)
      || typeof item.title !== "string" || typeof item.author_name !== "string") {
      throw shapeError(adapter, number)
    }
    return { sha: item.id, subject: item.title.split("\n")[0]!.trim(), author: item.author_name }
  })
}

/** One note of the merge request, with its anchor when it is a diff note. */
interface Note {
  id: number
  comment: ForgeComment
  body: string
  path?: string
  line?: number
}

/** The notes that carry a person's words: a system note ("added 1 commit") is not a comment. */
function notesOf(value: unknown, adapter: string, number: number): Note[] {
  if (!Array.isArray(value)) throw shapeError(adapter, number)
  return value.flatMap((item): Note[] => {
    const note = noteOf(item, adapter, number)
    return note === undefined ? [] : [note]
  })
}

function noteOf(value: unknown, adapter: string, number: number): Note | undefined {
  if (!isPlainObject(value)) throw shapeError(adapter, number)
  const id = numericId(value.id)
  if (id === undefined) throw shapeError(adapter, number)
  if (value.system === true) return undefined
  const author = isPlainObject(value.author) ? value.author : undefined
  if (typeof value.body !== "string" || typeof value.created_at !== "string"
    || typeof author?.username !== "string" || author.username.length === 0) {
    throw shapeError(adapter, number)
  }
  const position = isPlainObject(value.position) ? value.position : undefined
  const path = typeof position?.new_path === "string" ? position.new_path : undefined
  const line = typeof position?.new_line === "number" && Number.isSafeInteger(position.new_line) && position.new_line > 0
    ? position.new_line
    : undefined
  return {
    id,
    comment: { id, author: author.username, body: value.body, createdAt: value.created_at },
    body: value.body,
    ...(path !== undefined ? { path } : {}),
    ...(line !== undefined ? { line } : {}),
  }
}

interface Discussion {
  id?: string | number
  resolved: boolean
  notes: Note[]
  path?: string
  line?: number
}

function discussionsOf(value: unknown, adapter: string, number: number): Discussion[] {
  if (!Array.isArray(value)) throw shapeError(adapter, number)
  return value.flatMap((item): Discussion[] => {
    if (!isPlainObject(item) || typeof item.resolved !== "boolean" || !Array.isArray(item.notes)) throw shapeError(adapter, number)
    const notes = notesOf(item.notes, adapter, number)
    if (notes.length === 0) return []
    const located = notes.find((note) => note.path !== undefined && note.line !== undefined)
    return [{
      ...(typeof item.id === "string" || typeof item.id === "number" ? { id: item.id } : {}),
      resolved: item.resolved,
      notes,
      ...(located?.path !== undefined ? { path: located.path } : {}),
      ...(located?.line !== undefined ? { line: located.line } : {}),
    }]
  })
}

/** The threads a read lists: each general note, and each discussion with its first located note. */
function threadsOf(general: Note[], discussions: Discussion[]): Array<{ id: string; anchor?: { path: string; line: number } }> {
  return [
    ...general.map((note) => ({ id: `comment:${note.id}` })),
    ...discussions.flatMap((discussion): Array<{ id: string; anchor?: { path: string; line: number } }> => {
      const first = discussion.notes[0]
      if (first === undefined) return []
      const anchor = discussion.path !== undefined && discussion.line !== undefined
        ? { path: discussion.path, line: discussion.line }
        : undefined
      return [{ id: `comment:${first.id}`, ...(anchor !== undefined ? { anchor } : {}) }]
    }),
  ]
}

/** The patch read of one pull request: the patches found so far, and whether the list stopped early. */
interface PatchRead {
  patches: Map<string, string>
  truncated: boolean
}

function patchRead(overflow: boolean): PatchRead {
  return { patches: new Map(), truncated: overflow }
}

/** One patch page's files, collected under both their paths; returns the cursor of the next page ("" at the end). */
function collectPatches(answer: unknown, number: number, read: PatchRead, adapter: string): string {
  if (!isPlainObject(answer) || !Array.isArray(answer.files)) throw shapeError(adapter, number)
  for (const file of answer.files) {
    if (!isPlainObject(file) || typeof file.new_path !== "string" || typeof file.diff !== "string") {
      throw shapeError(adapter, number)
    }
    read.patches.set(file.new_path, file.diff)
    if (typeof file.old_path === "string") read.patches.set(file.old_path, file.diff)
  }
  if (answer.overflow === true) read.truncated = true
  return typeof answer.next === "string" ? answer.next : ""
}

/** The summary the review posts, with the findings `submit_review` cannot carry named under their location. */
function summaryWithFallback(body: string, entries: ForgeReviewInput["comments"]): string {
  if (entries.length === 0) return body
  const blocks = entries.map((entry) => {
    const location = safe(`${entry.path}:${entry.line}`)
    const where = `**\`${location}\`**`
    return `${where}\n\n${entry.body}`
  })
  return `${body}\n\n${blocks.join("\n\n")}`
}

/** The review id the tool reported: the review itself, or the summary note that is the review's face. */
function reportedReviewId(answer: Record<string, unknown>): number | undefined {
  const id = numericId(answer.id)
  if (id !== undefined) return id
  const summary = isPlainObject(answer.summary_note) ? numericId(answer.summary_note.id) : undefined
  return summary
}

function idsOf(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): number[] => {
    const id = isPlainObject(item) ? numericId(item.id) : undefined
    return id === undefined ? [] : [id]
  })
}

/** A url a merge request may be printed under: HTTPS on gitlab.com, with no credentials. */
function urlOf(raw: unknown, origin: GitLabOrigin): { url?: string } {
  const href = isPlainObject(raw) && typeof raw.web_url === "string" ? raw.web_url : undefined
  if (href === undefined) return {}
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return {}
  }
  const wanted = `/${origin.project.toLowerCase()}/-/merge_requests/`
  if (url.protocol !== "https:" || url.host.toLowerCase() !== HOST || url.username !== "" || url.password !== ""
    || !url.pathname.toLowerCase().startsWith(wanted)) {
    return {}
  }
  return { url: url.href }
}

/** An integer the API sends as a number, or as digits in a string; undefined otherwise. */
function numericId(value: unknown): number | undefined {
  let id: number | undefined
  if (typeof value === "number") id = value
  else if (typeof value === "string" && /^\d+$/.test(value)) id = Number(value)
  return id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function validNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid merge request number")
  return number
}

function hasText(text: string | undefined): text is string {
  return typeof text === "string" && text.trim().length > 0
}

/** GitLab's refusal when the caller had no approval to revoke: the note-only case. */
const NO_APPROVAL = /not approved|haven'?t approved|have not approved|no approval|nothing to unapprove/i
/**
 * A tool failure that says the server itself is missing, has the toolset switched off, is unreachable,
 * or is not signed in. The plugin's own missing-tool line (`has no tool`) and an authentication
 * refusal (`401`, `Unauthorized`, `authentication`) are the shapes OpenCode and the server produce.
 */
const CONNECTION = /not configured|not connected|unavailable|unknown server|no such server|has no tool|server[^.]*\bnot\b|\b401\b|unauthori[sz]ed|authentication|not signed in|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|failed to connect/i

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Forge-controlled text inside a code span: one line, no backtick can close the span. */
function safe(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("`", "'")
}

function anchorsOf(comments: ReadonlyArray<{ path: string; line: number }>): string {
  return comments.map((comment) => `${comment.path}:${comment.line}`).join(", ")
}

function shapeError(adapter: string, number?: number): Error {
  const where = number === undefined ? "a merge request" : `merge request #${number}`
  return new Error(`GitLab returned an unexpected answer for ${where}: check that the ${adapter} preset matches the tools your server exposes and that it can read it`)
}
