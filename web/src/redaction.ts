import type {
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigResponse,
  ConnectionTestResult,
  IntegrationCatalog,
  IntegrationField,
} from "../../src/ui/contracts/index.ts"

/** Frontend defense in depth: mask credential-like response fields and sensitive text before rendering. */
const REDACTED = "[redacted]"

function isCredentialPath(at: string): boolean {
  return /(?:^|[._-])(?:password|token|secret|api[_-]?key|authorization|credential)s?(?:$|\.)/i.test(at)
}

function redactConfiguredValue(value: unknown, at: string): unknown {
  if (isCredentialPath(at)) return REDACTED
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map((item, index) => redactConfiguredValue(item, `${at}.${index}`))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactConfiguredValue(item, at ? `${at}.${key}` : key)]))
  }
  return value
}

const SENSITIVE_HEADER = /\b(authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token)\s*:\s*[^\r\n,;}]+/gi
const COOKIE_HEADER = /\b(cookie|set-cookie)\s*:\s*[^\r\n]*/gi
const BEARER = /\b(Bearer|Basic)\s+[\w.~+/=-]{4,}/gi
const URL_USERINFO = /(\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g
const SENSITIVE_QUERY = /([?&](?:token|access_token|refresh_token|id_token|api[_-]?key|apikey|key|secret|password|auth|authorization)=)[^&#\s]*/gi
const ABSOLUTE_URL = /\bhttps?:\/\/[^\s"'<>)]+/gi
const CREDENTIAL_WORDS = [
  "password", "passwd", "secret", "token", "api[\\s_-]?key", "authorization", "credential",
  "access[\\s_-]?token", "refresh[\\s_-]?token", "client[\\s_-]?secret", "private[\\s_-]?key",
].join("|")
const QUOTED_FIELD = new RegExp(`(${CREDENTIAL_WORDS})(["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*')`, "gi")
const BARE_FIELD = new RegExp(`(${CREDENTIAL_WORDS})(["']?\\s*[:=]\\s*)[^\\s,;}]+`, "gi")
const KNOWN_TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_\w{8,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\bgl(?:pat|dt|rt|ptt)-[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
]

function redactText(text: string): string {
  let redacted = text
    .replace(SENSITIVE_HEADER, (_match, name: string) => `${name}: ${REDACTED}`)
    .replace(COOKIE_HEADER, (_match, name: string) => `${name}: ${REDACTED}`)
    .replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(SENSITIVE_QUERY, `$1${REDACTED}`)
  for (const pattern of KNOWN_TOKEN_PATTERNS) redacted = redacted.replace(pattern, REDACTED)
  redacted = redacted.replace(QUOTED_FIELD, `$1$2${REDACTED}`).replace(BARE_FIELD, `$1$2${REDACTED}`)
  return redacted.replace(ABSOLUTE_URL, "[redacted-url]")
}

function redactField(field: IntegrationField): IntegrationField {
  const at = `options.${field.key}`
  let defaultValue = field.defaultValue
  if (field.hasDefault && field.defaultValue !== undefined) {
    defaultValue = field.credential ? REDACTED : redactConfiguredValue(field.defaultValue, at)
  }
  return {
    ...field,
    label: redactText(field.label),
    help: redactText(field.help),
    ...(field.hasDefault ? { defaultValue } : {}),
    ...(field.examples ? { examples: field.examples.map(redactText) } : {}),
  }
}

export function sanitizeIntegrationCatalog(catalog: IntegrationCatalog): IntegrationCatalog {
  return {
    ...catalog,
    problems: catalog.problems.map((problem) => ({ ...problem, message: redactText(problem.message) })),
    ports: catalog.ports.map((port) => ({
      ...port,
      label: redactText(port.label),
      description: redactText(port.description),
      adapters: port.adapters.map((adapter) => ({
        ...adapter,
        label: redactText(adapter.label),
        description: redactText(adapter.description),
        sourceLabel: redactText(adapter.sourceLabel),
        fields: adapter.fields.map(redactField),
        ...(adapter.test ? { test: { ...adapter.test, summary: redactText(adapter.test.summary) } } : {}),
      })),
    })),
  }
}

function redactProperty(property: ConfigProperty): ConfigProperty {
  const value = property.valuePresent ? redactConfiguredValue(property.value, property.path) : property.value
  const defaultValue = property.hasDefault ? redactConfiguredValue(property.defaultValue, property.path) : property.defaultValue
  return {
    ...property,
    label: redactText(property.label),
    description: redactText(property.description),
    consequences: redactText(property.consequences),
    ...(property.deprecationNote !== undefined ? { deprecationNote: redactText(property.deprecationNote) } : {}),
    ...(property.overrideExplanation !== undefined ? { overrideExplanation: redactText(property.overrideExplanation) } : {}),
    value,
    defaultValue,
    examples: property.examples.map(redactText),
    provenance: property.provenance.map((entry) => ({
      ...entry,
      value: entry.removed ? null : redactConfiguredValue(entry.value, property.path),
    })),
  }
}

export function sanitizeConfigResponse(response: ConfigResponse): ConfigResponse {
  return {
    ...response,
    ...(response.guidance !== undefined ? { guidance: redactText(response.guidance) } : {}),
    warnings: response.warnings.map(redactText),
    properties: response.properties.map(redactProperty),
  }
}

export function sanitizeConfigPreviewResponse(response: ConfigPreviewResponse): ConfigPreviewResponse {
  return {
    ...response,
    ...(response.guidance !== undefined ? { guidance: redactText(response.guidance) } : {}),
    warnings: response.warnings.map(redactText),
    properties: response.properties.map(redactProperty),
    issues: response.issues.map((issue) => ({ ...issue, message: redactText(issue.message) })),
    affectedFiles: response.affectedFiles.map((file) => ({ ...file, source: redactText(file.source), diff: redactText(file.diff) })),
    sensitiveChanges: response.sensitiveChanges.map((change) => ({ ...change, warning: redactText(change.warning) })),
  }
}

export function sanitizeConnectionTestResult(result: ConnectionTestResult): ConnectionTestResult {
  return {
    ...result,
    adapter: redactText(result.adapter),
    message: redactText(result.message),
    ...(result.guidance !== undefined ? { guidance: redactText(result.guidance) } : {}),
    ...(result.details !== undefined ? { details: result.details.map(redactText) } : {}),
  }
}
