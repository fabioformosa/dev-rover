import jsonata from "jsonata"

/**
 * One call of an operation: an MCP tool or a command, with its arguments written as templates.
 *
 * Templates, in any string of `args`, `run` and `stdin`:
 * - `{name}` or `{a.b}`: a value of the scope; alone in the string it keeps its type;
 * - `{= expression }`: a JSONata expression over the scope (also bound as `$name`), alone in the string.
 */
export interface Step {
  /** mcp: the tool of the server. */
  tool?: string
  /** Optional pagination of a step whose answer has a paginated shape. */
  pagination?: Pagination
  /** command: the command line. Values interpolated into it must be plain words: anything else goes through stdin. */
  run?: string
  args?: Record<string, unknown>
  /** command: text written on stdin; by default the scope as JSON. */
  stdin?: string
  /** Seconds; command only. */
  timeout?: number
  /** Name under which the result joins the scope of the next steps. */
  as?: string
  /** When this step fails: what the failure means, carried by the error instead of a bare cause. */
  onError?: string
  /** JSONata on the result: the part to keep. An array is mapped item by item. */
  select?: string
  /** JSONata per field, on the selected value (or on each item). */
  map?: Record<string, string>
}

/**
 * Repeats a call until the paginated answer is exhausted, flattening every page before `select`
 * and `map`. Each field is a dot path: `items`, `offset`, `total` and `last` read the answer,
 * `arg` names where the next page's start offset is written in the request arguments.
 */
export interface Pagination {
  items: string
  offset: string
  total: string
  last: string
  arg: string
}

export type Operation = Step | { steps: Step[]; select?: string; map?: Record<string, string> }

/** Runs one step for an adapter: calls the tool or the command and returns its result, JSON already parsed. */
export interface Invoker {
  invoke(step: Step, call: { args: unknown; stdin?: string; cwd?: string; scope: Record<string, unknown> }): Promise<unknown>
}

export class OperationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OperationError"
  }
}

/** Runs an operation's steps in order and returns the shaped result of the last one. */
export async function runOperation(name: string, operation: Operation, scope: Record<string, unknown>, invoker: Invoker, cwd?: string): Promise<unknown> {
  const steps = "steps" in operation ? operation.steps : [operation]
  const local = { ...scope }
  let result: unknown
  for (const [index, step] of steps.entries()) {
    try {
      result = await invokeStep(step, local, invoker, cwd)
    } catch (error) {
      const where = steps.length > 1 ? ` (step ${index + 1})` : ""
      // A step that says what its failure means replaces the bare cause: the earlier steps already ran.
      const meaning = step.onError ? `${step.onError}: ` : ""
      throw new OperationError(`operation "${name}"${where}: ${meaning}${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return "steps" in operation ? shape(result, operation, local) : result
}

async function invokeStep(step: Step, scope: Record<string, unknown>, invoker: Invoker, cwd?: string): Promise<unknown> {
  const args = await expand(step.args ?? {}, scope) as Record<string, unknown>
  const stdin = step.stdin !== undefined ? String(await expand(step.stdin, scope)) : undefined
  const call = async (callArgs: unknown) =>
    parseJson(await invoker.invoke(step, { args: callArgs, ...(stdin !== undefined ? { stdin } : {}), ...(cwd ? { cwd } : {}), scope }))
  const raw = step.pagination ? await paginate(step.pagination, args, call) : await call(args)
  const result = await shape(raw, step, scope)
  if (step.as) scope[step.as] = raw
  return result
}

interface Page {
  values: unknown[]
  offset: number
  last: boolean
  total?: number
}

/** Walks every page of a paginated answer; a non-paginated answer passes through unchanged. */
async function paginate(pagination: Pagination, args: Record<string, unknown>, call: (args: unknown) => Promise<unknown>): Promise<unknown> {
  validatePagination(pagination)
  const collected: unknown[] = []
  let currentArgs = args
  let previousOffset: number | undefined
  let page = 0
  for (;;) {
    const answer = await call(currentArgs)
    if (!hasPath(answer, pagination.items)) {
      if (page === 0) return answer
      throw new OperationError(`pagination items at "${pagination.items}" missing on page ${page + 1}`)
    }
    const current = readPage(answer, pagination)
    if (previousOffset !== undefined && current.offset <= previousOffset) {
      throw new OperationError(`pagination startAt did not advance: got ${current.offset} after ${previousOffset}`)
    }
    previousOffset = current.offset
    collected.push(...current.values)
    page++
    if (lastPage(current)) return collected
    currentArgs = withPath(currentArgs, pagination.arg, current.offset + current.values.length)
  }
}

function validatePagination(pagination: Pagination): void {
  for (const key of ["items", "offset", "total", "last", "arg"] as const) {
    const value = pagination[key]
    if (typeof value !== "string" || value.trim() === "") throw new OperationError(`pagination.${key} must be a non-empty path`)
  }
}

function readPage(answer: unknown, pagination: Pagination): Page {
  const values = getPath(answer, pagination.items)
  if (!Array.isArray(values)) throw new OperationError(`pagination items at "${pagination.items}" must be a list`)
  const offset = getPath(answer, pagination.offset)
  if (typeof offset !== "number" || !Number.isFinite(offset)) {
    throw new OperationError(`pagination startAt at "${pagination.offset}" must be a number`)
  }
  const total = getPath(answer, pagination.total)
  return {
    values,
    offset,
    last: getPath(answer, pagination.last) === true,
    ...(typeof total === "number" && Number.isFinite(total) ? { total } : {}),
  }
}

function lastPage(page: Page): boolean {
  if (page.values.length === 0 || page.last) return true
  return page.total !== undefined && page.offset + page.values.length >= page.total
}

function getPath(value: unknown, path: string): unknown {
  let current = value
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function hasPath(value: unknown, path: string): boolean {
  let current = value
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return false
    if (!Object.prototype.hasOwnProperty.call(current, part)) return false
    current = (current as Record<string, unknown>)[part]
  }
  return true
}

function withPath(root: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split(".")
  const copy: Record<string, unknown> = { ...root }
  let target = copy
  for (const part of parts.slice(0, -1)) {
    const existing = target[part]
    const next = existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {}
    target[part] = next
    target = next
  }
  target[parts.at(-1)!] = value
  return copy
}

async function shape(value: unknown, spec: { select?: string; map?: Record<string, string> }, scope: Record<string, unknown>): Promise<unknown> {
  const selected = spec.select ? await evaluate(spec.select, value, scope) : value
  if (!spec.map) return selected
  const map = spec.map
  const one = async (item: unknown) => {
    const entries = await Promise.all(Object.entries(map).map(async ([field, expression]) => [field, await evaluate(expression, item, scope)] as const))
    return Object.fromEntries(entries.filter(([, fieldValue]) => fieldValue !== undefined))
  }
  return Array.isArray(selected) ? Promise.all(selected.map(one)) : one(selected)
}

const EXPRESSION = /^\{=([\s\S]*)\}$/
const WHOLE = /^\{([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\}$/
const PART = /\{([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\}/g

/** Fills the templates of a value with the scope. */
export async function expand(value: unknown, scope: Record<string, unknown>): Promise<unknown> {
  if (typeof value === "string") {
    const expression = EXPRESSION.exec(value)
    if (expression) return evaluate(expression[1]!, scope, scope)
    const whole = WHOLE.exec(value)
    if (whole) return lookup(scope, whole[1]!)
    return value.replace(PART, (_, path: string) => {
      const found = lookup(scope, path)
      if (found === undefined || found === null) return ""
      if (typeof found === "string" || typeof found === "number" || typeof found === "boolean" || typeof found === "bigint") return String(found)
      return typeof found === "object" ? JSON.stringify(found) : ""
    })
  }
  if (Array.isArray(value)) return Promise.all(value.map((item) => expand(item, scope)))
  if (value && typeof value === "object") {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await expand(item, scope)] as const))
    return Object.fromEntries(entries.filter(([, expanded]) => expanded !== undefined))
  }
  return value
}

export function lookup(scope: unknown, path: string): unknown {
  let current: unknown = scope
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

const compiled = new Map<string, ReturnType<typeof jsonata>>()

/** A JSONata expression on `input`; every scope entry is also bound as `$name`. */
export async function evaluate(expression: string, input: unknown, scope: Record<string, unknown>): Promise<unknown> {
  let compiledExpression = compiled.get(expression)
  if (!compiledExpression) {
    try {
      compiledExpression = jsonata(expression)
    } catch (error) {
      throw new OperationError(`invalid expression ${JSON.stringify(expression)}: ${(error as { message?: string }).message ?? String(error)}`)
    }
    compiled.set(expression, compiledExpression)
  }
  const result = await compiledExpression.evaluate(input, scope)
  // JSONata marks its sequences; a plain copy is what the rest of dev-rover expects.
  return result === undefined ? undefined : JSON.parse(JSON.stringify(result))
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  const text = value.trim()
  if (!text.startsWith("{") && !text.startsWith("[")) return value
  try {
    return JSON.parse(text)
  } catch {
    return value
  }
}

/** One tool answer as an adapter reads it: a JSON payload parsed, any other text unchanged. */
export function parseAnswer(value: unknown): unknown {
  return parseJson(value)
}
