/**
 * Dependencies from scratch: `rm -rf node_modules && npm ci`, in one command on every platform.
 *
 * The deletion is the part worth scripting. Windows refuses to remove a file another process still
 * holds, and `rm -rf` there leaves a half-removed `node_modules` behind: every later `npm install`
 * then dies on EPERM/ENOTEMPTY, and a package that was mid-unpack (a `typescript` without `lib/`)
 * keeps answering `npm ls` while the build cannot find it. `rmSync` retries a locked entry instead
 * of failing on the first one, and the install only starts once the folder is really gone.
 *
 * Launch it by hand while nothing of this checkout is running: an OpenCode instance loading the
 * plugin, a dev server, an editor indexing the tree.
 */
import { spawnSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const MODULES = path.join(ROOT, "node_modules")

/** npm's own entry point, as npm hands it to the script it runs: no shell, no `.cmd` on Windows. */
const NPM_CLI = process.env.npm_execpath
/** The executable npm installs on each platform, used when the script is not run through npm. */
const NPM = process.platform === "win32" ? "npm.cmd" : "npm"

function fail(message: string): never {
  console.error(`reinstall: ${message}`)
  process.exit(1)
}

console.log("reinstall: removing node_modules")
rmSync(MODULES, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
if (existsSync(MODULES)) {
  fail("node_modules is still there — close the editor, any dev server and the OpenCode instance loading this checkout, then run it again")
}

console.log("reinstall: npm ci")
/** npm's own entry point when npm runs the script; without it, the platform's executable. */
const cli = NPM_CLI !== undefined && existsSync(NPM_CLI) ? NPM_CLI : undefined
const install = cli !== undefined
  ? spawnSync(process.execPath, [cli, "ci"], { cwd: ROOT, stdio: "inherit" })
  : spawnSync(NPM, ["ci"], { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" })

if (install.error) fail(`cannot run npm ci: ${install.error.message}`)
if (install.status !== 0) fail(`npm ci exited with status ${install.status}`)
console.log("reinstall: node_modules ready")
