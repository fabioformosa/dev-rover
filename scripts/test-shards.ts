import { readdirSync } from "node:fs"
import path from "node:path"

/**
 * The three shards CI runs in parallel. Every `test/**\/*.test.ts` file belongs to exactly one of
 * them; `test/release/shards.test.ts` proves the partition, so a new test directory fails that test
 * instead of quietly leaving the CI run.
 *
 * Sharding helps CI, not the local suite: a runner has few cores, so the test runner puts the files
 * nearly in series there, and only more machines shorten the chain.
 */
export const SHARDS = {
  plugin: ["test/plugin/*.test.ts"],
  contract: ["test/adapters/*.test.ts", "test/repos/*.test.ts"],
  rest: [
    "test/application/*.test.ts",
    "test/command/*.test.ts",
    "test/config/*.test.ts",
    "test/engine/*.test.ts",
    "test/template/*.test.ts",
    "test/release/*.test.ts",
    "test/rehearsal/*.test.ts",
    "test/gui/*.test.ts",
    "test/support/*.test.ts",
    "test/ui/*.test.ts",
  ],
} as const

export type ShardName = keyof typeof SHARDS

/** Every test file under `dir`, `/`-separated and relative to the working directory. */
export function testFiles(dir = "test"): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...testFiles(entryPath))
    else if (entry.name.endsWith(".test.ts")) found.push(entryPath.replaceAll(path.sep, "/"))
  }
  return found
}

/** The shards whose globs match a test file, by the same globs the runner receives. */
export function shardsOf(file: string): ShardName[] {
  return (Object.keys(SHARDS) as ShardName[]).filter((name) => SHARDS[name].some((glob) => matches(file, glob)))
}

/** A single `*` stays inside one path segment, `**` crosses them, everything else is literal. */
function matches(file: string, glob: string): boolean {
  const pattern = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0/g, ".*")
  return new RegExp(`^${pattern}$`).test(file)
}
