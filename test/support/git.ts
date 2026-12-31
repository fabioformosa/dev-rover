import { execFileSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { resolveExecutable } from "../../src/adapters/exec.ts"
import { tempDir } from "./temp.ts"

const gitExecutable = resolveExecutable("git")

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitExecutable, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // CI runners have no global git identity: fixture repositories can commit without configuring one.
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "dev-rover test",
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "test@dev-rover.dev",
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "dev-rover test",
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "test@dev-rover.dev",
    },
  }).trim()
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

function validSeed(root: string): boolean {
  return existsSync(path.join(root, "origin.git")) && existsSync(path.join(root, "repo", ".git"))
}

/** Builds (or reuses) the seed repository shared by every test file of one suite invocation. */
export function prepareTestSeed(): string {
  const shared = process.env.DEV_ROVER_TEST_SEED_ROOT
  if (shared && validSeed(shared)) return shared
  return buildSeed().root
}

function buildSeed(): { root: string; origin: string; project: string } {
  const root = tempDir("dev-rover-seed-")
  const project = path.join(root, "repo")
  git(root, "init", "--quiet", "--initial-branch=main", project)
  identity(project)
  writeFileSync(path.join(project, "README.md"), "# fixture\n")
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "init")
  const origin = path.join(root, "origin.git")
  git(root, "clone", "--quiet", "--bare", project, origin)
  // The seeded project keeps the same remote-tracking metadata a clone of origin would have, written
  // directly instead of paying two more git forks for push and set-head.
  const config = path.join(project, ".git", "config")
  const url = origin.replaceAll(path.sep, "/")
  writeFileSync(config, `${readFileSync(config, "utf8")}\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n`)
  const remoteRefs = path.join(project, ".git", "refs", "remotes", "origin")
  mkdirSync(remoteRefs, { recursive: true })
  writeFileSync(path.join(remoteRefs, "main"), `${headSha(project)}\n`)
  writeFileSync(path.join(remoteRefs, "HEAD"), "ref: refs/remotes/origin/main\n")
  return { root, origin, project }
}

function seeded(): { root: string; origin: string; project: string } {
  if (seed) return seed
  const shared = process.env.DEV_ROVER_TEST_SEED_ROOT
  if (shared && validSeed(shared)) {
    seed = { root: shared, origin: path.join(shared, "origin.git"), project: path.join(shared, "repo") }
    return seed
  }
  seed = buildSeed()
  return seed
}

export interface GitFixtureOptions {
  /** Files written and committed on the fixture's main before returning it. */
  files?: Record<string, string>
  message?: string
  /** Push the fixture's commit to its origin main too. */
  push?: boolean
}

export interface GitFixture {
  name: string
  root: string
  origin: string
  project: string
  clone(folder: string): string
  pushToMain(file: string, content: string): string
  remoteMain(): string
}

/**
 * A bare origin with one commit on main, and a clone of it: the project.
 *
 * `root`, `origin` and `project` are what a test asserts on; `clone` is a second machine; `pushToMain`
 * is another developer pushing to main. The "other developer" clone is persistent and reset with
 * `checkout -B main origin/main`, so the fixture does not fork a new clone per call and the folder
 * name is the same on every run.
 */
export function gitFixture(name = "repo", options: GitFixtureOptions = {}): GitFixture {
  const base = seeded()
  const root = tempDir("dev-rover-git-")
  const origin = path.join(root, `${name}.git`)
  cpSync(base.origin, origin, { recursive: true })

  // The project is a copy of the seed clone: same files, same index, same config but for the remote.
  const project = path.join(root, name)
  cpSync(base.project, project, { recursive: true })
  retarget(project, origin)

  if (options.files !== undefined) {
    commitFiles(project, options.files, options.message ?? "fixture files")
    if (options.push) git(project, "push", "--quiet", "origin", "HEAD:main")
  }
  return fixtureAt(root, name)
}

function fixtureAt(root: string, name: string): GitFixture {
  const origin = path.join(root, `${name}.git`)
  const project = path.join(root, name)

  const clone = (folder: string) => {
    const dir = path.join(root, folder)
    git(root, "clone", "--quiet", "--shared", origin, dir)
    identity(dir)
    return dir
  }

  let other: string | undefined
  const pushToMain = (file: string, content: string) => {
    if (!other) {
      // A fresh clone already checks out origin main at its current tip: no extra fetch/checkout.
      other = clone("other-developer")
    }
    writeFileSync(path.join(other, file), content)
    git(other, "add", ".")
    git(other, "commit", "--quiet", "-m", `change ${file}`)
    git(other, "push", "--quiet", "origin", "HEAD:main")
    return headSha(other)
  }
  const remoteMain = () => git(origin, "rev-parse", "main")
  return { name, root, origin, project, clone, pushToMain, remoteMain }
}

/**
 * Copies a prepared fixture (its origin and project) into a fresh temp root and points every
 * copied repository's remote at the new origin. Template fixtures pay their `git init`/commit/push
 * work once per test process; each test starts from a millisecond copy.
 */
export function copyGitFixture(source: GitFixture, prefix = "dev-rover-git-"): GitFixture {
  const root = copyRepoTemplate(source.root, prefix)
  return fixtureAt(root, source.name)
}

/** Copies a repository tree (any origin/project layout) and rewrites embedded absolute paths. */
export function copyRepoTemplate(sourceRoot: string, prefix = "dev-rover-git-"): string {
  const root = tempDir(prefix)
  cpSync(sourceRoot, root, { recursive: true })
  retargetTree(root, sourceRoot)
  return root
}

/** Points the copied clone at its own origin, without paying a `git remote set-url` fork per fixture. */
function retarget(project: string, origin: string): void {
  const config = path.join(project, ".git", "config")
  const url = origin.replaceAll(path.sep, "/")
  writeFileSync(config, readFileSync(config, "utf8").replace(/^(\turl = ).*$/gm, `$1${url}`))
}

function retargetTree(root: string, sourceRoot: string): void {
  const canonical = (directory: string): string => {
    try {
      return realpathSync.native(directory)
    } catch {
      return directory
    }
  }
  const replacements: Array<[string, string]> = []
  for (const [oldDirectory, newDirectory] of [[sourceRoot, root], [canonical(sourceRoot), canonical(root)]] as const) {
    const oldPosix = oldDirectory.replaceAll("\\", "/")
    const newPosix = newDirectory.replaceAll("\\", "/")
    const oldBack = oldDirectory.replaceAll("/", "\\")
    const newBack = newDirectory.replaceAll("/", "\\")
    replacements.push([oldPosix, newPosix], [oldBack, newBack], [oldBack.replaceAll("\\", "\\\\"), newBack.replaceAll("\\", "\\\\")])
  }
  replacements.sort((left, right) => right[0].length - left[0].length)
  const rewrite = (file: string) => {
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      return
    }
    let updated = text
    for (const [oldText, newText] of replacements) updated = updated.replaceAll(oldText, newText)
    if (updated === text) return
    try {
      chmodSync(file, 0o600)
      writeFileSync(file, updated)
    } catch {
      // Windows hidden/read-only worktree pointer files cannot be rewritten in place: replace them.
      try {
        unlinkSync(file)
      } catch {
        // A file that still refuses to be replaced is left as copied.
        return
      }
      writeFileSync(file, updated)
    }
  }
  for (const config of configFiles(root)) rewrite(config)
  const walkWorktreeMetadata = (dir: string, relative: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const childRelative = relative ? `${relative}${path.sep}${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walkWorktreeMetadata(full, childRelative)
        continue
      }
      if (entry.name === "index") continue
      if (entry.name === ".git" || childRelative.includes(`${path.sep}.git${path.sep}worktrees${path.sep}`)) {
        rewrite(full)
      }
    }
  }
  walkWorktreeMetadata(root, "")
}

function configFiles(dir: string, found: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === ".git" || entry.name.endsWith(".git")) {
      const config = path.join(dir, entry.name, "config")
      if (existsSync(config)) found.push(config)
      continue
    }
    configFiles(path.join(dir, entry.name), found)
  }
  return found
}

/** Writes and commits several files in one commit, returning the new HEAD without an extra fork. */
export function commitFiles(dir: string, files: Record<string, string>, message = "update files"): string {
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(dir, ...file.split("/"))
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  git(dir, "add", ".")
  git(dir, "commit", "--quiet", "-m", message)
  return headSha(dir)
}

export function commitFile(dir: string, file: string, content: string, message = `edit ${file}`): string {
  writeFileSync(path.join(dir, file), content)
  git(dir, "add", ".")
  git(dir, "commit", "--quiet", "-m", message)
  return headSha(dir)
}

/** Reads HEAD from the git directory files; packed refs fall back to git. Saves one fork per commit. */
export function headSha(dir: string): string {
  try {
    const dotGit = path.join(dir, ".git")
    let gitDir = dotGit
    if (!statSync(dotGit).isDirectory()) {
      const pointer = readFileSync(dotGit, "utf8").split(/\r?\n/).find((line) => line.startsWith("gitdir:"))
      if (!pointer) return git(dir, "rev-parse", "HEAD")
      gitDir = path.resolve(dir, pointer.slice("gitdir:".length).trim())
    }
    let common = gitDir
    try {
      const relative = readFileSync(path.join(gitDir, "commondir"), "utf8").trim()
      if (relative) common = path.resolve(gitDir, relative)
    } catch {
      // Main checkout: no commondir file.
    }
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim()
    if (!head.startsWith("ref: ")) return head
    const ref = head.slice("ref: ".length).trim()
    for (const base of [common, gitDir]) {
      try {
        const sha = readFileSync(path.join(base, ...ref.split("/")), "utf8").trim()
        if (sha) return sha
      } catch {
        // Ref may be packed: try the next candidate, then git.
      }
    }
  } catch {
    // Fall through to git: unusual git layouts stay correct at the price of one fork.
  }
  return git(dir, "rev-parse", "HEAD")
}

/** Changes a remote's URL by rewriting the repository config, without spawning git. */
export function setRemoteUrl(dir: string, url: string, remote = "origin"): void {
  const config = path.join(dir, ".git", "config")
  const text = readFileSync(config, "utf8")
  const lines = text.split(/\r?\n/)
  const header = `[remote "${remote}"]`
  let inside = false
  let replaced = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (/^\s*\[/.test(line)) {
      inside = line.trim() === header
      continue
    }
    if (!inside || !/^\s*url\s*=/.test(line)) continue
    lines[index] = `\turl = ${url.replaceAll("\\", "\\\\")}`
    replaced = true
    break
  }
  if (!replaced) {
    git(dir, "remote", "set-url", remote, url)
    return
  }
  const ending = text.endsWith("\n") ? "\n" : ""
  const joined = lines.join("\n")
  let end = joined.length
  while (end > 0 && joined.charCodeAt(end - 1) === 10) end--
  writeFileSync(config, `${joined.slice(0, end)}${ending}`)
}
