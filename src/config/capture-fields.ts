import { isPlainObject } from "./jsonc.ts"

/**
 * A capture field a tracker preset declares: the field `/dev-rover capture` asks in a native form
 * before the approval, the key under which the answer joins the scope of `create`, and the
 * `default` every other creation (explore, containers) uses when it names no value.
 */
export interface CaptureField {
  key: string
  prompt: string
  required: boolean
  /** The answer used when the form is not shown, or when its answer is left empty. */
  default?: string
  /** A closed list of answers; absent means free text. */
  values?: string[]
  /** The regular expression the answer must match. */
  pattern?: string
}

/** Option key of the tracker capture fields in tracker.options. */
export const CAPTURE_OPTION_KEY = "capture"

/** Keys the engine builds itself: an answer may not overwrite them. */
export const RESERVED_CAPTURE_KEYS = ["title", "description", "type", "options"] as const
const PROPERTIES = ["key", "prompt", "required", "default", "values", "pattern"]
const KEY = /^[a-z][a-z0-9_]*$/

/**
 * The capture fields of a tracker's resolved options (`capture.fields`), validated. The project
 * config replaces the preset's array, it does not merge with it. Every problem names the field.
 */
export function captureFields(options: Record<string, unknown>, adapter: string): CaptureField[] {
  const capture = options[CAPTURE_OPTION_KEY]
  if (capture === undefined) return []
  const at = `tracker adapter "${adapter}"`
  if (!isPlainObject(capture)) throw new Error(`${at}: options.capture must be an object`)
  const list = capture.fields
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error(`${at}: options.capture.fields must be a list`)
  const seen = new Set<string>()
  return list.map((value, index) => captureField(at, value, index, seen))
}

/** One declared field, validated: its key is unique, and its prompt, values and pattern hold. */
function captureField(at: string, value: unknown, index: number, seen: Set<string>): CaptureField {
  if (!isPlainObject(value)) throw new Error(`${at}: capture field ${index + 1} must be an object`)
  const rawKey = value.key
  const name = typeof rawKey === "string" && rawKey ? `capture field "${rawKey}"` : `capture field ${index + 1}`
  const fail = (why: string): never => {
    throw new Error(`${at}: ${name} ${why}`)
  }
  for (const property of Object.keys(value)) {
    if (!PROPERTIES.includes(property)) fail(`has an unknown property "${property}" (allowed: ${PROPERTIES.join(", ")})`)
  }
  if (typeof rawKey !== "string" || !KEY.test(rawKey)) fail("needs a lowercase identifier as key")
  const key = rawKey as string
  if ((RESERVED_CAPTURE_KEYS as readonly string[]).includes(key)) fail(`is reserved: the engine writes ${key} itself`)
  if (seen.has(key)) fail("repeats another field")
  seen.add(key)
  if (typeof value.prompt !== "string" || !value.prompt.trim()) fail("needs a non-empty prompt")
  if (value.required !== undefined && typeof value.required !== "boolean") fail("has a required that is not a boolean")
  const values = valuesOf(value, fail)
  const pattern = patternOf(value, fail)
  const fallback = defaultOf(value, values, pattern, fail)
  return {
    key,
    prompt: value.prompt as string,
    required: value.required === true,
    ...(fallback !== undefined ? { default: fallback } : {}),
    ...(values ? { values } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
  }
}

/** The answer a field falls back to, when it declares one: already accepted by its values and pattern. */
function defaultOf(value: Record<string, unknown>, values: string[] | undefined, pattern: string | undefined, fail: (why: string) => never): string | undefined {
  if (value.default === undefined) return undefined
  if (typeof value.default !== "string") fail("has a default that is not a string")
  const fallback = (value.default as string).trim()
  if (!fallback) fail("has an empty default")
  if (values && !values.includes(fallback)) fail(`has a default that is not one of: ${values.join(", ")}`)
  if (pattern && !new RegExp(pattern).test(fallback)) fail(`has a default that does not match the expected format (${pattern})`)
  return fallback
}

/** The closed list of answers, when the field declares one: non-empty, of strings, without repeats. */
function valuesOf(value: Record<string, unknown>, fail: (why: string) => never): string[] | undefined {
  if (value.values === undefined) return undefined
  if (!Array.isArray(value.values) || value.values.length === 0) fail("needs a non-empty values list")
  for (const item of value.values as unknown[]) {
    if (typeof item !== "string") fail("has a value that is not a string")
  }
  const items = value.values as string[]
  const repeated = items.find((item, position) => items.indexOf(item) !== position)
  if (repeated !== undefined) fail(`repeats the value "${repeated}"`)
  return [...items]
}

/** The answer's regular expression, when the field declares one: a string that compiles. */
function patternOf(value: Record<string, unknown>, fail: (why: string) => never): string | undefined {
  if (value.pattern === undefined) return undefined
  if (typeof value.pattern !== "string") fail("has a pattern that is not a string")
  try {
    new RegExp(value.pattern as string)
  } catch {
    fail("has a pattern that is not a valid regular expression")
  }
  return value.pattern as string
}
