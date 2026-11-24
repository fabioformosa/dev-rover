import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export function git(cwd: string, ...args: string[]): string {
  return runGit(cwd, args)
}

function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

/** A bare origin with one commit on main, and a clone of it: the project. */
export function gitFixture(name = "repo", options: { root?: string; env?: NodeJS.ProcessEnv } = {}) {
  const root = options.root ?? mkdtempSync(path.join(tmpdir(), "dev-rover-git-"))
  const git = (cwd: string, ...args: string[]) => runGit(cwd, args, options.env)
  const origin = path.join(root, `${name}.git`)
  mkdirSync(origin)
  git(origin, "init", "--quiet", "--bare", "--initial-branch=main")
  const clone = (folder: string) => {
    const dir = path.join(root, folder)
    git(root, "clone", "--quiet", origin, dir)
    git(dir, "config", "user.name", "dev-rover test")
    git(dir, "config", "user.email", "test@dev-rover.dev")
    git(dir, "config", "core.autocrlf", "false")
    return dir
  }
  const project = clone(name)
  writeFileSync(path.join(project, "README.md"), "# fixture\n")
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "init")
  git(project, "push", "--quiet", "origin", "HEAD:main")
  git(project, "remote", "set-head", "origin", "main")
  /** Another developer pushing to main. */
  const pushToMain = (file: string, content: string) => {
    const other = clone(`other-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    writeFileSync(path.join(other, file), content)
    git(other, "add", ".")
    git(other, "commit", "--quiet", "-m", `change ${file}`)
    git(other, "push", "--quiet", "origin", "HEAD:main")
    return git(other, "rev-parse", "HEAD")
  }
  const remoteMain = () => git(origin, "rev-parse", "main")
  return { root, origin, project, clone, pushToMain, remoteMain, git }
}

export function commitFile(dir: string, file: string, content: string, message = `edit ${file}`): string {
  writeFileSync(path.join(dir, file), content)
  git(dir, "add", ".")
  git(dir, "commit", "--quiet", "-m", message)
  return git(dir, "rev-parse", "HEAD")
}
