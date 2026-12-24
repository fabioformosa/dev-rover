import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { tempDir } from "../support/temp.ts"

/** Creates a directory with a `.git` entry and, when given, a `.dev-rover/config.jsonc` file. */
export function makeGitRepo(directory: string, configContent?: string): void {
  mkdirSync(path.join(directory, ".git"), { recursive: true })
  if (configContent !== undefined) {
    mkdirSync(path.join(directory, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), configContent)
  }
}

/** Directory link that works without administrator rights on Windows (junction). */
export function makeDirLink(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
}

export interface WorkspaceFixture {
  readonly root: string
  readonly home: string
  readonly xdg: string
  readonly work: string
  readonly env: Record<string, string>
  readonly registryPath: string
}

/** Temporary home, XDG config base and a `~/dev` workspace folder. */
export function makeWorkspace(): WorkspaceFixture {
  const root = tempDir("dev-rover-projects-")
  const home = path.join(root, "home")
  const xdg = path.join(root, "xdg")
  const work = path.join(home, "dev")
  mkdirSync(work, { recursive: true })
  return {
    root,
    home,
    xdg,
    work,
    env: { XDG_CONFIG_HOME: xdg },
    registryPath: path.join(xdg, "dev-rover", "projects.json"),
  }
}
