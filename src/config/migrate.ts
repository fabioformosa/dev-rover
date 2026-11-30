import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree, type Edit, type Node, type ParseError } from "jsonc-parser"
import type { ConfigIssue } from "./errors.ts"
import { isPlainObject } from "./jsonc.ts"
import { getPath } from "./merge.ts"

export type MigrationKind = "config" | "repo"

/**
 * One incompatible change of the configuration. It recognizes its old shape and rewrites it in
 * place, keeping comments and layout; running it again changes nothing.
 */
interface Migration {
  /** Shown in the preview and in the loader's error. */
  describe: string
  kinds: MigrationKind[]
  /** The loader refuses the old shape, naming the migration, instead of accepting it. */
  refused: boolean
  /** The paths of a parsed layer that still have the old shape. */
  find(layer: Record<string, unknown>): string[]
  /** One rewrite step; undefined when nothing is left to rewrite. */
  step(text: string, root: Node): Edit[] | undefined
}

const OLD_LIMIT = /^policy\./

const MIGRATIONS: Migration[] = [
  {
    describe: "`policy` is now `run`",
    kinds: ["config"],
    refused: true,
    find: (layer) => ("policy" in layer ? ["policy"] : []),
    step(text, root) {
      const old = findNodeAtLocation(root, ["policy"])
      if (!old) return undefined
      const current = findNodeAtLocation(root, ["run"])
      if (!current) return rename(old)
      // Both present: the new key wins, the old one only fills what it does not set.
      const merged = deepMerge(getNodeValue(old), getNodeValue(current))
      const updated = applyEdits(text, modify(text, ["run"], merged, { formattingOptions: format(text) }))
      return [{ offset: 0, length: text.length, content: applyEdits(updated, modify(updated, ["policy"], undefined, {})) }]
    },
  },
  {
    describe: "limits on `policy.*` keys are now on `run.*`",
    kinds: ["config"],
    refused: true,
    find: (layer) => (isPlainObject(layer.limits) ? Object.keys(layer.limits).filter((key) => key.startsWith("policy.")).map((key) => `limits.${key}`) : []),
    step(text, root) {
      const limits = findNodeAtLocation(root, ["limits"])
      const property = limits?.children?.find((child) => String(child.children?.[0]?.value).startsWith("policy."))
      if (!limits || !property) return undefined
      const key = String(property.children![0]!.value)
      const replacement = key.replace(OLD_LIMIT, "run.")
      const taken = limits.children!.some((child) => child.children?.[0]?.value === replacement)
      return taken ? modify(text, ["limits", key], undefined, {}) : rename(property.children![1]!, replacement)
    },
  },
  {
    describe: "`vcs.merge.mode` \"local-push\" is now \"local-merge\"",
    kinds: ["config", "repo"],
    refused: false,
    find: (layer) => (getPath(layer, "vcs.merge.mode") === "local-push" ? ["vcs.merge.mode"] : []),
    step(text, root) {
      return findNodeAtLocation(root, ["vcs", "merge", "mode"])?.value === "local-push"
        ? modify(text, ["vcs", "merge", "mode"], "local-merge", {})
        : undefined
    },
  },
  {
    describe: "`repos.catalog` and `repos.resolve` are no longer used: repositories come from discovery",
    kinds: ["config"],
    refused: false,
    find: (layer) => ["catalog", "resolve"].filter((key) => getPath(layer, `repos.${key}`) !== undefined).map((key) => `repos.${key}`),
    step(text, root) {
      const key = ["catalog", "resolve"].find((name) => findNodeAtLocation(root, ["repos", name]))
      return key ? modify(text, ["repos", key], undefined, {}) : undefined
    },
  },
  {
    describe: "`ci.options.job` and `ci.options.workflow` are now `ci.options.pipelines`, a list",
    kinds: ["config", "repo"],
    refused: true,
    find: (layer) => ["job", "workflow"].filter((key) => getPath(layer, `ci.options.${key}`) !== undefined).map((key) => `ci.options.${key}`),
    step(text, root) {
      const key = ["job", "workflow"].find((name) => findNodeAtLocation(root, ["ci", "options", name]))
      if (!key) return undefined
      const value = getNodeValue(findNodeAtLocation(root, ["ci", "options", key])!)
      const pipelines = findNodeAtLocation(root, ["ci", "options", "pipelines"])
      const updated = pipelines ? text : applyEdits(text, modify(text, ["ci", "options", "pipelines"], [value], { formattingOptions: format(text) }))
      return [{ offset: 0, length: text.length, content: applyEdits(updated, modify(updated, ["ci", "options", key], undefined, {})) }]
    },
  },
  {
    // Moving them needs the repository on disk: takeRepositoryKeys, driven by setup.
    describe: "`checks` and `vcs.main_branch` are repository settings: derived from the repository, or set in its .dev-rover/repo.jsonc",
    kinds: ["config"],
    refused: true,
    find: (layer) => REPOSITORY_KEYS.filter((key) => getPath(layer, key) !== undefined),
    step: () => undefined,
  },
]

const REPOSITORY_KEYS = ["checks", "vcs.main_branch"] as const

/**
 * Removes the repository settings from a project, user or local file and returns them, so setup
 * can drop the ones the repository already states and move the others to its repo.jsonc.
 */
export function takeRepositoryKeys(text: string): { text: string; taken: Partial<Record<(typeof REPOSITORY_KEYS)[number], unknown>> } {
  const taken: Partial<Record<(typeof REPOSITORY_KEYS)[number], unknown>> = {}
  for (const key of REPOSITORY_KEYS) {
    const errors: ParseError[] = []
    const root = parseTree(text, errors, { allowTrailingComma: true })
    if (!root || errors.length > 0) break
    const node = findNodeAtLocation(root, key.split("."))
    if (!node) continue
    // getNodeValue builds prototype-less objects: plain ones compare equal to the derived values.
    taken[key] = JSON.parse(JSON.stringify(getNodeValue(node)))
    text = applyEdits(text, modify(text, key.split("."), undefined, {}))
  }
  return { text, taken }
}

/** The old shapes the loader refuses in a layer, each naming the migration that rewrites it. */
export function legacyIssues(layer: Record<string, unknown>, kind: MigrationKind, source: string): ConfigIssue[] {
  return MIGRATIONS.filter((migration) => migration.refused && migration.kinds.includes(kind)).flatMap((migration) =>
    migration.find(layer).map((at) => ({ source, path: at, message: `${migration.describe}: run /dev-rover setup to migrate the configuration` })))
}

/** Rewrites the old shapes of a JSONC file. `changes` lists what was rewritten; empty when nothing was. */
export function migrateText(text: string, kind: MigrationKind): { text: string; changes: string[] } {
  const changes: string[] = []
  for (const migration of MIGRATIONS) {
    if (!migration.kinds.includes(kind)) continue
    const before = text
    // Each step rewrites one occurrence; the bound only guards against a migration that never settles.
    for (let steps = 0; steps < 100; steps++) {
      const errors: ParseError[] = []
      const root = parseTree(text, errors, { allowTrailingComma: true })
      if (!root || errors.length > 0) return { text, changes }
      const edits = migration.step(text, root)
      if (!edits || edits.length === 0) break
      text = applyEdits(text, edits)
    }
    if (text !== before) changes.push(migration.describe)
  }
  return { text, changes }
}

/** Renames a property in place: the value node's key gets a new name, everything around it stays. */
function rename(value: Node, name = "run"): Edit[] {
  const key = value.parent!.children![0]!
  return [{ offset: key.offset, length: key.length, content: JSON.stringify(name) }]
}

function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(over)) result[key] = key in base ? deepMerge(base[key], value) : value
  return result
}

function format(text: string) {
  return { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" }
}
