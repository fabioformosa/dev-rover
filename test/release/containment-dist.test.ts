import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { test } from "node:test"
import { containmentLauncherPath } from "../../src/adapters/containment.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

test("the containment launcher resolves from source and is required in the built artifact", () => {
  assert.equal(existsSync(containmentLauncherPath()), true)
  assert.match(containmentLauncherPath(), /containment-launcher\.ts$/)
  const build = readFileSync(path.join(ROOT, "scripts", "build.ts"), "utf8")
  assert.match(build, /"src\/adapters\/containment-launcher\.js"/)
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  assert.equal(pkg.scripts?.install, undefined, "no install step compiles or downloads a native helper")
  assert.equal(pkg.scripts?.postinstall, undefined, "no install-time native dependency")
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}).sort((left, right) => left.localeCompare(right)), ["@opencode/plugin", "ajv", "jsonata", "jsonc-parser", "zod"])
})

test("the compiled dist launcher runs and cleans descendants of a command started from dist", async () => {
  const out = tempDir("dev-rover-containment-dist-")
  const tsc = path.join(ROOT, "node_modules", "typescript", "bin", "tsc")
  const compile = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", out], {
    cwd: ROOT,
    encoding: "utf8",
  })
  assert.equal(compile.status, 0, `${compile.stdout}${compile.stderr}`)
  const builtLauncher = path.join(out, "src", "adapters", "containment-launcher.js")
  const builtContainment = path.join(out, "src", "adapters", "containment.js")
  assert.equal(existsSync(builtLauncher), true, "dist includes the containment launcher")
  assert.equal(existsSync(builtContainment), true)

  const dir = tempDir("dev-rover-containment-dist-run-")
  const marker = path.join(dir, "survivor.marker")
  writeFileSync(path.join(dir, "linger.mjs"), [
    'import { writeFileSync } from "node:fs"',
    "const [marker, delay] = process.argv.slice(2)",
    "setTimeout(() => writeFileSync(marker, 'survived'), Number(delay))",
    "setTimeout(() => {}, 60_000)",
    "",
  ].join("\n"))
  writeFileSync(path.join(dir, "parent.mjs"), [
    'import { spawn } from "node:child_process"',
    "const [marker, delay] = process.argv.slice(2)",
    `spawn(process.execPath, [${JSON.stringify(path.join(dir, "linger.mjs"))}, marker, delay], { stdio: ["ignore", "inherit", "inherit"], detached: ${JSON.stringify(process.platform === "win32")} })`,
    "process.stdout.write('built stdout\\n')",
    "process.exit(0)",
    "",
  ].join("\n"))
  writeFileSync(path.join(dir, "run.mjs"), [
    `import { shell } from ${JSON.stringify(pathToFileURL(path.join(out, "src", "adapters", "exec.js")).href)}`,
    `import { containmentLauncherPath } from ${JSON.stringify(pathToFileURL(builtContainment).href)}`,
    'import { existsSync } from "node:fs"',
    "const [parent, marker] = process.argv.slice(2)",
    "if (!containmentLauncherPath().endsWith('.js')) process.exit(5)",
    `const result = await shell(\`node "\${parent}" "\${marker}" 1200\`, { cwd: ${JSON.stringify(dir)} })`,
    "if (result.code !== 0) process.exit(2)",
    "if (!result.stdout.includes('built stdout')) process.exit(3)",
    "const until = Date.now() + 2200",
    "while (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))",
    "if (existsSync(marker)) process.exit(4)",
    "",
  ].join("\n"))
  const run = spawnSync(process.execPath, [path.join(dir, "run.mjs"), path.join(dir, "parent.mjs"), marker], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`)
  assert.equal(existsSync(marker), false)
})
