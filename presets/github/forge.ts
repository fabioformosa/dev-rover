import { exec } from "../../src/adapters/exec.ts"
import type { ScriptContext } from "../../src/adapters/registry.ts"
import { isPlainObject } from "../../src/config/jsonc.ts"
import type { ForgePort, PullRequest } from "../../src/engine/types.ts"

const GITHUB_REMOTE = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)\/?$/i
const SHA = /^[0-9a-f]{40}$/i
const env = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }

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
    const result = await exec("gh", ["api", ...args, "--hostname", "github.com"], {
      cwd: context.projectDir, env, timeout: 60_000,
      ...(context.signal ? { signal: context.signal } : {}), ...(stdin !== undefined ? { input: stdin } : {}),
    })
    if (result.code !== 0) throw new Error(`GitHub CLI request failed: ${result.stderr.trim() || result.killed || result.code}`)
    return JSON.parse(result.stdout) as unknown
  })
}

/** REST exposes the actual merge SHA for all three merge methods, unlike the MCP's trimmed PR response. */
export function githubForge(repository: string, api: (args: string[], stdin?: string) => Promise<unknown>): ForgePort {
  const endpoint = `repos/${repository}/pulls`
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
  }
}
