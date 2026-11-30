/** A configuration path or object key that names a credential: its value is never shown, only "[redacted]". */
export function isCredentialPath(at: string): boolean {
  return /(?:^|[._-])(?:password|token|secret|api[_-]?key|authorization|credential)s?(?:$|\.)/i.test(at)
}

/** Replaces every resolved substitution value, and its JSON-escaped form, in a report. */
export function redactSubstitutions(report: string, values: Iterable<string>): string {
  const secrets = [...values]
  if (secrets.length === 0) return report
  const escaped = secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
  const pattern = escaped.toSorted((a, b) => b.length - a.length).map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)).join("|")
  return report.replace(new RegExp(pattern, "g"), "[redacted]")
}

/** The config-table rendering of a value, with credential fields replaced by a marker. */
export function redactCredentialFields(at: string, value: unknown): string {
  return isCredentialPath(at)
    ? "[redacted]"
    : JSON.stringify(value, (key, item) => isCredentialPath(key) ? "[redacted]" : item)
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
