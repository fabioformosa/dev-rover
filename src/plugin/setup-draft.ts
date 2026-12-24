import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { applyEdits, modify, parse } from "jsonc-parser"
import { type LoadOptions, type ResolvedConfig } from "../config/index.ts"
import { resolveEffectiveConfig } from "../application/config-provenance.ts"
import { configSourceLabel } from "../config/load.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { getPath } from "../config/merge.ts"
import { CONFIG_SCHEMA, ignoreLocalConfig, LOCAL_CONFIG_IGNORE, projectConfigText, projectScaffold } from "./init.ts"

function read(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

export class SetupDraft {
  readonly dir: string
  readonly userFile: string
  readonly fresh: boolean
  readonly userExists: boolean
  private readonly projectFile: string
  readonly projectSource: string
  private readonly ignoreFile: string
  private readonly localFile: string
  private readonly repoFile: string
  private readonly onSubstitution: NonNullable<LoadOptions["onSubstitution"]>
  private readonly original: Map<string, string | undefined>
  private readonly contents = new Map<string, string>()

  private constructor(dir: string, userFile: string, onSubstitution: NonNullable<LoadOptions["onSubstitution"]>) {
    this.dir = dir
    this.userFile = userFile
    this.onSubstitution = onSubstitution
    this.projectFile = path.join(dir, ".dev-rover", "config.jsonc")
    this.projectSource = configSourceLabel(this.projectFile, dir)
    this.ignoreFile = path.join(dir, ".gitignore")
    this.localFile = path.join(dir, ".dev-rover", "config.local.jsonc")
    this.repoFile = path.join(dir, ".dev-rover", "repo.jsonc")
    this.original = new Map([this.projectFile, userFile, this.ignoreFile, this.localFile, this.repoFile].map((file) => [file, read(file)]))
    this.fresh = this.original.get(this.projectFile) === undefined
    this.userExists = this.original.get(userFile) !== undefined
  }

  static open(dir: string, userFile: string, onSubstitution: NonNullable<LoadOptions["onSubstitution"]>) {
    const draft = new SetupDraft(dir, userFile, onSubstitution)
    if (draft.fresh) draft.contents.set(draft.projectFile, projectConfigText(projectScaffold(dir)))
    const ignored = draft.original.get(draft.ignoreFile) ?? ""
    const updated = ignoreLocalConfig(ignored)
    if (updated !== ignored) draft.contents.set(draft.ignoreFile, updated)
    return draft
  }

  get options() {
    return { userConfigPath: this.userFile, onSubstitution: this.onSubstitution, fileContents: this.contents }
  }

  resolve(): ResolvedConfig {
    return resolveEffectiveConfig({ projectDir: this.dir, repoDir: this.dir, ...this.options })
  }

  /** A higher layer is not editable here. Never copy its effective value into a lower file. */
  override(view: ResolvedConfig, key: string, scope: "project" | "user"): string | undefined {
    const source = view.sources[key]
    const user = configSourceLabel(this.userFile, this.dir)
    if (source && source !== "default" && source !== user && (scope === "user" || source !== this.projectSource)) return source
    // A null in a higher layer removes the value and therefore has no effective source.
    const files = [this.repoFile, this.localFile, ...(scope === "user" ? [this.projectFile] : [])]
    for (const file of files) {
      const text = this.contents.get(file) ?? this.original.get(file)
      if (text === undefined) continue
      let node: unknown = parse(text, [], { allowTrailingComma: true })
      for (const part of key.split(".")) {
        node = isPlainObject(node) ? node[part] : undefined
        if (node === null) return configSourceLabel(file, this.dir)
      }
    }
    return undefined
  }

  set(key: string, value: unknown, scope: "project" | "user" = "project") {
    const file = scope === "project" ? this.projectFile : this.userFile
    const text = this.contents.get(file) ?? this.original.get(file) ?? `{\n  "$schema": "${CONFIG_SCHEMA}"\n}\n`
    const input = parse(text, [], { allowTrailingComma: true })
    if (isDeepStrictEqual(getPath(input, key), value)) return
    this.contents.set(file, applyEdits(text, modify(text, key.split("."), value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" },
    })))
  }

  checkpoint(): () => void {
    const snapshot = new Map(this.contents)
    return () => {
      this.contents.clear()
      for (const entry of snapshot) this.contents.set(...entry)
    }
  }

  summary(render: (key: string, value: unknown) => string): string[] {
    return this.changes().flatMap(([file, text]) => {
      const old = this.original.get(file)
      const heading = `${old === undefined ? "Create" : "Update"} ${configSourceLabel(file, this.dir)}`
      if (file === this.ignoreFile) return [heading, `  + ${LOCAL_CONFIG_IGNORE}`]
      const parseConfig = (value: string) => parse(value, [], { allowTrailingComma: true }) as Record<string, unknown>
      return [heading, ...diff(old === undefined ? {} : parseConfig(old), parseConfig(text), render)]
    })
  }

  save(): string[] {
    const edits = this.changes()
    // Refuse a stale preview instead of replacing edits made while the wizard was open.
    for (const [file, before] of this.original) {
      if (read(file) !== before) throw new Error(`${file} changed during setup. Nothing was written; reopen /dev-rover setup.`)
    }
    for (const [file, text] of edits) {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, text, { flag: this.original.get(file) === undefined ? "wx" : "w" })
    }
    return edits.map(([file]) => configSourceLabel(file, this.dir))
  }

  private changes() {
    return [...this.contents].filter(([file, text]) => text !== this.original.get(file))
  }
}

function diff(old: Record<string, unknown>, next: Record<string, unknown>, render: (key: string, value: unknown) => string, parent = ""): string[] {
  return [...new Set([...Object.keys(old), ...Object.keys(next)])].flatMap((key) => {
    if (key === "$schema" || isDeepStrictEqual(old[key], next[key])) return []
    const at = parent ? `${parent}.${key}` : key
    if (!Object.hasOwn(next, key)) return [`  − ${at}`]
    const value = next[key]
    if (object(value) && (old[key] === undefined || object(old[key]))) return diff((old[key] ?? {}) as Record<string, unknown>, value, render, at)
    return [`  + ${at}: ${render(at, value)}`]
  })
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
