import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import { resolveExecutable } from "../../src/adapters/exec.ts"
import { tempDir } from "../support/temp.ts"
import { cookieOf, exchangeToken, portOf, request } from "./helpers.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function npmInvocation(): { command: string; prefix: string[] } {
  const candidates = [
    process.env.npm_execpath,
    path.resolve(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return { command: process.execPath, prefix: [candidate] }
  }
  return { command: resolveExecutable("npm"), prefix: [] }
}

function runNpm(args: string[], cwd: string, timeout = 900_000): string {
  const npm = npmInvocation()
  const result = spawnSync(npm.command, [...npm.prefix, ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    windowsHide: true,
  })
  assert.equal(result.status, 0, `npm ${args.join(" ")} failed:\n${result.stdout ?? ""}\n${result.stderr ?? ""}`)
  return result.stdout ?? ""
}

interface PackFile {
  readonly path: string
}

function unpackJson(output: string): unknown {
  const start = output.indexOf("[")
  assert.notEqual(start, -1, `npm pack printed no JSON: ${output}`)
  return JSON.parse(output.slice(start))
}

function normalizePackPath(file: string): string {
  return file.replaceAll("\\", "/").replace(/^package\//, "")
}

async function startInstalledServer(scriptPath: string, cwd: string): Promise<{ child: ReturnType<typeof spawn>; info: { url: string; assetRoot: string } }> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  const line = await new Promise<string>((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`installed server did not print its URL:\n${stdout}\n${stderr}`))
    }, 30_000)
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
      const newline = stdout.indexOf("\n")
      if (newline !== -1) {
        clearTimeout(timer)
        resolve(stdout.slice(0, newline))
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`installed server exited before printing its URL (${String(code)} ${String(signal)}):\n${stdout}\n${stderr}`))
    })
  })
  return { child, info: JSON.parse(line) as { url: string; assetRoot: string } }
}

async function stop(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve()
    }, 5_000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill()
  })
}

describe("packed distribution", { timeout: 1_500_000 }, () => {
  it("ships only built output and serves the authenticated shell after a production install", async () => {
    const build = spawnSync(process.execPath, ["scripts/build.ts"], { cwd: ROOT, encoding: "utf8", timeout: 600_000, windowsHide: true })
    assert.equal(build.status, 0, `build failed:\n${build.stdout}\n${build.stderr}`)

    const packDir = tempDir("dev-rover-pack-")
    const packOutput = runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], ROOT)
    const packed = unpackJson(packOutput) as Array<{ filename: string; files: PackFile[] }>
    const tarball = path.join(packDir, packed[0]!.filename)
    assert.ok(existsSync(tarball), `tarball missing: ${tarball}`)

    const paths = packed[0]!.files.map((file) => normalizePackPath(file.path))
    assert.ok(paths.includes("dist/ui/index.html"), "built index.html is packaged")
    assert.ok(paths.includes("dist/src/ui/server/index.js"), "compiled server entry is packaged")
    assert.ok(paths.includes("dist/src/index.js"), "compiled plugin entry is packaged")
    assert.ok(paths.some((file) => /^dist\/ui\/assets\/.+\.js$/.test(file)), "built JS asset is packaged")
    assert.ok(paths.some((file) => /^dist\/ui\/assets\/.+\.css$/.test(file)), "built CSS asset is packaged")

    const indexHtml = readFileSync(path.join(ROOT, "dist", "ui", "index.html"), "utf8")
    for (const match of indexHtml.matchAll(/\b(?:src|href)\s*=\s*["'](\/[^"']+)["']/g)) {
      const asset = match[1]!
      assert.ok(paths.includes(`dist/ui${asset}`), `referenced asset ${asset} is packaged`)
    }

    for (const forbiddenPrefix of ["web/", "test/", "src/", "scripts/", "tooling/"]) {
      assert.deepEqual(paths.filter((file) => file.startsWith(forbiddenPrefix)), [], `must not ship ${forbiddenPrefix}`)
    }
    const htmlFiles = paths.filter((file) => file.toLowerCase().endsWith(".html"))
    assert.deepEqual(htmlFiles, ["dist/ui/index.html"], "no mockup HTML or other pages are packaged")
    assert.equal(paths.some((file) => /\.test\.[cm]?[jt]sx?$/.test(file)), false, "no tests are packaged")
    for (const devFile of ["vite.web.config.ts", "vitest.web.config.ts", "playwright.config.ts", "web/tsconfig.json"]) {
      assert.equal(paths.includes(devFile), false, `${devFile} must not be packaged`)
    }
    assert.ok(paths.includes("CHANGELOG.md"))
    assert.ok(paths.includes("docs/reference.md"))

    const consumer = tempDir("dev-rover-consumer-")
    const repoPkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }
    writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, version: "1.0.0" }))
    runNpm(["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--prefer-offline", tarball], consumer)

    const installed = path.join(consumer, "node_modules", "dev-rover")
    assert.ok(existsSync(path.join(installed, "dist", "ui", "index.html")))
    for (const absent of ["react", "react-dom", "vite", "vitest", "@playwright", "@vitejs/plugin-react", "jsdom", "@testing-library"]) {
      assert.equal(existsSync(path.join(consumer, "node_modules", absent)), false, `${absent} must not be installed in production`)
    }

    const scriptPath = path.join(consumer, "serve-installed.mjs")
    writeFileSync(scriptPath, `
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveUiAssetRoot } from "./node_modules/dev-rover/dist/src/plugin/ui.js";
import { UiRuntime } from "./node_modules/dev-rover/dist/src/ui/server/index.js";
const pluginFile = path.resolve("node_modules/dev-rover/dist/src/plugin/ui.js");
const pkg = JSON.parse(readFileSync("node_modules/dev-rover/package.json", "utf8"));
const host = {
  project: { name: "installed-demo", directory: process.cwd() },
  version: pkg.version,
  assetRoot: resolveUiAssetRoot(pathToFileURL(pluginFile).href),
  openBrowser() {},
  registerDisposal() { return () => {}; },
};
const runtime = new UiRuntime(host);
const { url } = await runtime.open();
process.stdout.write(JSON.stringify({ url, assetRoot: host.assetRoot }) + "\\n");
process.on("SIGTERM", async () => { await runtime.dispose(); process.exit(0); });
setInterval(() => {}, 1000);
`)
    const { child, info } = await startInstalledServer(scriptPath, consumer)
    try {
      assert.equal(info.assetRoot, path.join(installed, "dist", "ui"), "assets resolve relative to the installed module")
      const port = portOf(info.url)
      const index = await request({ port, path: "/" })
      assert.equal(index.status, 200)
      assert.match(index.body, /<div id="root"><\/div>/)
      const scriptRef = /src="(\/assets\/[^"]+\.js)"/.exec(index.body)?.[1]
      assert.ok(scriptRef, "index references the built JS bundle")
      const asset = await request({ port, path: scriptRef })
      assert.equal(asset.status, 200)
      assert.match(String(asset.headers["content-type"]), /^text\/javascript/)

      const exchanged = await exchangeToken(info.url)
      assert.equal(exchanged.status, 200)
      assert.match(exchanged.setCookie, /HttpOnly/)
      const status = await request({ port, path: "/api/status", headers: { Cookie: exchanged.cookie } })
      assert.equal(status.status, 200)
      assert.deepEqual(status.json(), {
        project: { name: "installed-demo", directory: consumer },
        server: { version: repoPkg.version },
      })
      const cookie = cookieOf({ "set-cookie": [exchanged.setCookie] })
      assert.equal(cookie, exchanged.cookie)
    } finally {
      await stop(child)
    }
  })
})
