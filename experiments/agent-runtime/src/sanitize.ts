import { homedir, hostname, userInfo } from "node:os"

/** Shapes of common credentials, for the ones the driver did not declare. */
const CREDENTIALS = [
  /\b(?:sk|pk|rk)-[\w-]{16,}/g,
  /\bgh[pousr]_\w{20,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bglpat-[\w-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[\w-]{30,}/g,
  /\bxox[abprs]-[\w-]{10,}/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /\bBearer\s+[\w.~+/=-]{8,}/gi,
]

/** Accounts too generic to identify anybody, and too common as words to replace. */
const GENERIC_NAMES = new Set(["root", "user", "admin", "runner", "node", "localhost", "ubuntu"])

export interface Sanitizer {
  text(value: string): string
  /** Every string inside a JSON value, keys included. */
  value<T>(value: T): T
}

/** Removes credentials and what identifies the machine or its user. */
export function sanitizer(secrets: readonly string[] = [], fixtureRoot?: string): Sanitizer {
  const replacements: Array<[RegExp, string]> = [
    ...secrets.filter(Boolean).map((secret): [RegExp, string] => [new RegExp(escape(secret), "g"), "<secret>"]),
    ...CREDENTIALS.map((pattern): [RegExp, string] => [pattern, "<secret>"]),
    ...(fixtureRoot ? [[pathPattern(fixtureRoot), "<fixture>"] as [RegExp, string]] : []),
    [pathPattern(homedir()), "<home>"],
    // The 8.3 alias of a Windows home, as in C:\Users\SOMEON~1.
    [/(?:[a-z]:|\/[a-z])(?:\\+|\/)Users(?:\\+|\/)[^\\/\s"~]{1,6}~\d/gi, "<home>"],
    ...[[userInfo().username, "<user>"], [hostname(), "<host>"]].flatMap(([name, label]): Array<[RegExp, string]> =>
      name!.length < 4 || GENERIC_NAMES.has(name!.toLowerCase()) ? [] : [[new RegExp(`(?<![A-Za-z0-9])${escape(name!)}(?![A-Za-z0-9])`, "gi"), label!]]),
  ]
  const text = (value: string) => replacements.reduce((result, [pattern, label]) => result.replace(pattern, label), value)
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") return text(value)
    if (Array.isArray(value)) return value.map(visit)
    if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), visit(item)]))
    return value
  }
  return { text, value: <T>(value: T) => visit(value) as T }
}

/** A path as tools print it: either separator, single or escaped, any case and the Git Bash drive on Windows. */
function pathPattern(directory: string): RegExp {
  const body = directory.split(/[\\/]/).map((part) => (/^[a-z]:$/i.test(part) ? `(?:${part}|/${part[0]})` : escape(part))).join(String.raw`(?:\\+|/)`)
  return new RegExp(body, process.platform === "win32" ? "gi" : "g")
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}
