import { spawn } from "node:child_process"
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { verifyBuildOutput } from "./build-verify.ts"
import { isStrictlyWithin, resolvedPath } from "./contained-path.ts"
import { E2E_BUILD_MARKER, e2eBuildMarker, e2eOutDir, hasE2eBuildMarker, ROOT } from "./e2e-config.ts"

/**
 * The minimal artifact the Playwright E2E specs need, built once per `test:e2e:web` run into an
 * isolated output (`dist-e2e/` by default).
 *
 * It compiles the server and copies the assets its schema and preset resolution read, then builds
 * the web UI through `vite.web.config.ts` with `DEV_ROVER_UI_OUT` pointing at the isolated folder.
 * It deliberately does not run `scripts/build.ts`: the full build also builds the TUI and rewrites
 * `dist/` in place, which reloads the running plugin and aborts active runs.
 */
const ASSETS = ["templates", "skills", "presets", "schema"]

/**
 * Validates the isolated output, requires our marker before deleting an existing folder, then
 * creates it and writes the marker so a later run can safely replace it.
 */
export function prepareE2eOutput(root = ROOT, env = process.env): string {
  const out = e2eOutDir(root, env)
  assertRemovableE2eOutput(root, out)
  if (existsSync(out)) rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  mkdirSync(out, { recursive: true })
  writeFileSync(path.join(out, E2E_BUILD_MARKER), e2eBuildMarker(root))
  return out
}

function assertRemovableE2eOutput(root: string, out: string): void {
  if (!isStrictlyWithin(resolvedPath(root), resolvedPath(out))) {
    throw new Error(`refusing to remove "${out}": it is not strictly inside the repository`)
  }
  if (!existsSync(out)) return
  if (lstatSync(out).isSymbolicLink()) {
    throw new Error(`refusing to remove "${out}": the output folder is a symbolic link`)
  }
  if (!hasE2eBuildMarker(root, out)) {
    throw new Error(`refusing to remove existing output "${out}": it does not carry the dev-rover E2E build marker (${E2E_BUILD_MARKER})`)
  }
}

export async function buildE2eArtifact(root = ROOT, env = process.env): Promise<void> {
  const out = prepareE2eOutput(root, env)
  const tscPath = path.join(root, "node_modules", "typescript", "bin", "tsc")
  const vitePath = path.join(root, "node_modules", "vite", "bin", "vite.js")

  // Both write separate subtrees of the isolated output (src/ and ui/), so run them together.
  await Promise.all([
    runStep(root, env, [tscPath, "-p", "tsconfig.build.json", "--outDir", out], "tsc", "cannot run tsc"),
    runStep(root, { ...env, DEV_ROVER_UI_OUT: path.join(out, "ui"), DEV_ROVER_E2E_BUILD: "1" }, [vitePath, "build", "--config", "vite.web.config.ts"], "the web UI build", "cannot build the web UI"),
  ])

  for (const asset of ASSETS) {
    cpSync(path.join(root, asset), path.join(out, asset), {
      recursive: true,
      filter: (from) => !from.endsWith(".ts"),
    })
  }
  cpSync(path.join(root, "src", "comms", "rules.md"), path.join(out, "src", "comms", "rules.md"))

  const presets = path.join(out, "presets")
  for (const file of readdirSync(presets, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonc")) continue
    const full = path.join(file.parentPath, file.name)
    const text = readFileSync(full, "utf8")
    const emitted = text.replace(/("module"\s*:\s*"[^"]*)\.ts(")/g, "$1.js$2")
    if (emitted !== text) writeFileSync(full, emitted)
  }

  verifyBuildOutput(out)
  console.log(`e2e build: ${path.relative(root, out)} ready (server, web UI and assets; the full build and dist/ are untouched)`)
}

function runStep(root: string, env: NodeJS.ProcessEnv, args: string[], label: string, errorMessage: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit", windowsHide: true })
    child.once("error", (error) => reject(new Error(`${errorMessage}: ${error.message}`)))
    child.once("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${label} exited with status ${String(code)}`))
    })
  })
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  try {
    await buildE2eArtifact()
  } catch (error) {
    console.error(`e2e build: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
