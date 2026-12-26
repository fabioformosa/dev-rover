import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser"
import type { ConfigIssue } from "./errors.ts"

export interface ReadContext {
  env: Record<string, string | undefined>
  issues: ConfigIssue[]
  warnings: string[]
  onSubstitution?: (value: string) => void
  /** Redacts resolved substitution values before validation quotes and truncates them. */
  redact?: (text: string) => string
}

export interface ReadLayerOptions {
  /** When set, `${file:...}` references may only resolve to files inside this directory. */
  fileRoot?: string
}

/** Reads a JSONC config file. Returns undefined when the file does not exist. */
export function readLayer(file: string, label: string, context: ReadContext, contents?: string, options?: ReadLayerOptions): Record<string, unknown> | undefined {
  if (contents === undefined && !existsSync(file)) return undefined
  let text = contents
  if (text === undefined) {
    try {
      text = readFileSync(file, "utf8")
    } catch (error) {
      context.issues.push({ source: label, message: `cannot read the file: ${error instanceof Error ? error.message : String(error)}` })
      return undefined
    }
  }
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    for (const error of errors) {
      context.issues.push({ source: label, message: `invalid JSONC (${printParseErrorCode(error.error)} at offset ${error.offset})` })
    }
    return undefined
  }
  if (!isPlainObject(value)) {
    context.issues.push({ source: label, message: "the file must contain a JSON object" })
    return undefined
  }
  return substitute(value, path.dirname(file), label, context, options?.fileRoot) as Record<string, unknown>
}

const VARIABLE = /\{(env|file):([^}]+)\}/g

function substitute(value: unknown, baseDir: string, label: string, context: ReadContext, fileRoot?: string): unknown {
  if (typeof value === "string") {
    return value.replace(VARIABLE, (_, kind: string, name: string) => {
      if (kind === "env") {
        const resolved = context.env[name]
        if (resolved === undefined) context.warnings.push(`${label}: environment variable ${name} is not set`)
        else context.onSubstitution?.(resolved)
        return resolved ?? ""
      }
      const file = resolvePath(name, baseDir)
      if (fileRoot !== undefined && !isInside(fileRoot, file)) {
        context.warnings.push(`${label}: file ${name} is outside the worktree and was not read`)
        return ""
      }
      if (!existsSync(file)) {
        context.warnings.push(`${label}: file ${name} does not exist`)
        return ""
      }
      if (fileRoot !== undefined && escapesRoot(fileRoot, file)) {
        context.warnings.push(`${label}: file ${name} is outside the worktree and was not read`)
        return ""
      }
      const resolved = readFileSync(file, "utf8").trimEnd()
      context.onSubstitution?.(resolved)
      return resolved
    })
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, baseDir, label, context, fileRoot))
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, baseDir, label, context, fileRoot)]))
  }
  return value
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/** True when an existing file under the root resolves through a symlink to a target outside it. */
function escapesRoot(root: string, file: string): boolean {
  try {
    return !isInside(realpathSync(root), realpathSync(file))
  } catch {
    return false
  }
}

function resolvePath(name: string, baseDir: string): string {
  if (name.startsWith("~/")) return path.join(homedir(), name.slice(2))
  return path.resolve(baseDir, name)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
