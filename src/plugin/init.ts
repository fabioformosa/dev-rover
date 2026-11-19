import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { exec } from "../adapters/exec.ts"
import type { CheckConfig } from "../config/index.ts"

/** The checks a repository already declares, read from its build files. Nothing is invented. */
export function detectChecks(dir: string): CheckConfig[] {
  const packageFile = path.join(dir, "package.json")
  if (existsSync(packageFile)) {
    const scripts = (JSON.parse(readFileSync(packageFile, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}
    return ["build", "typecheck", "lint", "test"].filter((name) => scripts[name]).map((name) => ({ id: name, run: name === "test" ? "npm test" : `npm run ${name}` }))
  }
  const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew"
  if (existsSync(path.join(dir, "gradlew")) || existsSync(path.join(dir, "gradlew.bat"))) {
    return [{ id: "compile", run: `${gradlew} compileJava compileTestJava` }, { id: "test", run: `${gradlew} test` }]
  }
  if (existsSync(path.join(dir, "pom.xml"))) return [{ id: "verify", run: "mvn -q verify" }]
  if (existsSync(path.join(dir, "Makefile"))) return [{ id: "test", run: "make test" }]
  return []
}

export async function detectMainBranch(dir: string): Promise<string | undefined> {
  const remote = await exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir })
  if (remote.code === 0) return remote.stdout.trim().replace(/^origin\//, "")
  const current = await exec("git", ["branch", "--show-current"], { cwd: dir })
  return current.code === 0 && current.stdout.trim() ? current.stdout.trim() : undefined
}

/**
 * A starting configuration for a project without one: work items as markdown files, no CI, the
 * checks found in the build files. Existing files are never overwritten.
 */
export async function initProject(dir: string): Promise<string[]> {
  const notes: string[] = []
  const file = path.join(dir, ".dev-rover", "config.jsonc")
  if (existsSync(file)) {
    notes.push(`${file} already exists: left as it is`)
  } else {
    const checks = detectChecks(dir)
    const main = await detectMainBranch(dir)
    const config = {
      $schema: "https://dev-rover.dev/config.schema.json",
      tracker: { adapter: "local-md", options: { dir: "tasks", prefix: "DR" } },
      ci: { adapter: "none" },
      vcs: { ...(main ? { main_branch: main } : {}), worktrees: "../worktrees" },
      checks,
      policy: { human_review_point: "before-merge" },
    }
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `// dev-rover configuration of the project, committed. See docs/design.md §5.\n${JSON.stringify(config, null, 2)}\n`)
    notes.push(`wrote ${file}`)
    notes.push(checks.length > 0 ? `checks found: ${checks.map((c) => `${c.id} (${c.run})`).join(", ")}` : "no checks found in the build files: add them to \"checks\"")
    if (!main) notes.push("main branch not found: set vcs.main_branch")
  }
  const ignore = path.join(dir, ".gitignore")
  const local = ".dev-rover/config.local.jsonc"
  const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8") : ""
  if (!ignored.split(/\r?\n/).includes(local)) {
    appendFileSync(ignore, `${ignored && !ignored.endsWith("\n") ? "\n" : ""}${local}\n`)
    notes.push(`added ${local} to .gitignore`)
  }
  return notes
}

/** The repository file of one repository of the catalog: its checks and main branch. */
export async function initRepo(dir: string): Promise<string[]> {
  const file = path.join(dir, ".dev-rover", "repo.jsonc")
  if (existsSync(file)) return [`${file} already exists: left as it is`]
  if (!existsSync(dir)) return [`${dir} does not exist`]
  const checks = detectChecks(dir)
  const main = await detectMainBranch(dir)
  const repo = { $schema: "https://dev-rover.dev/repo.schema.json", ...(main ? { vcs: { main_branch: main } } : {}), checks }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `// dev-rover facts of this repository, committed with it.\n${JSON.stringify(repo, null, 2)}\n`)
  return [`wrote ${file}`, checks.length > 0 ? `checks found: ${checks.map((c) => c.id).join(", ")}` : "no checks found: add them to \"checks\""]
}
