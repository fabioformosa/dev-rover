import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import { resolveNodeExecutable, runContainedCommand } from "../../src/adapters/containment.ts"
import { exec, shell } from "../../src/adapters/exec.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const EXEC_MODULE = pathToFileURL(path.join(ROOT, "src", "adapters", "exec.ts")).href
const CONTAINMENT_MODULE = pathToFileURL(path.join(ROOT, "src", "adapters", "containment.ts")).href
// On Windows Node ends non-detached children when their parent exits, so a residual fixture detaches.
const DETACH_RESIDUAL = process.platform === "win32"

function write(dir: string, name: string, source: string): string {
  const file = path.join(dir, name)
  writeFileSync(file, source)
  return file
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForFile(file: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`)
    await wait(50)
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A lingering descendant that writes a marker after a delay and keeps running. */
function lingerScript(dir: string): string {
  return write(dir, "linger.mjs", [
    'import { writeFileSync } from "node:fs"',
    "const [marker, delay, pidFile] = process.argv.slice(2)",
    "if (pidFile) writeFileSync(pidFile, String(process.pid))",
    "setTimeout(() => writeFileSync(marker, 'survived'), Number(delay))",
    "setTimeout(() => {}, 60_000)",
    "",
  ].join("\n"))
}

/** A command that starts a lingering descendant (inheriting output) and exits or stays alive. */
function parentScript(dir: string, linger: string): string {
  return write(dir, "parent.mjs", [
    'import { spawn } from "node:child_process"',
    'import { existsSync } from "node:fs"',
    "const [mode, marker, delay, exitCode, pidFile] = process.argv.slice(2)",
    `spawn(process.execPath, [${JSON.stringify(linger)}, marker, delay, pidFile ?? ''], { stdio: ["ignore", "inherit", "inherit"], detached: ${JSON.stringify(DETACH_RESIDUAL)} })`,
    "if (pidFile) {",
    "  const deadline = Date.now() + 5000",
    "  while (!existsSync(pidFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)",
    "}",
    "process.stdout.write('main stdout\\n')",
    "process.stderr.write('main stderr\\n')",
    "if (mode === 'exit') process.exit(Number(exitCode))",
    "setTimeout(() => {}, 60_000)",
    "",
  ].join("\n"))
}

describe("process containment", () => {
  it("terminates a timed-out command and its descendants before resolving, keeping timeout semantics", async () => {
    const dir = tempDir("dev-rover-contain-timeout-")
    const marker = path.join(dir, "survivor.marker")
    const linger = lingerScript(dir)
    const parent = parentScript(dir, linger)
    const started = Date.now()

    const pidFile = path.join(dir, "linger.pid")
    const result = await shell(`node ${JSON.stringify(parent)} stay ${JSON.stringify(marker)} 14000 0 ${JSON.stringify(pidFile)}`, { cwd: dir, timeout: 12_000 })

    assert.equal(result.killed, "timeout")
    assert.equal(result.code, 124)
    assert.equal(existsSync(pidFile), true, "the descendant was running when the timeout fired")
    assert.equal(alive(Number(readFileSync(pidFile, "utf8"))), false, "the lingering descendant is gone")
    assert.ok(Date.now() - started < 30_000, "does not wait for descendants")
    await wait(4000)
    assert.equal(existsSync(marker), false, "no descendant wrote a marker after the timeout")
  })

  it("terminates an aborted command and its descendants before resolving, keeping abort semantics", async () => {
    const dir = tempDir("dev-rover-contain-abort-")
    const marker = path.join(dir, "survivor.marker")
    const linger = lingerScript(dir)
    const parent = parentScript(dir, linger)
    const pidFile = path.join(dir, "linger.pid")
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 12_000)

    const result = await shell(`node ${JSON.stringify(parent)} stay ${JSON.stringify(marker)} 14000 0 ${JSON.stringify(pidFile)}`, { cwd: dir, signal: controller.signal })

    assert.equal(result.killed, "aborted")
    assert.equal(result.code, 130)
    assert.equal(existsSync(pidFile), true, "the descendant was running when the abort fired")
    assert.equal(alive(Number(readFileSync(pidFile, "utf8"))), false, "the lingering descendant is gone")
    await wait(4000)
    assert.equal(existsSync(marker), false, "no descendant wrote a marker after the abort")
  })

  it("cleans residual descendants on normal exit while keeping stdout, stderr and the exit code", async () => {
    const dir = tempDir("dev-rover-contain-exit-")
    const marker = path.join(dir, "survivor.marker")
    const pidFile = path.join(dir, "linger.pid")
    const linger = lingerScript(dir)
    const parent = parentScript(dir, linger)

    const zero = await shell(`node ${JSON.stringify(parent)} exit ${JSON.stringify(marker)} 1200 0 ${JSON.stringify(pidFile)}`, { cwd: dir })
    assert.equal(zero.code, 0)
    assert.match(zero.stdout, /main stdout/)
    assert.match(zero.stderr, /main stderr/)
    assert.equal(zero.cleanupFailed, undefined)

    await waitForFile(pidFile)
    const pidFileTwo = path.join(dir, "linger-two.pid")
    const seven = await shell(`node ${JSON.stringify(parent)} exit ${JSON.stringify(marker)} 1200 7 ${JSON.stringify(pidFileTwo)}`, { cwd: dir })
    assert.equal(seven.code, 7)
    assert.match(seven.stdout, /main stdout/)
    assert.match(seven.stderr, /main stderr/)
    await waitForFile(pidFileTwo)

    await wait(2000)
    assert.equal(existsSync(marker), false, "residual descendants were terminated before the call resolved")
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"))
      assert.equal(alive(pid), false, "the lingering descendant is gone")
    }
  })

  it("preserves complete captured stdout and stderr when a command writes large output", async () => {
    const dir = tempDir("dev-rover-contain-output-")
    const script = write(dir, "volume.mjs", [
      'process.stdout.write("a".repeat(2_000_000) + "\\nSTDOUT-END\\n")',
      'process.stderr.write("b".repeat(2_000_000) + "\\nSTDERR-END\\n")',
      "",
    ].join("\n"))
    const result = await shell(`node ${JSON.stringify(script)}`, { cwd: dir })
    assert.equal(result.code, 0)
    assert.equal(result.stdout.length, 2_000_000 + 1 + "STDOUT-END\n".length)
    assert.ok(result.stdout.endsWith("STDOUT-END\n"), "the trailing stdout chunk was not captured")
    assert.equal(result.stderr.length, 2_000_000 + 1 + "STDERR-END\n".length)
    assert.ok(result.stderr.endsWith("STDERR-END\n"), "the trailing stderr chunk was not captured")
  })

  it("settles with a cleanup failure when the launcher exits without a result and kills its unit", async () => {
    const dir = tempDir("dev-rover-contain-launcher-crash-")
    const marker = path.join(dir, "survivor.marker")
    const linger = lingerScript(dir)
    const parent = parentScript(dir, linger)
    const pidFile = path.join(dir, "linger.pid")
    const result = await shell(`node ${JSON.stringify(parent)} stay ${JSON.stringify(marker)} 3500 0 ${JSON.stringify(pidFile)}`, {
      cwd: dir,
      env: { DEV_ROVER_CONTAINMENT_TEST_LAUNCHER_CRASH: pidFile },
      timeout: 60_000,
    })
    assert.equal(result.cleanupFailed, true)
    assert.notEqual(result.code, 0, "the call does not report success when the launcher dies without a result")
    assert.match(result.cleanupDiagnostic ?? "", /launcher/)
    assert.equal(existsSync(pidFile), true, "the descendant was running before the launcher crashed")
    const pid = Number(readFileSync(pidFile, "utf8"))
    await wait(4000)
    assert.equal(alive(pid), false, "the dead launcher's unit was terminated")
    assert.equal(existsSync(marker), false, "no descendant of the dead launcher wrote a marker")
  })

  it("reports an unconfirmed cleanup as a failure with a diagnostic naming the original exit code", async () => {
    const dir = tempDir("dev-rover-contain-cleanup-fail-")
    const env = { DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE: "1" }

    const zero = await shell('node -e "console.log(\'ok\')"', { cwd: dir, env })
    assert.equal(zero.cleanupFailed, true)
    assert.notEqual(zero.code, 0, "a command that exited 0 does not report success when cleanup failed")
    assert.equal(zero.originalCode, 0)
    assert.match(zero.cleanupDiagnostic ?? "", /original exit code 0/)

    const seven = await shell('node -e "process.exit(7)"', { cwd: dir, env })
    assert.equal(seven.cleanupFailed, true)
    assert.equal(seven.code, 7, "the main command's non-zero exit code is preserved")
    assert.match(seven.cleanupDiagnostic ?? "", /original exit code 7/)
  })

  it("kills active units and their descendants when the owning process is killed hard", async () => {
    const dir = tempDir("dev-rover-contain-owner-death-")
    const marker = path.join(dir, "survivor.marker")
    const started = path.join(dir, "started.marker")
    const linger = lingerScript(dir)
    const active = write(dir, "active.mjs", [
      'import { spawn } from "node:child_process"',
      'import { existsSync, writeFileSync } from "node:fs"',
      "const [linger, marker, started, pidFile] = process.argv.slice(2)",
      `spawn(process.execPath, [linger, marker, '4000', pidFile], { stdio: 'ignore', detached: ${JSON.stringify(DETACH_RESIDUAL)} })`,
      "const deadline = Date.now() + 5000",
      "while (!existsSync(pidFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)",
      "writeFileSync(started, 'started')",
      "setTimeout(() => {}, 60_000)",
      "",
    ].join("\n"))
    const owner = write(dir, "owner.mjs", [
      `import { shell } from ${JSON.stringify(EXEC_MODULE)}`,
      `const result = await shell(\`node \${JSON.stringify(${JSON.stringify(active)})} \${JSON.stringify(${JSON.stringify(linger)})} \${JSON.stringify(${JSON.stringify(marker)})} \${JSON.stringify(${JSON.stringify(started)})} \${JSON.stringify(${JSON.stringify(path.join(dir, "linger.pid"))})}\`, { cwd: ${JSON.stringify(dir)}, timeout: 60_000 })`,
      "process.exit(result.code)",
      "",
    ].join("\n"))

    const child: ChildProcess = spawn(process.execPath, [owner], { cwd: dir, stdio: "ignore", windowsHide: true })
    try {
      await waitForFile(started)
      child.kill("SIGKILL")
      await new Promise<void>((resolve) => child.once("exit", () => resolve()))
      await wait(4500)
      assert.equal(existsSync(marker), false, "no descendant remained to write a marker after the owner died")
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
  })

  it("kills nested units when their outer owner is killed hard", async () => {
    const dir = tempDir("dev-rover-contain-nested-")
    const marker = path.join(dir, "survivor.marker")
    const started = path.join(dir, "started.marker")
    const linger = lingerScript(dir)
    const active = write(dir, "nested-active.mjs", [
      'import { spawn } from "node:child_process"',
      'import { existsSync, writeFileSync } from "node:fs"',
      "const [linger, marker, started, pidFile] = process.argv.slice(2)",
      `spawn(process.execPath, [linger, marker, '4000', pidFile], { stdio: 'ignore', detached: ${JSON.stringify(DETACH_RESIDUAL)} })`,
      "const deadline = Date.now() + 5000",
      "while (!existsSync(pidFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)",
      "writeFileSync(started, 'started')",
      "setTimeout(() => {}, 60_000)",
      "",
    ].join("\n"))
    const nested = write(dir, "nested.mjs", [
      `import { shell } from ${JSON.stringify(EXEC_MODULE)}`,
      `await shell(\`node \${JSON.stringify(${JSON.stringify(active)})} \${JSON.stringify(${JSON.stringify(linger)})} \${JSON.stringify(${JSON.stringify(marker)})} \${JSON.stringify(${JSON.stringify(started)})} \${JSON.stringify(${JSON.stringify(path.join(dir, "linger.pid"))})}\`, { cwd: ${JSON.stringify(dir)}, timeout: 60_000 })`,
      "",
    ].join("\n"))
    const owner = write(dir, "owner.mjs", [
      `import { shell } from ${JSON.stringify(EXEC_MODULE)}`,
      `await shell(\`node \${JSON.stringify(${JSON.stringify(nested)})}\`, { cwd: ${JSON.stringify(dir)}, timeout: 60_000 })`,
      "",
    ].join("\n"))

    const child: ChildProcess = spawn(process.execPath, [owner], { cwd: dir, stdio: "ignore", windowsHide: true })
    try {
      await waitForFile(started)
      child.kill("SIGKILL")
      await new Promise<void>((resolve) => child.once("exit", () => resolve()))
      await wait(4500)
      assert.equal(existsSync(marker), false, "a nested unit's descendant survived its outer owner's death")
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
  })

  it("does not wrap direct exec calls in containment", async () => {
    const dir = tempDir("dev-rover-contain-exec-")
    const marker = path.join(dir, "survivor.marker")
    const pidFile = path.join(dir, "linger.pid")
    const linger = lingerScript(dir)
    const parent = parentScript(dir, linger)
    const result = await exec(process.execPath, [parent, "exit", marker, "1200", "0", pidFile], { cwd: dir })
    assert.equal(result.code, 0)
    await waitForFile(pidFile)
    const pid = Number(readFileSync(pidFile, "utf8"))
    try {
      // Direct exec leaves the descendant in its own group; it survives the call itself.
      const deadline = Date.now() + 3_000
      while (!existsSync(marker) && Date.now() < deadline) await wait(50)
      assert.equal(existsSync(marker), true, "direct exec is deliberately not contained")
    } finally {
      if (alive(pid)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // Already gone.
        }
      }
    }
  })

  it("runContainedCommand returns raw exit details for wrappers", async () => {
    const dir = tempDir("dev-rover-contain-wrapper-")
    const result = await runContainedCommand({ shell: false, file: process.execPath, args: ["-e", "process.exit(3)"], cwd: dir })
    assert.equal(result.code, 3)
    assert.equal(result.exitCode, 3)
    assert.equal(result.cleanupFailed, undefined)
  })

  it("uses process.execPath directly when it is a Node executable", () => {
    const nodePath = path.join(path.sep, "opt", "nodejs", "node.exe")
    assert.equal(resolveNodeExecutable({ execPath: nodePath, env: { PATH: "" }, isFile: () => false }), nodePath)
  })

  it("resolves a Node executable from PATH when the host executable is not Node", () => {
    const dir = tempDir("dev-rover-node-resolve-")
    const bin = path.join(dir, "bin")
    mkdirSync(bin, { recursive: true })
    const expected = path.join(bin, process.platform === "win32" ? "node.exe" : "node")
    writeFileSync(expected, "")
    const missing = path.join(dir, "missing")
    const found = resolveNodeExecutable({
      execPath: path.join(dir, "opencode-cli.exe"),
      env: { Path: `${missing}${path.delimiter}"${bin}"` },
      platform: process.platform,
    })
    assert.equal(found, expected)
  })

  it("fails clearly when the host executable is not Node and PATH has no Node executable", () => {
    const execPath = "/opt/opencode/opencode-cli.exe"
    assert.throws(
      () => resolveNodeExecutable({ execPath, env: { PATH: "" }, platform: "linux", isFile: () => false }),
      /Node\.js executable not found.*opencode-cli\.exe/,
    )
  })

  it("starts containment from a non-Node host executable using Node found on PATH", async () => {
    const dir = tempDir("dev-rover-contain-host-executable-")
    const command = `node -e "process.stdout.write('host-runtime-ok')"`
    const owner = write(dir, "owner.mjs", [
      'process.execPath = "/opt/opencode/opencode-cli.exe"',
      `const { shell } = await import(${JSON.stringify(EXEC_MODULE)})`,
      `const result = await shell(${JSON.stringify(command)}, { cwd: ${JSON.stringify(dir)} })`,
      "process.stdout.write(JSON.stringify(result))",
      "",
    ].join("\n"))
    const child = spawnSync(process.execPath, [owner], { cwd: dir, encoding: "utf8", timeout: 60_000, windowsHide: true })
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout) as { code: number; stdout: string; cleanupFailed?: boolean }
    assert.equal(result.code, 0)
    assert.match(result.stdout, /host-runtime-ok/)
    assert.equal(result.cleanupFailed, undefined)
  })

  it("contains a direct script entry from a non-Node host executable using Node found on PATH", () => {
    const dir = tempDir("dev-rover-contain-entry-")
    const entry = write(dir, "entry.mjs", [
      `import { ensureContainedEntry } from ${JSON.stringify(CONTAINMENT_MODULE)}`,
      'process.execPath = "/opt/opencode/opencode-cli.exe"',
      "await ensureContainedEntry(import.meta.url, [])",
      'process.stdout.write("entry-ran\\n")',
      "",
    ].join("\n"))
    const child = spawnSync(process.execPath, [entry], { cwd: dir, encoding: "utf8", timeout: 60_000, windowsHide: true })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, "entry-ran\n")
  })

  it("runs containment without a Node IPC channel between owner and launcher", () => {
    const dir = tempDir("dev-rover-contain-no-ipc-")
    const spawnLog = path.join(dir, "spawn.log")
    const preload = write(dir, "strip-ipc.mjs", [
      'import { appendFileSync } from "node:fs"',
      'import { createRequire } from "node:module"',
      "const require = createRequire(import.meta.url)",
      'const childProcess = require("node:child_process")',
      "const originalSpawn = childProcess.spawn",
      "childProcess.spawn = (command, args, options) => {",
      "  if (options && Array.isArray(options.stdio)) {",
      "    appendFileSync(process.env.STRIP_IPC_LOG, JSON.stringify(options.stdio) + '\\n')",
      "    options = { ...options, stdio: options.stdio.filter((entry) => entry !== 'ipc') }",
      "  }",
      "  return originalSpawn(command, args, options)",
      "}",
      "",
    ].join("\n"))
    const command = `node -e "process.stdout.write('no-ipc-ok')"`
    const owner = write(dir, "owner.mjs", [
      `const { shell } = await import(${JSON.stringify(EXEC_MODULE)})`,
      `const result = await shell(${JSON.stringify(command)}, { cwd: ${JSON.stringify(dir)} })`,
      "process.stdout.write(JSON.stringify(result))",
      "",
    ].join("\n"))
    const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, owner], {
      cwd: dir,
      env: { ...process.env, STRIP_IPC_LOG: spawnLog },
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    })
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout) as { code: number; stdout: string; cleanupFailed?: boolean }
    assert.equal(result.code, 0)
    assert.match(result.stdout, /no-ipc-ok/)
    assert.equal(result.cleanupFailed, undefined)
    const logged = readFileSync(spawnLog, "utf8")
    assert.ok(logged.length > 0, "the preload observed the launcher spawn")
    assert.doesNotMatch(logged, /"ipc"/, "the launcher is started without a Node IPC channel")
  })
})
