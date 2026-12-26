import type { ConfigIssue } from "./errors.ts"

/** A configuration path or object key that names a credential: its value is never shown, only "[redacted]". */
export function isCredentialPath(at: string): boolean {
  return /(?:^|[._-])(?:password|token|secret|api[_-]?key|authorization|credential)s?(?:$|\.)/i.test(at)
}

/** Replaces every resolved substitution value, and its JSON-escaped form, in a report. */
export function redactSubstitutions(report: string, values: Iterable<string>): string {
  const secrets = [...values].filter((value) => value.length > 0)
  if (secrets.length === 0) return report
  const escaped = secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
  const pattern = escaped.toSorted((a, b) => b.length - a.length).map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)).join("|")
  return report.replace(new RegExp(pattern, "g"), "[redacted]")
}

/** Keeps an issue actionable while removing substituted and credential-path values from its text. */
export function redactIssueMessage(issue: ConfigIssue, substitutions: Iterable<string>): string {
  const redacted = redactSubstitutions(issue.message, substitutions)
  if (!issue.path || !isCredentialPath(issue.path)) return redacted
  const length = leadingJsonValueLength(redacted)
  return length === 0 ? redacted : `"[redacted]"${redacted.slice(length)}`
}

/** Length of the leading JSON value (string, number, boolean, null, array or object) in a message. */
function leadingJsonValueLength(text: string): number {
  const first = text[0]
  if (first === '"') return quotedJsonLength(text)
  if (first === "{" || first === "[") return structuredJsonLength(text)
  return primitiveJsonLength(text)
}

function quotedJsonLength(text: string): number {
  for (let index = 1; index < text.length; index++) {
    const char = text[index]
    if (char === "\\") {
      index++
      continue
    }
    if (char === '"') return index + 1
  }
  return 0
}

interface StructuredScan {
  depth: number
  inString: boolean
  escaped: boolean
}

function stepString(scan: StructuredScan, char: string): void {
  if (scan.escaped) {
    scan.escaped = false
    return
  }
  if (char === "\\") {
    scan.escaped = true
    return
  }
  if (char === '"') scan.inString = false
}

function stepStructured(scan: StructuredScan, char: string): boolean {
  if (scan.inString) {
    stepString(scan, char)
    return false
  }
  if (char === '"') {
    scan.inString = true
    return false
  }
  if (char === "{" || char === "[") {
    scan.depth++
    return false
  }
  if (char === "}" || char === "]") {
    scan.depth--
    return scan.depth === 0
  }
  return false
}

function structuredJsonLength(text: string): number {
  const scan: StructuredScan = { depth: 0, inString: false, escaped: false }
  for (let index = 0; index < text.length; index++) {
    if (stepStructured(scan, text[index]!)) return index + 1
  }
  return 0
}

function primitiveJsonLength(text: string): number {
  const match = /^\S+/.exec(text)
  if (!match) return 0
  const candidate = match[0]
  try {
    const value = JSON.parse(candidate) as unknown
    return typeof value === "number" || typeof value === "boolean" || value === null ? candidate.length : 0
  } catch {
    return 0
  }
}

/** The config-table rendering of a value, with credential fields replaced by a marker. */
export function redactCredentialFields(at: string, value: unknown): string {
  return isCredentialPath(at)
    ? "[redacted]"
    : JSON.stringify(value, (key, item) => isCredentialPath(key) ? "[redacted]" : item)
}

const SENSITIVE_HEADER = /\b(authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token)\s*:\s*[^\r\n,;}]+/gi
const COOKIE_HEADER = /\b(cookie|set-cookie)\s*:\s*[^\r\n]*/gi
const BEARER = /\b(Bearer|Basic)\s+[\w.~+/=-]{4,}/gi
const URL_USERINFO = /(\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g
const SENSITIVE_QUERY = /([?&](?:token|access_token|refresh_token|id_token|api[_-]?key|apikey|key|secret|password|auth|authorization)=)[^&#\s]*/gi
const ABSOLUTE_URL = /\bhttps?:\/\/[^\s"'<>)]+/gi

/** Keeps the scheme, host and path of a remote URL while replacing embedded credentials and sensitive query values. */
export function redactUrlCredentials(url: string): string {
  return url
    .replace(URL_USERINFO, "$1[redacted]@")
    .replace(SENSITIVE_QUERY, "$1[redacted]")
}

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

const CREDENTIAL_WORDS = [
  "password", "passwd", "secret", "token", "api[\\s_-]?key", "authorization", "credential",
  "access[\\s_-]?token", "refresh[\\s_-]?token", "client[\\s_-]?secret", "private[\\s_-]?key",
].join("|")
const QUOTED_FIELD = new RegExp(`(${CREDENTIAL_WORDS})(["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*')`, "gi")
const BARE_FIELD = new RegExp(`(${CREDENTIAL_WORDS})(["']?\\s*[:=]\\s*)[^\\s,;}]+`, "gi")

/**
 * Free text safe to return in a discovery snapshot: resolved substitution values, credential-like
 * tokens, headers, query parameters, URLs and credential fields are replaced by a marker. Used for
 * host error text and configuration failures, where the original value must never cross the API.
 */
export function redactSensitiveText(text: string, substitutions: Iterable<string> = []): string {
  let redacted = redactSubstitutions(text, substitutions)
    .replace(SENSITIVE_HEADER, (_match, name: string) => `${name}: [redacted]`)
    .replace(COOKIE_HEADER, (_match, name: string) => `${name}: [redacted]`)
    .replace(BEARER, (_match, scheme: string) => `${scheme} [redacted]`)
    .replace(URL_USERINFO, "$1[redacted]@")
    .replace(SENSITIVE_QUERY, "$1[redacted]")
  for (const pattern of KNOWN_TOKEN_PATTERNS) redacted = redacted.replace(pattern, "[redacted]")
  redacted = redacted.replace(QUOTED_FIELD, "$1$2[redacted]").replace(BARE_FIELD, "$1$2[redacted]")
  return redacted.replace(ABSOLUTE_URL, "[redacted-url]")
}

/**
 * A copy of a configured value with credentials and resolved substitutions redacted, recursively.
 * Non-string leaves are kept as they are so the help can still render them.
 */
export function redactConfiguredValue(value: unknown, at: string, substitutions: Iterable<string>): unknown {
  if (isCredentialPath(at)) return "[redacted]"
  if (typeof value === "string") return redactSubstitutions(value, substitutions)
  if (Array.isArray(value)) return value.map((item, index) => redactConfiguredValue(item, `${at}.${index}`, substitutions))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactConfiguredValue(item, at ? `${at}.${key}` : key, substitutions)]))
  }
  return value
}
