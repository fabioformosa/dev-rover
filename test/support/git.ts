import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { resolveExecutable } from "../../src/adapters/exec.ts"
import { tempDir } from "./temp.ts"

const gitExecutable = resolveExecutable("git")

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitExecutable, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

function identity(dir: string): void {
  // Written into the clone's config instead of three `git config` forks per fixture: the same file
  // `retarget()` rewrites, about 450 ms less for each fixture the suite builds.
  const config = path.join(dir, ".git", "config")
  let text = readFileSync(config, "utf8")
  if (!text.includes("\n\tname = dev-rover test")) text += `\n[user]\n\tname = dev-rover test\n\temail = test@dev-rover.dev\n`
  if (!text.includes("\n\tautocrlf = false")) text += `\n[core]\n\tautocrlf = false\n`
  writeFileSync(config, text)
}

/**
 * One bare origin with one commit on main, and a clone of it: built once per test process, then
 * copied per fixture. The repository is 26 KB, so a copy costs milliseconds where `git init` plus
 * two `git clone` cost seconds on Windows.
 */
let seed: { root: string; origin: string; project: string } | undefined

function seeded(): { root: string; origin: string; project: string } {
  if (seed) return seed
  const root = tempDir("dev-rover-seed-")
  const origin = path.join(root, "origin.git")
  mkdirSync(origin)
  git(origin, "init", "--quiet", "--bare", "--initial-branch=main")
  const project = path.join(root, "repo")
  git(root, "clone", "--quiet", origin, project)
  identity(project)
  writeFileSync(path.join(project, "README.md"), "# fixture\n")
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "init")
  git(project, "push", "--quiet", "origin", "HEAD:main")
  git(project, "remote", "set-head", "origin", "main")
  seed = { root, origin, project }
  return seed
}

/**
 * A bare origin with one commit on main, and a clone of it: the project.
 *
 * `root`, `origin` and `project` are what a test asserts on; `clone` is a second machine; `pushToMain`
 * is another developer pushing to main. The "other developer" clone is persistent and reset with
 * `checkout -B main origin/main`, so the fixture does not fork a new clone per call and the folder
 * name is the same on every run.
 */
export function gitFixture(name = "repo") {
  const base = seeded()
  const root = tempDir("dev-rover-git-")
  const origin = path.join(root, `${name}.git`)
  cpSync(base.origin, origin, { recursive: true })

  const clone = (folder: string) => {
    const dir = path.join(root, folder)
    git(root, "clone", "--quiet", "--shared", origin, dir)
    identity(dir)
    return dir
  }

  // The project is a copy of the seed clone: same files, same index, same config but for the remote.
  const project = path.join(root, name)
  cpSync(base.project, project, { recursive: true })
  retarget(project, origin)

  let other: string | undefined
  const pushToMain = (file: string, content: string) => {
    if (!other) {
      other = clone("other-developer")
      git(other, "fetch", "--quiet", "origin")
      git(other, "checkout", "--quiet", "-B", "main", "origin/main")
    }
    writeFileSync(path.join(other, file), content)
    git(other, "add", ".")
    git(other, "commit", "--quiet", "-m", `change ${file}`)
    git(other, "push", "--quiet", "origin", "HEAD:main")
    return git(other, "rev-parse", "HEAD")
  }
  const remoteMain = () => git(origin, "rev-parse", "main")
  return { root, origin, project, clone, pushToMain, remoteMain }
}

/** Points the copied clone at its own origin, without paying a `git remote set-url` fork per fixture. */
function retarget(project: string, origin: string): void {
  const config = path.join(project, ".git", "config")
  const url = origin.replaceAll(path.sep, "/")
  writeFileSync(config, readFileSync(config, "utf8").replace(/^(\turl = ).*$/gm, `$1${url}`))
}

export function commitFile(dir: string, file: string, content: string, message = `edit ${file}`): string {
  writeFileSync(path.join(dir, file), content)
  git(dir, "add", ".")
  git(dir, "commit", "--quiet", "-m", message)
  return git(dir, "rev-parse", "HEAD")
}
