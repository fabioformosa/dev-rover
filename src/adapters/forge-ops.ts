import { isPlainObject } from "../config/jsonc.ts"
import type {
  ForgeCommit, ForgeFile, ForgePort, ForgePull, ForgeReview, ForgeReviewInput, ForgeThread, ForgeVerdictInput,
  MergeMethod, PullRequest, VerdictAction,
} from "../engine/types.ts"
import { ForgePartialVerdictError } from "../engine/types.ts"
import { originOf } from "../repos/index.ts"
import { runOperation, type Invoker, type Operation } from "./operations.ts"

/** `vcs.merge.strategy` as the repository declares it. */
export type MergeStrategy = "ff-or-merge" | "squash" | "rebase"

/** The capabilities a forge preset may map, in the order doctor names them. */
export const FORGE_CAPABILITIES = [
  "approve", "unapprove", "request-changes", "remove-request-changes", "merge", "decline", "comment", "inline-comment",
] as const

export type ForgeCapability = (typeof FORGE_CAPABILITIES)[number]

/** The five decision actions and the capability each needs: an unmapped one is an action that does not exist. */
const ACTION_CAPABILITY: ReadonlyArray<{ action: VerdictAction; capability: ForgeCapability }> = [
  { action: "approve", capability: "approve" },
  { action: "request-changes", capability: "request-changes" },
  { action: "comment", capability: "comment" },
  { action: "merge", capability: "merge" },
  { action: "close", capability: "decline" },
]

/** The read operations the port's pull request payload needs: a forge without one cannot answer it. */
const READ_OPERATIONS = ["pull", "commits", "diffstat", "diff", "comments"] as const

/**
 * The operation a map declares under this name, or undefined when it declares none. Only an
 * operation object counts: a scalar a configuration merge left behind is an operation that does
 * not exist, never one that is offered and then fails once a human has confirmed it.
 */
function mappedOperation(operations: unknown, name: string): Operation | undefined {
  if (!isPlainObject(operations)) return undefined
  const operation = operations[name]
  return isPlainObject(operation) ? (operation as Operation) : undefined
}

/** The capabilities the mapped operations declare, in presentation order. */
export function forgeCapabilities(operations: unknown): ForgeCapability[] {
  return FORGE_CAPABILITIES.filter((capability) => mappedOperation(operations, capability) !== undefined)
}

/** The verdict actions the mapped operations declare: the menu is exactly this list. */
export function forgeActions(operations: unknown): VerdictAction[] {
  const mapped = new Set(forgeCapabilities(operations))
  return ACTION_CAPABILITY.filter(({ capability }) => mapped.has(capability)).map(({ action }) => action)
}

/** The actions a map leaves out, with the capability that would declare each: doctor names them. */
export function absentActions(operations: unknown): Array<{ action: VerdictAction; capability: ForgeCapability }> {
  const mapped = new Set(forgeCapabilities(operations))
  return ACTION_CAPABILITY.filter(({ capability }) => !mapped.has(capability))
}

/** The tools each mapped capability calls, for doctor's check against the configured server. */
export function capabilityTools(operations: unknown): Array<{ capability: ForgeCapability; tools: string[] }> {
  return forgeCapabilities(operations)
    .map((capability) => ({ capability, tools: operationTools(mappedOperation(operations, capability)) }))
}

function operationTools(value: unknown): string[] {
  const found = new Set<string>()
  const walk = (item: unknown) => {
    if (Array.isArray(item)) item.forEach(walk)
    else if (isPlainObject(item)) {
      if (typeof item.tool === "string") found.add(item.tool)
      Object.values(item).forEach(walk)
    }
  }
  walk(value)
  return [...found]
}

/** The workspace and repository slug a Bitbucket Cloud origin names. */
export interface BitbucketOrigin {
  workspace: string
  repository: string
  /** `workspace/repository`, as the API writes it. */
  name: string
}

const CLOUD = "bitbucket.org"
const CLOUD_SSH = "ssh.bitbucket.org"
const CLOUD_HOSTS: ReadonlySet<string> = new Set([CLOUD, CLOUD_SSH])
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const CLOUD_REMOTE = /^(?:https:\/\/bitbucket\.org\/|ssh:\/\/git@(?:ssh\.)?bitbucket\.org\/|git@(?:ssh\.)?bitbucket\.org:)([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/i

/**
 * The workspace and slug of a Bitbucket Cloud origin. Both Cloud hosts are accepted — `bitbucket.org`
 * and the SSH endpoint `ssh.bitbucket.org` — while `https://ssh.bitbucket.org` is refused, because
 * that host serves Git over SSH only. Any other host is a Server or Data Center origin, refused when
 * the forge is created, before a run reaches it.
 */
export function bitbucketOrigin(origin: string | undefined): BitbucketOrigin {
  const remote = cleanRemote(origin)
  const host = remote ? hostOf(remote) : undefined
  if (!remote || host === undefined) throw new Error("the bitbucket forge requires a Bitbucket Cloud origin (bitbucket.org as HTTPS, ssh.bitbucket.org as SSH)")
  if (!CLOUD_HOSTS.has(host.toLowerCase())) {
    throw new Error(`the bitbucket forge supports only Bitbucket Cloud (bitbucket.org or ssh.bitbucket.org): ${host} is a Server or Data Center origin`)
  }
  const match = CLOUD_REMOTE.exec(remote)
  if (!match) {
    throw new Error("the bitbucket forge requires a Bitbucket Cloud origin (bitbucket.org as HTTPS, ssh.bitbucket.org as SSH) naming a workspace and a repository")
  }
  return { workspace: match[1]!, repository: match[2]!, name: `${match[1]}/${match[2]}` }
}

/** The origin without its trailing slashes and `.git`, as Git stores it in several shapes. */
function cleanRemote(origin: string | undefined): string | undefined {
  if (origin === undefined) return undefined
  let remote = origin.trim()
  while (remote.endsWith("/")) remote = remote.slice(0, -1)
  if (remote.toLowerCase().endsWith(".git")) remote = remote.slice(0, -4)
  return remote
}

/** The host of an HTTPS, SSH or scp-style remote; undefined for a local path. */
function hostOf(remote: string): string | undefined {
  if (/^[A-Za-z]:[\\/]/.test(remote)) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    try {
      return new URL(remote).hostname
    } catch {
      return undefined
    }
  }
  const colon = remote.indexOf(":")
  if (colon === -1) return undefined
  const authority = remote.slice(0, colon)
  if (authority.includes("/")) return undefined
  const at = authority.lastIndexOf("@")
  return at >= 0 ? authority.slice(at + 1) : authority
}

/**
 * The merge strategy Bitbucket Cloud records: `ff-or-merge` becomes a merge commit and `squash` a
 * squash. Rebase does not exist there, and substituting another method would merge code the human
 * did not ask for: it is refused with one line.
 */
export function bitbucketMergeStrategy(strategy: MergeStrategy): "merge_commit" | "squash" {
  switch (strategy) {
    case "ff-or-merge":
      return "merge_commit"
    case "squash":
      return "squash"
    case "rebase":
      throw new Error('Bitbucket Cloud has no rebase merge: set vcs.merge.strategy to "ff-or-merge" or "squash"')
    default:
      throw new Error(`unknown merge strategy ${JSON.stringify(strategy)}: set vcs.merge.strategy to "ff-or-merge", "squash" or "rebase"`)
  }
}

/** The strategy as the engine names it, for the confirmation before a merge is sent. */
export function bitbucketMergeMethod(strategy: MergeStrategy): MergeMethod {
  return strategy === "ff-or-merge" ? "merge" : strategy
}

export interface OperationForgeInput {
  /** The adapter name, for the messages a human reads. */
  adapter: string
  options: Record<string, unknown>
  invoker: Invoker
  /** The repository whose origin names the workspace and the slug. */
  repoDir: string
  /** `vcs.merge.strategy` of the repository; a merge commit when absent. */
  mergeStrategy?: MergeStrategy
  /** Tests may name the origin instead of reading a repository. */
  origin?: string
}

/**
 * A forge described as configuration over the tools of an MCP server (the `mcp` base, or a preset of
 * it). The operations receive the workspace, the repository slug, the pull request number and
 * `options` in their scope:
 *
 * | operation | scope | answer |
 * |---|---|---|
 * | pull | number | the pull request, as the Bitbucket Cloud API returns it |
 * | commits | number | its commits, a list or `{ values }` |
 * | diffstat | number | its changed files, a list or `{ values }` |
 * | diff | number | its unified diff, with `diff --git` headers |
 * | comments | number | its existing comments |
 * | find (optional) | head, base | the repository's open pull requests |
 * | open (optional) | head, base, title, body | the pull request it created |
 * | approve, unapprove, request-changes, remove-request-changes, merge, decline | number (text for request-changes) | `{ id?, url? }` |
 * | comment | number, text | `{ id, url? }`: a general comment |
 * | inline-comment | number, path, line, text | `{ id, url? }`: a comment on a line of the new file |
 *
 * The read validates the identity it gets back — same workspace and repository, same number — before
 * returning anything, and never guesses: a merged pull request without a merge commit is refused.
 * A merge is the compound Bitbucket treats as one gesture: it approves, then merges, and when the
 * merge fails it reports that the approval stands and records it, without retrying.
 */
export class OperationForge implements ForgePort {
  private readonly operations: Record<string, Operation>
  private readonly options: Record<string, unknown>
  private readonly invoker: Invoker
  private readonly adapter: string
  private readonly origin: BitbucketOrigin
  private readonly mergeStrategy: MergeStrategy

  constructor(input: OperationForgeInput) {
    const operations = input.options.operations
    if (!isPlainObject(operations)) throw new Error(`forge adapter "${input.adapter}": options.operations is missing`)
    for (const required of READ_OPERATIONS) {
      if (mappedOperation(operations, required) === undefined) {
        throw new Error(`forge adapter "${input.adapter}": options.operations.${required} is missing or is not an operation: the read payload needs it`)
      }
    }
    this.operations = operations as Record<string, Operation>
    this.options = input.options
    this.invoker = input.invoker
    this.adapter = input.adapter
    this.mergeStrategy = input.mergeStrategy ?? "ff-or-merge"
    this.origin = bitbucketOrigin(input.origin ?? originOf(input.repoDir))
  }

  async actions(): Promise<readonly VerdictAction[]> {
    return forgeActions(this.operations)
  }

  /** The method the confirmation shows: the merge follows `vcs.merge.strategy`, not `forge.options`. */
  mergeMethod(): MergeMethod {
    return bitbucketMergeMethod(this.mergeStrategy)
  }

  async open({ head, base, sha, title, body }: { head: string; base: string; sha: string; title: string; body: string }): Promise<PullRequest> {
    if (!SHA.test(sha)) throw new Error("the reviewed SHA is not a commit hash")
    const found = await this.find(head, base)
    if (found && found.headSha !== sha) throw new Error(`existing pull request has a different head SHA: ${found.url}`)
    const pr = found ?? await this.createOrRecover({ head, base, title, body })
    if (pr.headSha !== sha) throw new Error(`pull request head differs from the reviewed SHA: ${pr.url}`)
    return { number: pr.number, url: pr.url }
  }

  async read({ number, url, head, base }: { number: number; url: string; head: string; base: string }): Promise<
    { status: "open" | "closed"; headSha: string } | { status: "merged"; headSha: string; mergeSha: string }
  > {
    const identity = identityOf(await this.run("pull", { number: validNumber(number) }), this.origin, this.adapter, number)
    if (identity.headRef !== head || identity.base !== base) throw new Error("Bitbucket returned an unexpected pull request for the configured repository and branches")
    if (identity.url !== url) throw new Error("Bitbucket returned an unexpected pull request identity")
    return stateOf(identity)
  }

  async pull({ number }: { number: number }): Promise<ForgePull> {
    const id = validNumber(number)
    const [pullAnswer, commitsAnswer, diffstatAnswer, diffAnswer, commentsAnswer] = await Promise.all([
      this.run("pull", { number: id }),
      this.run("commits", { number: id }),
      this.run("diffstat", { number: id }),
      this.run("diff", { number: id }),
      this.run("comments", { number: id }),
    ])
    const identity = identityOf(pullAnswer, this.origin, this.adapter, id)
    const patches = diffPatches(diffText(diffAnswer))
    const { comments, threads } = threadsOf(commentsAnswer, this.adapter)
    const changedFiles = valuesOf(diffstatAnswer, this.adapter, "changed files")
    return {
      number: identity.number,
      url: identity.url,
      title: identity.title,
      ...(identity.description !== undefined ? { description: identity.description } : {}),
      author: identity.author,
      state: payloadState(identity),
      merged: identity.merged,
      draft: identity.draft,
      base: identity.base,
      headSha: identity.headSha,
      headRef: identity.headRef,
      ...(identity.headRepo !== undefined ? { headRepo: identity.headRepo } : {}),
      fork: identity.fork,
      commits: valuesOf(commitsAnswer, this.adapter, "commits").map((commit) => commitOf(commit, this.adapter)),
      files: changedFiles.map((file) => fileOf(file, patches, this.adapter)),
      filesTruncated: truncated(diffstatAnswer, changedFiles),
      comments,
      ...(threads.length > 0 ? { threads } : {}),
    }
  }

  async verdict(input: ForgeVerdictInput): Promise<{ url?: string }> {
    const number = validNumber(input.number)
    if (!forgeActions(this.operations).includes(input.action)) {
      throw new Error(`the ${this.adapter} forge performs no "${input.action}" verdict`)
    }
    if (!SHA.test(input.headSha)) throw new Error("the verdict must name the confirmed head SHA")
    switch (input.action) {
      case "approve":
        if (hasText(input.text)) await this.run("comment", { number, text: input.text })
        return urlOf(await this.run("approve", { number }))
      case "request-changes":
        if (!hasText(input.text)) throw new Error("request changes needs the human's text")
        return urlOf(await this.run("request-changes", { number, text: input.text }))
      case "comment":
        if (!hasText(input.text)) throw new Error("a comment needs the human's text")
        return urlOf(await this.run("comment", { number, text: input.text }))
      case "merge":
        return this.merge(number, input.headSha)
      case "close":
        return urlOf(await this.run("decline", { number }))
    }
  }

  /**
   * One review on Bitbucket is a general comment plus one comment per anchored finding: the adapter
   * posts the inline ones first, so a refused anchor leaves no summary claiming findings that are not
   * there. Every id it returns is one the forge really created; a failure records nothing.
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
    await this.assertHead(number, input.headSha, "publishing")
    const inline = await this.postInline(number, input.comments)
    let summary: unknown
    try {
      summary = await this.run("comment", { number, text: input.body })
    } catch (error) {
      const posted = inline.length > 0 ? ` ${inline.length} inline comment(s) were posted first: delete them, then publish again.` : ""
      throw new Error(`Bitbucket refused the review summary: ${messageOf(error)}.${posted}`)
    }
    return { reviewId: commentId(summary, this.adapter), commentIds: inline.map(({ id }) => id), ...urlOf(summary) }
  }

  /** The inline comments, in order; a refusal names the anchor and the ones already posted. */
  private async postInline(number: number, comments: ForgeReviewInput["comments"]): Promise<Array<{ id: number }>> {
    if (comments.length > 0 && mappedOperation(this.operations, "inline-comment") === undefined) {
      throw new Error(`the ${this.adapter} forge has no inline-comment operation: add options.operations.inline-comment, or publish with "summary only"`)
    }
    const written: Array<{ id: number }> = []
    for (const comment of comments) {
      try {
        const answer = await this.run("inline-comment", { number, path: comment.path, line: comment.line, text: comment.body })
        written.push({ id: commentId(answer, this.adapter) })
      } catch (error) {
        const posted = written.length > 0 ? ` ${written.length} inline comment(s) were posted: delete them or publish again.` : ""
        throw new Error(`Bitbucket refused the inline comment on ${comment.path}:${comment.line}: ${messageOf(error)}.${posted}`)
      }
    }
    return written
  }

  /**
   * Approve, then merge: Bitbucket treats the two separately, so the approval is one primitive and
   * the merge another. The live head is checked first, because Bitbucket's merge call cannot name a
   * commit. When the merge fails the approval stands; the error carries it, the engine records it,
   * and nothing is retried.
   */
  private async merge(number: number, headSha: string): Promise<{ url?: string }> {
    const strategy = bitbucketMergeStrategy(this.mergeStrategy)
    await this.assertHead(number, headSha, "merging")
    let approval: unknown
    if (mappedOperation(this.operations, "approve") !== undefined) {
      try {
        approval = await this.run("approve", { number })
      } catch (error) {
        throw new Error(`Bitbucket refused the approval before merging pull request #${number}: ${messageOf(error)}. Nothing was merged.`)
      }
    }
    try {
      return urlOf(await this.run("merge", { number, strategy }))
    } catch (error) {
      const stands = approval !== undefined ? " The approval stands and stays recorded; nothing was merged and nothing was retried." : " Nothing was merged."
      const message = `Bitbucket refused the merge of pull request #${number}: ${messageOf(error)}.${stands}`
      if (approval !== undefined) throw new ForgePartialVerdictError(message, { action: "approve", ...urlOf(approval) })
      throw new Error(message)
    }
  }

  /** The live head is the one the human confirmed: Bitbucket's merge and inline comments name no commit. */
  private async assertHead(number: number, headSha: string, doing: string): Promise<void> {
    const identity = identityOf(await this.run("pull", { number }), this.origin, this.adapter, number)
    if (identity.headSha !== headSha) {
      throw new Error(`Bitbucket reports pull request #${number} at ${identity.headSha.slice(0, 7)}, not the confirmed ${headSha.slice(0, 7)}: read it again before ${doing}`)
    }
  }

  /** The open pull requests of the branches, when the preset maps a list operation. */
  private async find(head: string, base: string): Promise<PullIdentity | undefined> {
    if (mappedOperation(this.operations, "find") === undefined) return undefined
    for (const raw of valuesOf(await this.run("find", { head, base }), this.adapter, "pull request")) {
      const identity = identityOf(raw, this.origin, this.adapter)
      if (identity.state === "OPEN" && identity.headRef === head && identity.base === base) return identity
    }
    return undefined
  }

  /**
   * The created pull request. A concurrent or timed-out creation may already have opened it, so a
   * failed creation looks once more for the same branches instead of failing a run that did open it.
   */
  private async createOrRecover(input: { head: string; base: string; title: string; body: string }): Promise<PullIdentity> {
    if (mappedOperation(this.operations, "open") === undefined) throw new Error(`the ${this.adapter} forge cannot open pull requests: add options.operations.open`)
    try {
      return identityOf(await this.run("open", input), this.origin, this.adapter)
    } catch (error) {
      const found = await this.find(input.head, input.base)
      if (!found) throw error
      return found
    }
  }

  private run(name: string, input: Record<string, unknown>): Promise<unknown> {
    const operation = mappedOperation(this.operations, name)
    if (!operation) throw new Error(`the ${this.adapter} forge has no "${name}" operation: add options.operations.${name}`)
    return runOperation(name, operation, {
      ...input, options: this.options, workspace: this.origin.workspace, repository: this.origin.repository,
    }, this.invoker)
  }
}

/** One pull request's identity and branches, validated against the configured origin. */
interface PullIdentity {
  number: number
  url: string
  title: string
  description?: string
  author: string
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED"
  merged: boolean
  draft: boolean
  base: string
  headSha: string
  headRef: string
  headRepo?: string
  fork: boolean
  mergeSha?: string
}

function identityOf(value: unknown, origin: BitbucketOrigin, adapter: string, expected?: number): PullIdentity {
  const raw = isPlainObject(value) ? value : undefined
  if (!raw) throw shapeError(adapter, expected)
  const number = pullRequestNumber(raw.id, expected, adapter)
  const title = raw.title
  if (typeof title !== "string") throw shapeError(adapter, number)
  const state = pullState(raw.state, origin, number)
  const branches = branchesOf(raw, origin, adapter, number)
  return {
    number,
    url: pullUrl(raw, origin, number, adapter),
    title,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    author: authorOf(raw, adapter, number),
    state,
    merged: state === "MERGED",
    draft: raw.draft === true,
    ...branches,
    ...(state === "MERGED" ? { mergeSha: mergeShaOf(raw, number, origin) } : {}),
  }
}

function pullRequestNumber(value: unknown, expected: number | undefined, adapter: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || (expected !== undefined && value !== expected)) {
    throw shapeError(adapter, expected)
  }
  return value
}

function pullState(value: unknown, origin: BitbucketOrigin, number: number): PullIdentity["state"] {
  if (value === "OPEN" || value === "MERGED" || value === "DECLINED" || value === "SUPERSEDED") return value
  throw new Error(`Bitbucket returned an unexpected state ${JSON.stringify(value)} for pull request #${number} of ${origin.name}`)
}

/** The branches, the reviewed head and the repository it lives in, validated against the configured origin. */
function branchesOf(raw: Record<string, unknown>, origin: BitbucketOrigin, adapter: string, number: number): Pick<PullIdentity, "base" | "headSha" | "headRef" | "headRepo" | "fork"> {
  const source = isPlainObject(raw.source) ? raw.source : undefined
  const destination = isPlainObject(raw.destination) ? raw.destination : undefined
  const base = isPlainObject(destination?.branch) ? destination.branch.name : undefined
  const headRef = isPlainObject(source?.branch) ? source.branch.name : undefined
  const headSha = isPlainObject(source?.commit) ? source.commit.hash : undefined
  if (typeof base !== "string" || typeof headRef !== "string" || typeof headSha !== "string" || !SHA.test(headSha)) {
    throw shapeError(adapter, number)
  }
  const destinationRepo = isPlainObject(destination?.repository) ? destination.repository.full_name : undefined
  if (typeof destinationRepo !== "string" || destinationRepo.toLowerCase() !== origin.name.toLowerCase()) {
    throw new Error(`Bitbucket returned pull request #${number} of ${typeof destinationRepo === "string" ? destinationRepo : "an unnamed repository"}, not of ${origin.name}`)
  }
  const headRepo = isPlainObject(source?.repository) && typeof source.repository.full_name === "string" ? source.repository.full_name : undefined
  return {
    base,
    headSha,
    headRef,
    ...(headRepo !== undefined ? { headRepo } : {}),
    fork: headRepo !== undefined && headRepo.toLowerCase() !== origin.name.toLowerCase(),
  }
}

/** The state as the report names it: a merged pull request is closed too. */
function payloadState(identity: PullIdentity): "open" | "closed" {
  return identity.state === "OPEN" && !identity.merged ? "open" : "closed"
}

/** The decision a read reports; a merged pull request always has the merge commit it was validated with. */
function stateOf(identity: PullIdentity): { status: "open" | "closed"; headSha: string } | { status: "merged"; headSha: string; mergeSha: string } {
  if (identity.merged) return { status: "merged", headSha: identity.headSha, mergeSha: identity.mergeSha! }
  if (identity.state !== "OPEN") return { status: "closed", headSha: identity.headSha }
  return { status: "open", headSha: identity.headSha }
}

function mergeShaOf(raw: Record<string, unknown>, number: number, origin: BitbucketOrigin): string {
  const commit = isPlainObject(raw.merge_commit) ? raw.merge_commit : undefined
  const hash = commit?.hash
  if (typeof hash !== "string" || !SHA.test(hash)) {
    throw new Error(`Bitbucket reports pull request #${number} of ${origin.name} as merged but names no merge commit: open it on Bitbucket and read it again`)
  }
  return hash
}

function pullUrl(raw: Record<string, unknown>, origin: BitbucketOrigin, number: number, adapter: string): string {
  const links = isPlainObject(raw.links) ? raw.links : undefined
  const html = isPlainObject(links?.html) ? links.html : undefined
  const href = html?.href
  if (typeof href !== "string") throw shapeError(adapter, number)
  const wanted = `/${origin.workspace}/${origin.repository}/pull-requests/${number}`
  const url = bitbucketUrl(href)
  if (!url || url.search !== "" || url.hash !== "" || withoutTrailingSlashes(url.pathname).toLowerCase() !== wanted.toLowerCase()) {
    throw shapeError(adapter, number)
  }
  return url.href
}

/**
 * The href as a URL dev-rover may store or print: HTTPS on `bitbucket.org`, with no credentials.
 * Any other host or scheme is refused, so a compromised or misbehaving server cannot turn the pull
 * request's own link into a redirect to somewhere else.
 */
function bitbucketUrl(href: string): URL | undefined {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return undefined
  }
  if (url.protocol !== "https:" || url.host.toLowerCase() !== CLOUD || url.username !== "" || url.password !== "") return undefined
  return url
}

function withoutTrailingSlashes(path: string): string {
  let trimmed = path
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1)
  return trimmed
}

/** Who opened the pull request: the Bitbucket nickname, then the display name. */
function authorOf(raw: Record<string, unknown>, adapter: string, number: number): string {
  const author = isPlainObject(raw.author) ? raw.author : undefined
  if (typeof author?.nickname === "string" && author.nickname) return author.nickname
  if (typeof author?.display_name === "string" && author.display_name) return author.display_name
  if (typeof author?.uuid === "string" && author.uuid) return author.uuid
  throw shapeError(adapter, number)
}

function commitOf(value: unknown, adapter: string): ForgeCommit {
  const raw = isPlainObject(value) ? value : undefined
  const hash = raw?.hash
  const message = raw?.message
  if (typeof hash !== "string" || !SHA.test(hash) || typeof message !== "string") throw shapeError(adapter)
  const name = commitAuthor(raw)
  if (!name) throw shapeError(adapter)
  return { sha: hash, subject: message.split("\n")[0]!.trim(), author: name }
}

/** Who made the commit: the nickname, the display name, then the name in the commit's own text. */
function commitAuthor(raw: Record<string, unknown> | undefined): string | undefined {
  const author = isPlainObject(raw?.author) ? raw.author : undefined
  const user = isPlainObject(author?.user) ? author.user : undefined
  if (typeof user?.nickname === "string" && user.nickname) return user.nickname
  if (typeof user?.display_name === "string" && user.display_name) return user.display_name
  return typeof author?.raw === "string" ? nameOf(author.raw) : undefined
}

/** `Name <mail>` as just the name; the whole text when it names no mailbox. */
function nameOf(raw: string): string {
  const text = raw.trim()
  const open = text.lastIndexOf("<")
  if (open > 0 && text.endsWith(">")) {
    const name = text.slice(0, open).trim()
    if (name.length > 0) return name
  }
  return text
}

function fileOf(value: unknown, patches: Map<string, string>, adapter: string): ForgeFile {
  const raw = isPlainObject(value) ? value : undefined
  const next = isPlainObject(raw?.new) ? raw.new : undefined
  const old = isPlainObject(raw?.old) ? raw.old : undefined
  const oldPath = sidePath(old)
  const path = sidePath(next) ?? oldPath
  if (!path) throw shapeError(adapter)
  const patch = patches.get(path) ?? (oldPath !== undefined ? patches.get(oldPath) : undefined)
  return {
    path,
    status: typeof raw?.status === "string" ? raw.status : "modified",
    additions: typeof raw?.lines_added === "number" ? raw.lines_added : 0,
    deletions: typeof raw?.lines_removed === "number" ? raw.lines_removed : 0,
    ...(patch !== undefined ? { patch } : {}),
  }
}

function sidePath(side: Record<string, unknown> | undefined): string | undefined {
  return typeof side?.path === "string" ? side.path : undefined
}

/**
 * The per-file patches of a unified diff: each `diff --git` section belongs to the file its `+++`
 * line names, and to the old path of a deletion. A diff without those headers leaves the patches
 * absent, which the engine reports instead of pretending the file is empty.
 */
export function diffPatches(text: string): Map<string, string> {
  const patches = new Map<string, string>()
  let current: { paths: string[]; body: string[]; hunks: boolean } | undefined
  const flush = () => {
    if (!current) return
    // The split leaves the diff's own trailing newline as an empty last row, not a content line.
    if (current.body.length > 1 && current.body[current.body.length - 1] === "") current.body.pop()
    const body = current.body.join("\n")
    for (const path of current.paths) patches.set(path, body)
  }
  for (const row of text.split(/\r?\n/)) {
    const started = diffHeaderPath(row)
    if (started !== undefined) {
      flush()
      current = { paths: [started], body: [row], hunks: false }
      continue
    }
    if (!current) continue
    current.body.push(row)
    if (row.startsWith("@@")) {
      current.hunks = true
      continue
    }
    if (current.hunks) continue
    const path = fileHeaderPath(row)
    if (path !== undefined) current.paths.push(path)
  }
  flush()
  return patches
}

/** The new path of a `diff --git a/<old> b/<new>` row, or undefined for another row. */
function diffHeaderPath(row: string): string | undefined {
  const header = "diff --git a/"
  if (!row.startsWith(header)) return undefined
  const split = row.indexOf(" b/", header.length)
  return split > header.length ? row.slice(split + 3) : undefined
}

/** The path a `---` or `+++` row names, excluding the `/dev/null` of a created or deleted file. */
function fileHeaderPath(row: string): string | undefined {
  if (row.startsWith("+++ ")) return namedPath(row.slice(4), "b/")
  if (row.startsWith("--- ")) return namedPath(row.slice(4), "a/")
  return undefined
}

function namedPath(path: string, prefix: string): string | undefined {
  const stripped = stripPrefix(path, prefix)
  return stripped === "/dev/null" ? undefined : stripped
}

function stripPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/** The unified diff of an answer that may be text or an object holding it. */
function diffText(answer: unknown): string {
  if (typeof answer === "string") return answer
  if (!isPlainObject(answer)) return ""
  for (const key of ["diff", "raw", "result", "content", "patch"]) {
    if (typeof answer[key] === "string") return answer[key] as string
  }
  return ""
}

/** A list a paginated answer wraps in `values`; anything else is a shape drift, never a silent empty. */
function valuesOf(value: unknown, adapter: string, what: string): unknown[] {
  if (Array.isArray(value)) return value
  const raw = isPlainObject(value) ? value : undefined
  if (raw && Array.isArray(raw.values)) return raw.values
  throw new Error(`Bitbucket returned an unexpected ${what} answer: check the ${adapter} preset's operations`)
}

/** Whether the list stopped before its end: a `next` page or a size larger than the page. */
function truncated(value: unknown, values: unknown[]): boolean {
  const raw = isPlainObject(value) ? value : undefined
  if (typeof raw?.next === "string" && raw.next.length > 0) return true
  return typeof raw?.size === "number" && raw.size > values.length
}

/** The existing comments and their anchors, deleted ones left out. */
function threadsOf(value: unknown, adapter: string): { comments: string[]; threads: ForgeThread[] } {
  const threads = valuesOf(value, adapter, "comments")
    .map((item) => threadOf(item, adapter))
    .filter((thread): thread is ForgeThread => thread !== undefined)
  return { comments: threads.map((thread) => thread.id).sort((a, b) => a.localeCompare(b)), threads }
}

function threadOf(item: unknown, adapter: string): ForgeThread | undefined {
  const raw = isPlainObject(item) ? item : undefined
  if (!raw || raw.deleted === true) return undefined
  const id = `comment:${commentId(raw, adapter)}`
  const anchor = threadAnchor(isPlainObject(raw.inline) ? raw.inline : undefined)
  return anchor === undefined ? { id } : { id, anchor }
}

/** The line an inline comment answers; a general comment, or a removed line, has no anchor. */
function threadAnchor(inline: Record<string, unknown> | undefined): { path: string; line: number } | undefined {
  const path = typeof inline?.path === "string" && inline.path ? inline.path : undefined
  const line = typeof inline?.to === "number" && Number.isSafeInteger(inline.to) && inline.to > 0 ? inline.to : undefined
  if (path === undefined || line === undefined) return undefined
  return { path, line }
}

function commentId(value: unknown, adapter: string): number {
  const raw = isPlainObject(value) ? value : undefined
  const id = raw === undefined ? undefined : numericId(raw.id)
  if (id === undefined || !Number.isSafeInteger(id) || id < 1) throw shapeError(adapter)
  return id
}

/** An integer the API sends as a number, or as digits in a string. */
function numericId(value: unknown): number | undefined {
  if (typeof value === "number") return value
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value)
  return undefined
}

function urlOf(raw: unknown): { url?: string } {
  if (!isPlainObject(raw)) return {}
  const links = isPlainObject(raw.links) ? raw.links : undefined
  const html = isPlainObject(links?.html) ? links.html : undefined
  if (typeof html?.href === "string") return urlValue(html.href)
  if (typeof raw.url === "string") return urlValue(raw.url)
  return {}
}

/** The normalized form of a url the forge may store or print, when it is on Bitbucket Cloud. */
function urlValue(href: string): { url?: string } {
  const url = bitbucketUrl(href)
  return url ? { url: url.href } : {}
}

function validNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request number")
  return number
}

function hasText(text: string | undefined): text is string {
  return typeof text === "string" && text.trim().length > 0
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shapeError(adapter: string, number?: number): Error {
  const where = number === undefined ? "a pull request" : `pull request #${number}`
  return new Error(`Bitbucket returned an unexpected answer for ${where}: check that the ${adapter} preset matches the tools your server exposes and that it can read it`)
}
