/**
 * Cuts the release commit from the accumulated changelog.
 *
 * Unreleased work lives under `## [NEXT-VERSION]` in CHANGELOG.md. This command replaces that
 * heading with `## [<version>] - <date>`, bumps package.json, the lockfile and the Psychoscript
 * plugin manifest `gui/plugin.toml`, commits the files as `Release <version>`, and creates the
 * local annotated tag `v<version>`. It pushes nothing: main and the tag are pushed by hand, and
 * publishing is triggered by the GitHub Release (docs/release.md).
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const CHANGELOG = resolve(ROOT, "CHANGELOG.md")
const PLUGIN_MANIFEST = resolve(ROOT, "gui", "plugin.toml")

/** The fixed label of the unreleased section; the release command is the only thing that replaces it. */
export const MARKER = "NEXT-VERSION"

export function parseVersion(input: string): string {
  const version = input.trim()
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`release version must be a stable x.y.z without a leading "v", got ${JSON.stringify(input)}`)
  }
  return version
}

/** The Psychoscript manifest with its version line set to the release version; line endings kept. */
export function bumpPluginVersion(text: string, version: string): string {
  const parsed = parseVersion(version)
  const pattern = /^(version[ \t]*=[ \t]*")[^"\r\n]*(")/m
  if (!pattern.test(text)) throw new Error("gui/plugin.toml has no version line to update")
  return text.replace(pattern, `$1${parsed}$2`)
}

function markerHeading(): RegExp {
  return /^##[ \t]+\[NEXT-VERSION\][^\r\n]*$/gm
}

/** The changelog with its one unreleased heading replaced by the released one; line endings kept. */
export function cutSection(text: string, version: string, date: string): string {
  parseVersion(version)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`release date must be yyyy-mm-dd, got ${JSON.stringify(date)}`)
  const headings = [...text.matchAll(markerHeading())]
  if (headings.length === 0) throw new Error(`CHANGELOG.md has no "## [${MARKER}]" section`)
  if (headings.length > 1) {
    throw new Error(`CHANGELOG.md has ${headings.length} "## [${MARKER}]" sections; keep exactly one`)
  }
  const escaped = version.replace(/\./g, "\\.")
  if (new RegExp(`^##[ \\t]+\\[${escaped}\\]`, "m").test(text)) {
    throw new Error(`CHANGELOG.md already has a section for ${version}`)
  }
  const marker = markerHeading().exec(text)
  const bodyStart = marker === null ? 0 : marker.index + marker[0]!.length
  const nextHeading = /^##[ \t]/m.exec(text.slice(bodyStart))
  const body = nextHeading ? text.slice(bodyStart, bodyStart + nextHeading.index) : text.slice(bodyStart)
  if (!/^[ \t]*-[ \t]+\S/m.test(body)) {
    throw new Error(`the "## [${MARKER}]" section has no entries: write what a user of dev-rover can observe before releasing`)
  }
  return text.replace(markerHeading(), `## [${version}] - ${date}`)
}

function runProcess(name: string, args: string[]) {
  if (process.platform === "win32" && name === "npm") return runNpm(args)
  return spawnSync(name, args, { cwd: ROOT, encoding: "utf8" })
}

/**
 * npm on Windows is a `.cmd` shim, which only the shell starts. Under `npm run`, `npm_execpath`
 * names the CLI script and Node can run it directly; a direct `node scripts/release-version.ts`
 * falls back to the shell, with the validated version as the only interpolated argument.
 */
function runNpm(args: string[]) {
  const cli = process.env.npm_execpath
  if (cli) return spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, encoding: "utf8" })
  const shell = process.env.ComSpec
  if (!shell) throw new Error(`cannot find the npm command: run this through "npm run release:version"`)
  return spawnSync(shell, ["/d", "/s", "/c", `npm ${args.join(" ")}`], { cwd: ROOT, encoding: "utf8" })
}

function command(name: string, args: string[]): string {
  const result = runProcess(name, args)
  if (result.error) throw new Error(`cannot run ${name}: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`${name} ${args.join(" ")} failed with status ${result.status}: ${(result.stderr ?? "").trim()}`)
  }
  return (result.stdout ?? "").trim()
}

function releaseCommit(version: string, changelog: string): void {
  if (command("git", ["status", "--porcelain"]) !== "") {
    throw new Error("the working tree is dirty; commit or stash it first, so the release commit contains only the release")
  }
  if (tagExists(version)) throw new Error(`tag v${version} already exists`)
  command("npm", ["version", version, "--no-git-tag-version"])
  writeFileSync(CHANGELOG, changelog)
  writeFileSync(PLUGIN_MANIFEST, bumpPluginVersion(readFileSync(PLUGIN_MANIFEST, "utf8"), version))
  command("git", ["add", "CHANGELOG.md", "package.json", "package-lock.json", "gui/plugin.toml"])
  command("git", ["commit", "-m", `Release ${version}`])
  try {
    command("git", ["tag", "-a", `v${version}`, "-m", `Release ${version}`])
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`the release commit exists, but the local tag v${version} was not created: ${reason}`)
  }
  console.log(`release-version: committed Release ${version} and tagged v${version}`)
  console.log("release-version: next, push main and the tag, then publish the GitHub Release (docs/release.md)")
}

/** `git rev-parse --quiet` prints nothing on success, so ask git for the exit status instead. */
function tagExists(version: string): boolean {
  const result = runProcess("git", ["rev-parse", "--verify", "--quiet", `refs/tags/v${version}`])
  return !result.error && result.status === 0
}

/** The release date in the machine's own day, not UTC: a late-evening release keeps its local date. */
function today(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function main(argv: string[]): void {
  const dryRun = argv.includes("--dry-run")
  const versionArg = argv.find((arg) => !arg.startsWith("-"))
  if (versionArg === undefined) throw new Error("usage: npm run release:version -- <x.y.z> [--dry-run]")
  const version = parseVersion(versionArg)
  const date = today()
  const changelog = cutSection(readFileSync(CHANGELOG, "utf8"), version, date)
  if (dryRun) {
    console.log(`release-version: would replace "## [${MARKER}]" with "## [${version}] - ${date}"`)
    console.log(`release-version: would bump package.json, package-lock.json and gui/plugin.toml to ${version}, commit "Release ${version}" and tag v${version}`)
    return
  }
  releaseCommit(version, changelog)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`release-version: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
