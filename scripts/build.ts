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
import { spawn } from "node:child_process"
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

// The three builds write separate outputs under dist/ (src/, tui.js and ui/): run them together.
async function runBuild(args: string[], label: string, errorPrefix: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: "inherit" })
    child.once("error", (error) => reject(new Error(`${errorPrefix}: ${error.message}`)))
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(`${label} exited with status ${String(code)}`))
      else resolve()
    })
  })
}

try {
  await Promise.all([
    runBuild([TSC, "-p", "tsconfig.build.json"], "tsc", "cannot run tsc"),
    runBuild([VITE, "build", "--config", "vite.tui.config.ts"], "TUI build", "cannot build TUI"),
    runBuild([VITE, "build", "--config", "vite.web.config.ts"], "web UI build", "cannot build web UI"),
  ])
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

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
