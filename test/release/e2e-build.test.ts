import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { E2E_BUILD_MARKER, e2eOutDir, e2eWorkers } from "../../scripts/e2e-config.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

function linkDirectory(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
}

function removeDirectoryLink(link: string): void {
  try {
    if (process.platform === "win32") rmdirSync(link)
    else unlinkSync(link)
  } catch {
    // The temporary folder cleanup reaps whatever remains.
  }
}

test("E2E runs Playwright with more than one bounded worker and full parallelism", () => {
  assert.equal(e2eWorkers(1), 2)
  assert.equal(e2eWorkers(2), 2)
  assert.equal(e2eWorkers(12), 4)
  const config = read("playwright.config.ts")
  assert.match(config, /fullyParallel: true/)
  assert.match(config, /workers: e2eWorkers\(\)/)
})

test("E2E builds one minimal isolated artifact without invoking the full build or touching dist/", async () => {
  // Vite on Windows switches its realpath helper from short to long names after an async `net use`;
  // start from the long canonical path so the config root and resolved HTML id never disagree.
  const root = realpathSync.native(tempDir("dev-rover-e2e-minimal-"))
  mkdirSync(path.join(root, "src", "ui", "server"), { recursive: true })
  mkdirSync(path.join(root, "src", "comms"), { recursive: true })
  mkdirSync(path.join(root, "src", "adapters"), { recursive: true })
  writeFileSync(path.join(root, "src", "ui", "server", "index.ts"), "export const server = true\n")
  writeFileSync(path.join(root, "src", "adapters", "containment-launcher.ts"), "export {}\n")
  writeFileSync(path.join(root, "src", "comms", "rules.md"), "runtime rules\n")
  mkdirSync(path.join(root, "web", "src"), { recursive: true })
  writeFileSync(path.join(root, "web", "index.html"), [
    "<!doctype html>",
    "<html><body><div id=\"root\"></div><script type=\"module\" src=\"/src/main.tsx\"></script></body></html>",
    "",
  ].join("\n"))
  writeFileSync(path.join(root, "web", "src", "main.tsx"), "document.getElementById(\"root\")!.textContent = \"e2e\"\n")
  for (const asset of ["templates", "skills", "presets", "schema"]) mkdirSync(path.join(root, asset), { recursive: true })
  mkdirSync(path.join(root, "presets", "github"), { recursive: true })
  writeFileSync(path.join(root, "presets", "github", "forge.ts"), "export {}\n")
  for (const file of ["tsconfig.json", "tsconfig.build.json", "vite.web.config.ts"]) {
    cpSync(path.join(ROOT, file), path.join(root, file))
  }
  for (const file of ["contained-path.ts", "e2e-config.ts"]) {
    mkdirSync(path.join(root, "scripts"), { recursive: true })
    cpSync(path.join(ROOT, "scripts", file), path.join(root, "scripts", file))
  }
  linkDirectory(path.join(ROOT, "node_modules"), path.join(root, "node_modules"))
  writeFileSync(path.join(root, "full-build-sentinel.mjs"), [
    'import { writeFileSync } from "node:fs"',
    'writeFileSync("full-build-called", "yes")',
    "",
  ].join("\n"))
  writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "dev-rover-e2e-fixture",
    private: true,
    type: "module",
    scripts: { build: "node full-build-sentinel.mjs" },
  }))
  mkdirSync(path.join(root, "dist"), { recursive: true })
  writeFileSync(path.join(root, "dist", "keep.txt"), "dist untouched\n")
  const env: NodeJS.ProcessEnv = { ...process.env, DEV_ROVER_E2E_OUT: "dist-e2e-isolated" }
  delete env.DEV_ROVER_UI_OUT
  const previousCwd = process.cwd()
  try {
    process.chdir(root)
    const build = await import("../../scripts/e2e-build.ts")
    await build.buildE2eArtifact(root, env)
    const out = e2eOutDir(root, env)
    assert.equal(out, path.join(root, "dist-e2e-isolated"))
    assert.equal(existsSync(path.join(out, "ui", "index.html")), true, "the web UI is built into the isolated output")
    assert.equal(existsSync(path.join(out, "src", "ui", "server", "index.js")), true, "the server is compiled into the isolated output")
    assert.equal(existsSync(path.join(out, "src", "comms", "rules.md")), true, "runtime assets are copied into the isolated output")
    assert.equal(existsSync(path.join(out, E2E_BUILD_MARKER)), true, "the output carries its build marker")
    assert.equal(existsSync(path.join(root, "full-build-called")), false, "the full build script was not invoked")
    assert.equal(readFileSync(path.join(root, "dist", "keep.txt"), "utf8"), "dist untouched\n")
    assert.equal(existsSync(path.join(root, "dist", "ui")), false, "the full build output was not written")
  } finally {
    process.chdir(previousCwd)
    removeDirectoryLink(path.join(root, "node_modules"))
  }
})

test("e2eOutDir and the e2e build refuse root, empty, parent, absolute and non-allowlisted outputs", async () => {
  const root = tempDir("dev-rover-e2e-paths-")
  const outside = tempDir("dev-rover-e2e-outside-")
  mkdirSync(path.join(root, "src"), { recursive: true })
  writeFileSync(path.join(root, "src", "index.ts"), "// keep\n")
  writeFileSync(path.join(root, "keep.txt"), "root\n")
  writeFileSync(path.join(outside, "keep.txt"), "outside\n")
  const previousCwd = process.cwd()
  try {
    process.chdir(root)
    const build = await import("../../scripts/e2e-build.ts")
    const invalid = [
      ["empty", ""],
      ["root", "."],
      ["parent", ".."],
      ["absolute", path.join(outside, "dist-e2e")],
      ["source", "src"],
      ["non-allowlisted", "outputs/e2e"],
    ] as const
    for (const [name, value] of invalid) {
      assert.throws(() => e2eOutDir(root, { DEV_ROVER_E2E_OUT: value }), /e2e output/i, `e2eOutDir refuses ${name}`)
      assert.throws(() => build.prepareE2eOutput(root, { DEV_ROVER_E2E_OUT: value }), /e2e output/i, `e2e-build refuses ${name}`)
    }
    assert.equal(readFileSync(path.join(root, "keep.txt"), "utf8"), "root\n")
    assert.equal(readFileSync(path.join(root, "src", "index.ts"), "utf8"), "// keep\n")
    assert.equal(readFileSync(path.join(outside, "keep.txt"), "utf8"), "outside\n")

    const owned = build.prepareE2eOutput(root, { DEV_ROVER_E2E_OUT: "dist-e2e-owned" })
    assert.equal(owned, path.join(root, "dist-e2e-owned"))
    assert.equal(existsSync(path.join(owned, E2E_BUILD_MARKER)), true)
    writeFileSync(path.join(owned, "old.txt"), "replace me\n")
    build.prepareE2eOutput(root, { DEV_ROVER_E2E_OUT: "dist-e2e-owned" })
    assert.equal(existsSync(path.join(owned, "old.txt")), false, "a marked output is safe to rebuild")
    assert.equal(existsSync(path.join(owned, E2E_BUILD_MARKER)), true)

    const unmarked = path.join(root, "dist-e2e-unmarked")
    mkdirSync(unmarked)
    writeFileSync(path.join(unmarked, "keep.txt"), "do not delete\n")
    assert.throws(() => build.prepareE2eOutput(root, { DEV_ROVER_E2E_OUT: "dist-e2e-unmarked" }), /marker/i)
    assert.equal(readFileSync(path.join(unmarked, "keep.txt"), "utf8"), "do not delete\n")

    const link = path.join(root, "dist-e2e-link")
    linkDirectory(outside, link)
    try {
      assert.throws(() => e2eOutDir(root, { DEV_ROVER_E2E_OUT: "dist-e2e-link" }), /e2e output/i)
      assert.throws(() => build.prepareE2eOutput(root, { DEV_ROVER_E2E_OUT: "dist-e2e-link" }), /e2e output/i)
      assert.equal(readFileSync(path.join(outside, "keep.txt"), "utf8"), "outside\n")
    } finally {
      removeDirectoryLink(link)
    }
  } finally {
    process.chdir(previousCwd)
  }
})

test("the vite web configuration refuses an outDir outside dist/ or the validated E2E output", async () => {
  const outside = tempDir("dev-rover-ui-outside-")
  const config = await import("../../vite.web.config.ts")
  const factory = config.default as unknown as (env: { command: string; mode: string }) => { build?: { outDir?: string } }
  const invoke = (overrides: Record<string, string>): string | undefined => {
    const keys = ["DEV_ROVER_UI_OUT", "DEV_ROVER_E2E_OUT"] as const
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      for (const key of keys) delete process.env[key]
      for (const [key, value] of Object.entries(overrides)) process.env[key] = value
      return factory({ command: "build", mode: "production" }).build?.outDir
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }
  const invalid = ["", ".", "..", "src", path.join(outside, "ui"), "../dist"]
  for (const value of invalid) {
    assert.throws(() => invoke({ DEV_ROVER_UI_OUT: value }), /web build/i, `vite refuses outDir ${JSON.stringify(value)}`)
  }
  assert.equal(invoke({}), path.join(ROOT, "dist", "ui"))
  assert.equal(invoke({ DEV_ROVER_UI_OUT: path.join(ROOT, "dist", "ui") }), path.join(ROOT, "dist", "ui"))
  assert.equal(
    invoke({ DEV_ROVER_E2E_OUT: "dist-e2e", DEV_ROVER_UI_OUT: path.join(ROOT, "dist-e2e", "ui") }),
    path.join(ROOT, "dist-e2e", "ui"),
  )
})

test("every Playwright spec reads the isolated artifact through e2eOutDir", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["test:e2e:web"], "node scripts/run-contained.ts --shell \"node scripts/e2e-build.ts && playwright test --config playwright.config.ts\"")
  assert.doesNotMatch(pkg.scripts["test:e2e:web"]!, /npm run build/)
  const support = read("test/e2e/support.ts")
  assert.match(support, /export const E2E_OUT = e2eOutDir\(\)/)
  assert.match(support, /export const serverEntry = path\.join\(E2E_OUT, "src", "ui", "server", "index\.js"\)/)
  assert.match(support, /export const uiAssetRoot = path\.join\(E2E_OUT, "ui"\)/)
  const resolved = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    'const support = await import("./test/e2e/support.ts"); process.stdout.write(JSON.stringify({ serverEntry: support.serverEntry, uiAssetRoot: support.uiAssetRoot }))',
  ], {
    cwd: ROOT,
    env: { ...process.env, DEV_ROVER_E2E_OUT: "dist-e2e-support-check" },
    encoding: "utf8",
  })
  assert.equal(resolved.status, 0, resolved.stderr)
  const paths = JSON.parse(resolved.stdout) as { serverEntry: string; uiAssetRoot: string }
  const out = path.join(ROOT, "dist-e2e-support-check")
  assert.equal(paths.serverEntry, path.join(out, "src", "ui", "server", "index.js"))
  assert.equal(paths.uiAssetRoot, path.join(out, "ui"))
  assert.equal(read(".gitignore").includes("dist-e2e/\n"), true)
  const vite = read("vite.web.config.ts")
  assert.match(vite, /resolveWebOutDir\(\)/)
  const dir = path.join(ROOT, "test", "e2e")
  const specs = readdirSync(dir).filter((name) => name.endsWith(".spec.ts"))
  assert.ok(specs.length >= 6)
  for (const spec of specs) {
    const source = readFileSync(path.join(dir, spec), "utf8")
    assert.match(source, /from "\.\/support\.ts"/, `${spec} imports the shared isolated artifact paths`)
    assert.doesNotMatch(source, /"dist",\s*"src",\s*"ui"/, `${spec} must not read the full build's dist/`)
    assert.doesNotMatch(source, /"dist",\s*"ui"/, `${spec} must not read the full build's dist/ui`)
    assert.doesNotMatch(source, /npm run build/, `${spec} must not trigger the full build`)
  }
})
