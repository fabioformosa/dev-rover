import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import {
  ADAPTER_FIELDS,
  PRESENTATION,
  catalogEntry,
  staticSchemaPaths,
} from "../../src/application/config-catalog.ts"

interface SchemaNode {
  $ref?: string
  properties?: Record<string, SchemaNode>
  items?: SchemaNode
  definitions?: Record<string, SchemaNode>
}

const root = path.resolve(import.meta.dirname, "..", "..")
const configSchema = JSON.parse(readFileSync(path.join(root, "schema", "config.schema.json"), "utf8")) as SchemaNode
const repoSchema = JSON.parse(readFileSync(path.join(root, "schema", "repo.schema.json"), "utf8")) as SchemaNode

function resolve(node: SchemaNode, doc: SchemaNode): SchemaNode {
  let current = node
  let currentDoc = doc
  while (current.$ref) {
    const [file, pointer] = current.$ref.split("#", 2)
    const targetDoc = file === "config.schema.json" ? configSchema : currentDoc
    let resolved: unknown = targetDoc
    for (const part of (pointer ?? "").split("/").filter(Boolean)) {
      resolved = resolved !== null && typeof resolved === "object" ? (resolved as Record<string, unknown>)[part.replaceAll("~1", "/")] : undefined
    }
    assert.ok(resolved, `unresolved ref ${current.$ref}`)
    current = resolved as SchemaNode
    currentDoc = targetDoc
  }
  return current
}

/** Independent recursive walk: every property of both schemas, array item properties as `parent[].key`. */
function walk(node: SchemaNode, doc: SchemaNode, prefix: string, out: string[]): void {
  const resolved = resolve(node, doc)
  for (const [key, child] of Object.entries(resolved.properties ?? {})) {
    if (key === "$schema") continue
    const at = prefix ? `${prefix}.${key}` : key
    out.push(at)
    const childResolved = resolve(child, doc)
    walk(childResolved, doc, at, out)
    if (childResolved.items) {
      const item = resolve(childResolved.items, doc)
      for (const [itemKey, itemChild] of Object.entries(item.properties ?? {})) {
        const itemAt = `${at}[].${itemKey}`
        out.push(itemAt)
        walk(resolve(itemChild, doc), doc, itemAt, out)
      }
    }
  }
}

function allSchemaPaths(): string[] {
  const paths: string[] = []
  walk(configSchema, configSchema, "", paths)
  walk(repoSchema, configSchema, "", paths)
  return [...new Set(paths)].sort((left, right) => left.localeCompare(right))
}

describe("configuration presentation catalog coverage", () => {
  it("covers every static property in config.schema.json and repo.schema.json except $schema", () => {
    const paths = allSchemaPaths()
    assert.ok(paths.length > 60, "the walk reaches the nested schemas")
    assert.ok(paths.includes("checks[].timeout"), "shared checks definition item fields are traversed")
    assert.ok(paths.includes("worktree.run"))
    assert.ok(paths.includes("release.params"))
    assert.ok(paths.includes("vcs.main_branch"), "repository-only properties are traversed")
    assert.equal(paths.includes("$schema"), false)
    const missing: string[] = []
    for (const at of paths) {
      const metadata = PRESENTATION[at]
      if (!metadata) {
        missing.push(at)
        continue
      }
      assert.ok(metadata.label.trim().length > 0, `${at} has a label`)
      assert.ok(metadata.group.trim().length > 0, `${at} has a group`)
      assert.ok(metadata.description.trim().length > 0, `${at} has a description`)
      assert.ok(metadata.consequences.trim().length > 0, `${at} has consequences`)
      assert.ok(metadata.control.length > 0, `${at} has a control`)
    }
    assert.deepEqual(missing, [], "every static schema property has server-owned metadata (removing one fails)")
    assert.deepEqual(staticSchemaPaths().filter((p) => !p.includes("[]")), paths.filter((p) => !p.includes("[]")))
  })

  it("marks deprecated repository properties with explanatory notes", () => {
    for (const at of ["repos.catalog", "repos.resolve"]) {
      assert.equal(PRESENTATION[at]?.deprecated, true)
      assert.match(PRESENTATION[at]?.deprecationNote ?? "", /remove|ignored/i)
    }
  })

  it("derives schema types, allowed values and constraints for static properties", () => {
    const mode = catalogEntry("vcs.merge.mode")
    assert.deepEqual(mode?.constraints.allowedValues, ["local-merge", "local-push", "pull-request"])
    assert.equal(mode?.type, "enum")
    const turns = catalogEntry("run.max_dev_turns")
    assert.equal(turns?.constraints.min, 1)
    assert.equal(turns?.constraints.max, 20)
    assert.equal(turns?.defaultValue, 3)
    const cleanup = catalogEntry("vcs.cleanup")
    assert.deepEqual(cleanup?.constraints.allowedValues, ["worktree", "local-branch", "remote-branch"])
    assert.equal(cleanup?.constraints.uniqueItems, true)
  })

  it("describes dynamic map collections and known adapter fields", () => {
    for (const at of ["tracker.options", "forge.options", "ci.options", "release.options", "release.params", "limits", "plan.templates", "repos.discovery.aliases"]) {
      assert.equal(PRESENTATION[at]?.collection?.kind, "map", `${at} is a dynamic map collection`)
      assert.equal(PRESENTATION[at]?.collection?.dynamic, true)
    }
    const jira = ADAPTER_FIELDS["tracker:jira"] ?? []
    assert.ok(jira.some((field) => field.key === "cloudId" && field.label === "Jira site"))
    const local = ADAPTER_FIELDS["tracker:local-md"] ?? []
    assert.ok(local.some((field) => field.key === "dir" && field.defaultValue === "tasks"))
    assert.equal(catalogEntry("tracker.options")?.metadata.description.length! > 0, true)
  })
})
