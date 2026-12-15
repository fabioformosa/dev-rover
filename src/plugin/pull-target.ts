import { DEFAULT_REPO } from "../engine/types.ts"
import { normalize, originOf, ownerOf, slugOf } from "../repos/index.ts"
import type { Project } from "./project.ts"

/**
 * Where a pull request lives: the `owner/repo` its record is keyed by, and the catalog name of the
 * checkout that owns it — what `repoDir`, `repoConfig` and `forgeFor` accept.
 */
export type PullTarget =
  | { kind: "resolved"; repository: string; catalog: string }
  | { kind: "error"; message: string }

/** The `owner/repo` an origin URL names, or undefined when it names none (a local path, say). */
export function repositoryFrom(origin: string | undefined): string | undefined {
  if (!origin) return undefined
  const owner = ownerOf(origin)
  const slug = slugOf(origin)
  return owner && slug ? `${owner}/${slug}` : undefined
}

/**
 * Whether two `owner/slug` values name the same repository: compared as written, trimmed and
 * lowercased. Separators are not folded here — GitHub and Bitbucket slugs may contain `.`, `_` and
 * `-`, so `acme/foo.bar` and `acme-foo/bar` are different repositories, and a url must never be read
 * as a different one.
 */
function sameRepository(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * The repository a pull request of a command names, decided before the read and in this order: the
 * project's own origin, else the one discovered checkout whose origin names the url's `owner/repo`,
 * else one refusal. A bare number only ever means the project's own repository.
 */
export function resolvePullTarget(project: Project, command: { number: number; repository?: string }): PullTarget {
  const own = repositoryOf(project)
  if (command.repository === undefined) {
    if (own === undefined) {
      return {
        kind: "error",
        message: `Pull request #${command.number} cannot be resolved without a url: this project's own folder has no origin naming a repository, and a bare number only ever means the project's own. Run \`/dev-rover pr <the pull request url>\`, which names its repository. Nothing was read.`,
      }
    }
    return { kind: "resolved", repository: own, catalog: DEFAULT_REPO }
  }
  const wanted = command.repository
  if (own !== undefined && sameRepository(own, wanted)) {
    return { kind: "resolved", repository: own, catalog: DEFAULT_REPO }
  }
  const matches = project.discovered.filter((hit) => {
    const repository = repositoryFrom(hit.origin)
    return repository !== undefined && sameRepository(repository, wanted)
  })
  if (matches.length === 0) {
    return {
      kind: "error",
      message: `No checkout owns ${command.repository}: neither this project's origin nor a repository under repos.discovery.roots (${rootsOf(project)}) has that origin. Clone it, add its root in repos.discovery.roots, or fix the url. Nothing was read.`,
    }
  }
  if (matches.length > 1) {
    return {
      kind: "error",
      message: `${matches.length} checkouts have the origin ${command.repository}: ${matches.map((hit) => hit.path).join(", ")}. Remove the extra clone, or add one of them to repos.discovery.exclude. Nothing was read.`,
    }
  }
  const hit = matches[0]!
  // The catalog name has to address this very checkout: another one answering to the same name makes
  // `repoDir` throw, and a later step must never guess which clone the pull request belongs to.
  const collision = project.discovered.filter((other) => other !== hit && other.names.some((name) => normalize(name) === normalize(hit.name)))
  if (collision.length > 0) {
    const paths = [hit, ...collision].map((candidate) => candidate.path).join(", ")
    return {
      kind: "error",
      message: `The checkout that owns ${command.repository} answers to the catalog name "${hit.name}", and so do ${collision.length} other ${collision.length === 1 ? "repository" : "repositories"}: ${paths}. Rename one of them, or add one to repos.discovery.exclude. Nothing was read.`,
    }
  }
  let dir: string
  try {
    dir = project.repoDir(hit.name)
  } catch (error) {
    return { kind: "error", message: `${messageOf(error)} Nothing was read.` }
  }
  if (dir !== hit.path) {
    return {
      kind: "error",
      message: `The catalog name "${hit.name}" of the checkout that owns ${command.repository} resolves to ${dir}, not to ${hit.path}. Fix repos.discovery.aliases, or add one of them to repos.discovery.exclude. Nothing was read.`,
    }
  }
  return { kind: "resolved", repository: command.repository, catalog: hit.name }
}

/**
 * Every repository a stored pull request can be keyed by: the project's own, then each discovered
 * checkout whose origin names one. A checkout without a remote owns no pull request and is left out.
 */
export function pullRepositories(project: Project): Array<{ repository: string; catalog: string }> {
  const candidates: Array<{ repository: string; catalog: string }> = []
  const own = repositoryOf(project)
  if (own !== undefined) candidates.push({ repository: own, catalog: DEFAULT_REPO })
  for (const hit of project.discovered) {
    const repository = repositoryFrom(hit.origin)
    if (repository === undefined) continue
    if (candidates.some((candidate) => sameRepository(candidate.repository, repository))) continue
    candidates.push({ repository, catalog: hit.name })
  }
  return candidates
}

/** The repository the project's own origin names, if it names one. */
function repositoryOf(project: Project): string | undefined {
  return repositoryFrom(originOf(project.repoDir(DEFAULT_REPO)))
}

/** The configured discovery roots, as a refusal names them. */
function rootsOf(project: Project): string {
  const roots = project.config.repos?.discovery?.roots
  return roots?.length ? roots.join(", ") : "."
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
