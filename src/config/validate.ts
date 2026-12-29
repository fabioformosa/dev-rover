import { Ajv, type ErrorObject, type ValidateFunction } from "ajv"
import configSchema from "../../schema/config.schema.json" with { type: "json" }
import repoSchema from "../../schema/repo.schema.json" with { type: "json" }
import type { ConfigIssue } from "./errors.ts"
import { isCredentialPath } from "./redact.ts"

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true })
ajv.addSchema(configSchema)
const validateConfig = ajv.getSchema(configSchema.$id) as ValidateFunction
const validateRepo = ajv.compile(repoSchema)
const validateEffective = ajv.compile(effectiveSchema())

/**
 * The merged configuration also holds the repository settings, which no project, user or local
 * file may set: the config schema plus `checks` and `vcs.main_branch`.
 */
function effectiveSchema() {
  const schema = structuredClone(configSchema) as unknown as {
    $id: string
    properties: Record<string, unknown>
    definitions: { vcs: { properties: Record<string, unknown> } }
  }
  schema.$id = "urn:dev-rover:effective.schema.json"
  schema.properties.checks_mode = (repoSchema.properties as Record<string, unknown>).checks_mode
  schema.properties.checks = { $ref: "#/definitions/checks" }
  schema.properties.worktree = { $ref: "#/definitions/worktree" }
  schema.properties.directions_group = { $ref: "#/definitions/directionsGroup" }
  schema.definitions.vcs.properties.main_branch = (repoSchema.properties.vcs.properties as Record<string, unknown>).main_branch
  return schema
}

/** config: a user, project or local file; repo: a repository file; effective: the merged result. */
export type LayerKind = "config" | "repo" | "effective"

/** Validates one layer (or the merged result) and returns readable issues. */
export function validateLayer(kind: LayerKind, value: unknown, source: string | ((path: string) => string), redact?: (text: string) => string): ConfigIssue[] {
  const validators = { repo: validateRepo, effective: validateEffective, config: validateConfig }
  const validate = validators[kind]
  if (validate(value)) return []
  return dedupe((validate.errors ?? []).filter(relevant).map((error) => {
    const at = dotted(error)
    return { source: typeof source === "string" ? source : source(at), path: at || undefined, message: describe(error, value, at, redact) }
  }))
}

function dotted(error: ErrorObject): string {
  const base = error.instancePath.split("/").filter(Boolean).map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
  if (error.keyword === "propertyNames" && typeof error.params.propertyName === "string") base.push(error.params.propertyName)
  if (error.keyword === "required" && typeof error.params.missingProperty === "string") base.push(error.params.missingProperty)
  if (error.keyword === "additionalProperties" && typeof error.params.additionalProperty === "string") base.push(error.params.additionalProperty)
  return base.join(".")
}

function describe(error: ErrorObject, value: unknown, at: string, redact?: (text: string) => string): string {
  switch (error.keyword) {
    case "additionalProperties":
      return `unknown key "${String(error.params.additionalProperty)}"`
    case "enum":
      return `must be one of: ${(error.params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`
    case "propertyNames":
      return "is not an allowed key here"
    case "pattern": {
      // Name what was rejected, so the next occurrence is diagnosable on sight.
      const rejected = rejectedText(error, value, at, redact)
      const format = FORMAT_HINTS.find(([definition]) => error.schemaPath.includes(definition))
      const hint = format ? `is not ${format[1]} — ${format[2]}` : `has an invalid format (expected ${error.params.pattern})`
      return rejected ? `${rejected} ${hint}` : hint
    }
    default:
      return error.message ?? error.keyword
  }
}

/** The value a pattern rejected: the failing key name for propertyNames, otherwise the value at the error's instance path. */
function rejectedText(error: ErrorObject, value: unknown, at: string, redact?: (text: string) => string): string | undefined {
  const subject = typeof error.propertyName === "string"
    ? error.propertyName
    : resolvePath(value, error.instancePath)
  return subject === undefined ? undefined : rejectedValue(at, subject, redact)
}

/** Walks an Ajv instance path ("/checks/0/id") into the validated value, array indices included. */
function resolvePath(value: unknown, instancePath: string): unknown {
  let current = value
  for (const part of instancePath.split("/").filter(Boolean)) {
    if (current === null || typeof current !== "object") return undefined
    current = (current as Record<string, unknown>)[part.replaceAll("~1", "/").replaceAll("~0", "~")]
  }
  return current
}

/** A rejected value as it would appear in the file: quoted, truncated past 80 characters, never a credential. */
export function rejectedValue(at: string, value: unknown, redact?: (text: string) => string): string {
  if (isCredentialPath(at)) return "[redacted]"
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value)
  // Redact before truncating: a secret longer than 80 characters would otherwise leak its prefix.
  const text = redact ? redact(raw) : raw
  return JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text)
}

/** Human hints for the formats defined in config.schema.json, by definition name. */
const FORMAT_HINTS: Array<[definition: string, noun: string, hint: string]> = [
  ["/modelRef/", "a model reference", `expected "provider/model", "provider/model#variant" or "inherit"`],
  ["/layerModel/", "a layer model", `expected "provider/model#effort" with the model ID of the provider, e.g. "github-copilot/claude-haiku-4.5#low"`],
  ["/duration/", "a duration", `expected a duration such as "90s", "10m" or "1h"`],
  ["/positiveDuration/", "a positive duration", `expected a positive duration such as "30m" or "2h"`],
  ["/adapterName/", "an adapter name", "expected lowercase letters, digits and dashes"],
  ["/directionsGroup/", "a directions group name", "expected lowercase letters, digits, dashes and underscores, starting with a letter or digit"],
  ["/paramName/", "a parameter name", "expected lowercase letters, digits, dashes and underscores"],
  ["/signature/", "a single-line non-blank signature", "it cannot be blank or contain line breaks"],
]

/** propertyNames reports both the name failure and the wrapper; keep the precise one. */
function relevant(error: ErrorObject): boolean {
  return !(error.keyword === "enum" && error.propertyName !== undefined)
}

function dedupe(issues: ConfigIssue[]): ConfigIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = `${issue.source}|${issue.path}|${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
