/**
 * Builds the artifact OpenCode loads.
 *
 * `dist/` mirrors the tree the plugin resolves its assets from, so every `import.meta.url` in the
 * sources keeps pointing at templates, skills, presets and schema without a single path change.
 * `package.json` exports the entry in `dist/`, which keeps the sources out of the module graph
 * OpenCode watches: editing `src/**` then no longer reloads the running plugin.
 *
 * Run it by hand, while no run is active. Once the plugin is loaded from `dist/`, the files this
 * command rewrites are the ones OpenCode watches, and the reload that follows aborts a run in
 * progress (docs/design.md §4). Nothing builds automatically: a build is a deliberate human act.
 */
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { verifyBuildOutput } from "./build-verify.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const OUT = path.join(ROOT, "dist")
const TSC = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url))
const VITE = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url))

/** Directories copied verbatim: the code reads them from disk, relative to its own module. */
const ASSETS = ["templates", "skills", "presets", "schema"]

/** What the built plugin reads at runtime; a missing one is a broken build, not a warning. */
const REQUIRED = [
  "src/index.js",
  "src/ui/server/index.js",
  "src/adapters/containment-launcher.js",
  "tui.js",
  "ui/index.html",
  "src/comms/rules.md",
  "templates/work-item.md",
  "templates/draft.md",
  "skills/dev-rover/router.md",
  "skills/dev-rover/bot.md",
  "presets/github/preset.jsonc",
  "presets/github/forge.js",
  "schema/config.schema.json",
  "schema/preset.schema.json",
  "schema/repo.schema.json",
]

function fail(message: string): never {
  console.error(`build: ${message}`)
  process.exit(1)
}

rmSync(OUT, { recursive: true, force: true })

const tsc = spawnSync(process.execPath, [TSC, "-p", "tsconfig.build.json"], { cwd: ROOT, stdio: "inherit" })
if (tsc.error) fail(`cannot run tsc: ${tsc.error.message}`)
if (tsc.status !== 0) fail(`tsc exited with status ${tsc.status}`)

const tui = spawnSync(process.execPath, [VITE, "build", "--config", "vite.tui.config.ts"], { cwd: ROOT, stdio: "inherit" })
if (tui.error) fail(`cannot build TUI: ${tui.error.message}`)
if (tui.status !== 0) fail(`TUI build exited with status ${tui.status}`)

const web = spawnSync(process.execPath, [VITE, "build", "--config", "vite.web.config.ts"], { cwd: ROOT, stdio: "inherit" })
if (web.error) fail(`cannot build web UI: ${web.error.message}`)
if (web.status !== 0) fail(`web UI build exited with status ${web.status}`)

for (const asset of ASSETS) {
  cpSync(path.join(ROOT, asset), path.join(OUT, asset), {
    recursive: true,
    // Presets may hold TypeScript modules (github/forge.ts); the compiled one is in the same tree.
    filter: (from) => !from.endsWith(".ts"),
  })
}
cpSync(path.join(ROOT, "src", "comms", "rules.md"), path.join(OUT, "src", "comms", "rules.md"))

// A preset names the module it extends with a source extension; the build ships the emitted one.
const presets = path.join(OUT, "presets")
for (const file of readdirSync(presets, { recursive: true, withFileTypes: true })) {
  if (!file.isFile() || !file.name.endsWith(".jsonc")) continue
  const full = path.join(file.parentPath, file.name)
  const text = readFileSync(full, "utf8")
  const emitted = text.replace(/("module"\s*:\s*"[^"]*)\.ts(")/g, "$1.js$2")
  if (emitted !== text) writeFileSync(full, emitted)
}

const missing = REQUIRED.filter((file) => !existsSync(path.join(OUT, file)))
if (missing.length > 0) fail(`dist is incomplete, missing: ${missing.join(", ")}`)

try {
  verifyBuildOutput(OUT)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

console.log(`build: dist/ ready · ${REQUIRED.length} required files, entry dist/src/index.js and dist/ui/index.html`)
console.log("build: the running plugin keeps the previous build until the next /reload")
