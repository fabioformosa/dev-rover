import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

type Facts = { tag: string; version: string; onMain: boolean; published: boolean }
type Result = { status: number | null; stdout: string; stderr: string; error?: Error }
type Run = (command: string, args: string[]) => Result

export function checkRelease(facts: Facts): void {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(facts.tag)) {
    throw new Error("release requires a stable tag vX.Y.Z")
  }
  if (facts.tag !== `v${facts.version}`) throw new Error("package version does not match tag")
  if (!facts.onMain) throw new Error("tagged commit is not on origin/main")
  if (facts.published) throw new Error("version is already published")
}

export function lookupFacts(run: Run, version: string): Pick<Facts, "onMain" | "published"> {
  const fetch = run("git", ["fetch", "origin", "main"])
  if (fetch.error || fetch.status !== 0) throw new Error(`git fetch failed: ${fetch.error?.message ?? fetch.stderr}`)
  const ancestor = run("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"])
  if (ancestor.error || (ancestor.status !== 0 && ancestor.status !== 1)) {
    throw new Error(`git merge-base failed: ${ancestor.error?.message ?? ancestor.stderr}`)
  }
  const npm = run("npm", ["view", `dev-rover@${version}`, "version", "--json"])
  if (npm.error || npm.status === null) throw new Error(`npm lookup failed: ${npm.error?.message ?? "process terminated"}`)
  if (npm.status === 0) return { onMain: ancestor.status === 0, published: true }
  let code: unknown
  try {
    code = JSON.parse(npm.stdout).error?.code
  } catch {
    // Invalid or missing JSON is a failed lookup, not evidence of absence.
  }
  if (code !== "E404") throw new Error(`npm lookup failed: ${npm.stderr || npm.stdout}`)
  return { onMain: ancestor.status === 0, published: false }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const tag = process.env.TAG ?? ""
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    checkRelease({ tag, version, onMain: true, published: false })
    const run: Run = (command, args) => spawnSync(command, args, { encoding: "utf8" })
    checkRelease({ tag, version, ...lookupFacts(run, version) })
    console.log(`release guards passed for ${tag}`)
  } catch (error) {
    console.error(`release guards: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
