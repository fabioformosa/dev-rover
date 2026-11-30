import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import type { CheckConfig } from "../config/index.ts"
import { normalizeCommand } from "../engine/ledger.ts"
import { exec } from "./exec.ts"

/** The pre-push hook of a repository: the file git runs, and the commands it holds. */
export interface PrePushHook {
  /** Relative to the repository when inside it. */
  file: string
  commands: string[]
}

/**
 * The pre-push hook git runs for this repository, if any: `core.hooksPath` first, then the hooks
 * of the git directory (shared by its worktrees). Husky's shim in `.husky/_` is followed to the
 * hook the team writes, `.husky/pre-push`.
 */
export async function prePushHook(dir: string): Promise<PrePushHook | undefined> {
  const git = async (...args: string[]) => {
    const result = await exec("git", args, { cwd: dir, timeout: 30_000 })
    return result.code === 0 ? result.stdout.trim() : undefined
  }
  const top = (await git("rev-parse", "--show-toplevel")) ?? dir
  const hooksPath = await git("config", "--get", "core.hooksPath")
  let file = hooksPath
    ? path.resolve(top, hooksPath, "pre-push")
    : path.resolve(dir, (await git("rev-parse", "--git-path", "hooks/pre-push")) ?? path.join(".git", "hooks", "pre-push"))
  if (!existsSync(file)) return undefined
  const husky = path.join(top, ".husky", "pre-push")
  if (path.basename(path.dirname(file)) === "_" && path.basename(path.dirname(path.dirname(file))) === ".husky" && existsSync(husky)) file = husky
  const real = (p: string) => {
    try {
      return realpathSync.native(p)
    } catch {
      return p
    }
  }
  const relative = path.relative(real(top), real(file))
  return { file: relative.startsWith("..") || path.isAbsolute(relative) ? file : relative.split(path.sep).join("/"), commands: hookCommands(readFileSync(file, "utf8")) }
}

/** The commands of a shell hook, without comments, loaders, shell plumbing or control flow. */
export function hookCommands(script: string): string[] {
  const plumbing = [
    /^(?:\.\s|source\s|set\s|export\s|[A-Za-z_]\w*=)/,
    /^(?:exit|if|then|else|elif|fi|do|done|esac|case|echo|printf)\b/,
    /^(?:[{}()]|;;)/,
  ]
  return script.split(/\r?\n/)
    .flatMap((line) => line.split(/&&|\|\||;/))
    .map((part) => part.trim())
    .filter((line) => line && !line.startsWith("#") && !plumbing.some((pattern) => pattern.test(line)))
}

/** How the hook's commands and the checks of the gate overlap. */
export interface HookOverlap {
  /** Hook commands that are also checks: they run twice before every push. */
  repeated: Array<{ command: string; check: string }>
  /** Hook commands no check runs: dev-rover does not cover them before the push. */
  hookOnly: string[]
}

export function compareHook(hook: PrePushHook, checks: CheckConfig[]): HookOverlap {
  const repeated: HookOverlap["repeated"] = []
  const hookOnly: string[] = []
  for (const command of hook.commands) {
    const check = checks.find((c) => normalizeCommand(c.run) === normalizeCommand(command))
    if (check) repeated.push({ command, check: check.id })
    else hookOnly.push(command)
  }
  return { repeated, hookOnly }
}

/** One line for the doctor and the launch confirmation; undefined when the hook repeats no check. */
export function describeOverlap(label: string, hook: PrePushHook, overlap: HookOverlap): string | undefined {
  if (overlap.repeated.length === 0) return undefined
  const repeated = overlap.repeated.map((r) => `\`${r.command}\` (check ${r.check})`).join(", ")
  const hookOnly = overlap.hookOnly.map((command) => `\`${command}\``).join(", ")
  const only = hookOnly ? ` Only in the hook, not covered by dev-rover's checks: ${hookOnly}.` : ""
  return `The pre-push hook of ${label} (${hook.file}) repeats ${repeated}: it runs again at every push, after dev-rover's checks. dev-rover never bypasses the hook.${only}`
}
