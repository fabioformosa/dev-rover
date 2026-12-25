import { spawnSync } from "node:child_process"
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { verifyBuildOutput } from "./build-verify.ts"
import { e2eOutDir, ROOT } from "./e2e-config.ts"

/**
 * The minimal artifact the Playwright E2E specs need, built once per `test:e2e:web` run into an
 * isolated output (`dist-e2e/` by default).
 *
 * It compiles the server and copies the assets its schema and preset resolution read, then builds
 * the web UI through `vite.web.config.ts` with `DEV_ROVER_UI_OUT` pointing at the isolated folder.
 * It deliberately does not run `scripts/build.ts`: the full build also builds the TUI and rewrites
 * `dist/` in place, which reloads the running plugin and aborts active runs.
 */
const OUT = e2eOutDir(ROOT)
const TSC = path.join(ROOT, "node_modules", "typescript", "bin", "tsc")
const VITE = path.join(ROOT, "node_modules", "vite", "bin", "vite.js")
const ASSETS = ["templates", "skills", "presets", "schema"]

function fail(message: string): never {
  console.error(`e2e build: ${message}`)
  process.exit(1)
}

rmSync(OUT, { recursive: true, force: true })

const tsc = spawnSync(process.execPath, [TSC, "-p", "tsconfig.build.json", "--outDir", OUT], { cwd: ROOT, stdio: "inherit" })
if (tsc.error) fail(`cannot run tsc: ${tsc.error.message}`)
if (tsc.status !== 0) fail(`tsc exited with status ${tsc.status}`)

const web = spawnSync(process.execPath, [VITE, "build", "--config", "vite.web.config.ts"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, DEV_ROVER_UI_OUT: path.join(OUT, "ui") },
})
if (web.error) fail(`cannot build the web UI: ${web.error.message}`)
if (web.status !== 0) fail(`web UI build exited with status ${web.status}`)

for (const asset of ASSETS) {
  cpSync(path.join(ROOT, asset), path.join(OUT, asset), {
    recursive: true,
    filter: (from) => !from.endsWith(".ts"),
  })
}
cpSync(path.join(ROOT, "src", "comms", "rules.md"), path.join(OUT, "src", "comms", "rules.md"))

const presets = path.join(OUT, "presets")
for (const file of readdirSync(presets, { recursive: true, withFileTypes: true })) {
  if (!file.isFile() || !file.name.endsWith(".jsonc")) continue
  const full = path.join(file.parentPath, file.name)
  const text = readFileSync(full, "utf8")
  const emitted = text.replace(/("module"\s*:\s*"[^"]*)\.ts(")/g, "$1.js$2")
  if (emitted !== text) writeFileSync(full, emitted)
}

try {
  verifyBuildOutput(OUT)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

console.log(`e2e build: ${path.relative(ROOT, OUT)} ready (server, web UI and assets; the full build and dist/ are untouched)`)
