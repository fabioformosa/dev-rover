/**
 * The product's redaction rules for values that come from configuration. The runtime applies them
 * to model-facing reports; the Desktop composer applies the same rules to the help it shows.
 */

/** Replaces every resolved substitution value, and its JSON-escaped form, in a report. */
export function redactSubstitutions(report: string, values: Iterable<string>): string {
  const secrets = [...values]
  if (secrets.length === 0) return report
  const escaped = secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
  const pattern = escaped.sort((a, b) => b.length - a.length).map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  return report.replace(new RegExp(pattern, "g"), "[redacted]")
}

const CREDENTIAL_FIELD = /(?:^|[._-])(?:password|token|secret|api[_-]?key|authorization|credential)s?(?:$|\.)/i

/** True when a dotted configuration path names a credential. */
function isCredentialField(at: string): boolean {
  return CREDENTIAL_FIELD.test(at)
}

/** The config-table rendering of a value, with credential fields replaced by a marker. */
export function redactCredentialFields(at: string, value: unknown): string {
  if (isCredentialField(at)) return "[redacted]"
  return JSON.stringify(value, (key, item) => /^(?:password|token|secret|api[_-]?key|authorization|credential)s?$/i.test(key) ? "[redacted]" : item)
}

/**
 * A copy of a configured value with credentials and resolved substitutions redacted, recursively.
 * Non-string leaves are kept as they are so the help can still render them.
 */
export function redactConfiguredValue(value: unknown, at: string, substitutions: Iterable<string>): unknown {
  if (isCredentialField(at)) return "[redacted]"
  if (typeof value === "string") return redactSubstitutions(value, substitutions)
  if (Array.isArray(value)) return value.map((item, index) => redactConfiguredValue(item, `${at}.${index}`, substitutions))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactConfiguredValue(item, at ? `${at}.${key}` : key, substitutions)]))
  }
  return value
}
