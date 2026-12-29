import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const EXEC_MODULE = pathToFileURL(path.join(ROOT, "src", "adapters", "exec.ts")).href
const WINDOWS_JOB_MODULE = pathToFileURL(path.join(ROOT, "src", "adapters", "containment-windows-job.ts")).href
const RUN_CONTAINED = fileURLToPath(new URL("../../scripts/run-contained.ts", import.meta.url))

function writeFile(file: string, source: string, executable = false): string {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, source)
  if (executable) chmodSync(file, 0o755)
  return file
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`)
    await wait(25)
  }
}

async function waitForGone(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (alive(pid) && Date.now() < deadline) await wait(25)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A POSIX script standing in for the compiled .NET helper; it follows the launcher's file protocol. */
function fakeHelperSource(): string {
  return [
    'import { existsSync, writeFileSync } from "node:fs"',
    "const resultFile = process.env.DEV_ROVER_CONTAINMENT_JOB_RESULT",
    "const killFile = process.env.DEV_ROVER_CONTAINMENT_JOB_KILL",
    "const startedFile = process.env.DEV_ROVER_CONTAINMENT_JOB_STARTED",
    'const mode = process.env.FAKE_HELPER_MODE || "ok"',
    'const force = process.env.DEV_ROVER_CONTAINMENT_JOB_FORCE_FAIL === "1"',
    'if (startedFile) writeFileSync(startedFile, "")',
    "if (process.env.FAKE_HELPER_PID) writeFileSync(process.env.FAKE_HELPER_PID, String(process.pid))",
    "if (process.env.FAKE_HELPER_STDOUT) process.stdout.write(process.env.FAKE_HELPER_STDOUT)",
    "function finish(exitCode, killed) {",
    '  if (mode === "missing-result") process.exit(0)',
    '  if (mode === "wait-kill" && killed && process.env.FAKE_HELPER_KILL_MARKER) writeFileSync(process.env.FAKE_HELPER_KILL_MARKER, "killed")',
    "  writeFileSync(resultFile, JSON.stringify({",
    "    exitCode,",
    "    signal: null,",
    "    cleanupFailed: force,",
    '    ...(force ? { cleanupDiagnostic: "fake cleanup could not be confirmed" } : {}),',
    "  }))",
    "  process.exit(0)",
    "}",
    'if (mode === "wait-kill") {',
    "  const deadline = Date.now() + 30000",
    "  const timer = setInterval(() => {",
    "    if (existsSync(killFile)) { clearInterval(timer); finish(null, true) }",
    "    else if (Date.now() > deadline) { clearInterval(timer); finish(null, false) }",
    "  }, 10)",
    "} else {",
    '  const code = mode === "exit-7" ? 7 : 0',
    "  setTimeout(() => finish(code, false), 25)",
    "}",
    "",
  ].join("\n")
}

interface FakeWindows {
  systemRoot: string
  preload: string
  cache: string
}

/** Installs an executable fake csc.exe and a --import platform shim for a fixture directory. */
function installFakeWindows(dir: string): FakeWindows {
  const systemRoot = path.join(dir, "windows")
  const compilerDir = path.join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319")
  const compilerScript = path.join(compilerDir, "fake-csc.mjs")
  const compilerSource = [
    'import { chmodSync, writeFileSync } from "node:fs"',
    "const outArg = process.argv.slice(2).find((arg) => arg.startsWith('/out:'))",
    "if (process.env.FAKE_CSC_FAIL === '1') { process.stderr.write('fake csc failure\\n'); process.exit(1) }",
    "if (!outArg) process.exit(2)",
    "const out = outArg.slice(5)",
    `const helperScript = ${JSON.stringify(fakeHelperSource())}`,
    'writeFileSync(`${out}.mjs`, helperScript)',
    'writeFileSync(out, `#!/bin/sh\\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(out + ".mjs")} "$@"\\n`)',
    "chmodSync(out, process.env.FAKE_HELPER_KIND === 'unexecutable' ? 0o644 : 0o755)",
    "",
  ].join("\n")
  writeFile(compilerScript, compilerSource)
  writeFile(path.join(compilerDir, "csc.exe"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(compilerScript)} "$@"\n`, true)
  const preload = path.join(dir, "fake-win32.mjs")
  writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "win32", configurable: true })\n')
  const cache = path.join(dir, "cache")
  mkdirSync(cache, { recursive: true })
  return { systemRoot, preload, cache }
}

function launcherEnv(fake: FakeWindows, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_OPTIONS: `--import ${pathToFileURL(fake.preload).href}`,
    SystemRoot: fake.systemRoot,
    TMPDIR: fake.cache,
    TEMP: fake.cache,
    TMP: fake.cache,
    ...overrides,
  }
}

let runCounter = 0

/** Runs shell() in a fixture process whose launcher sees a simulated Windows platform. */
function runShellThroughWindowsManager(
  dir: string,
  fake: FakeWindows,
  options: { timeout?: number } = {},
  env: Record<string, string> = {},
): { code: number | null; stderr: string; result: Record<string, unknown> | undefined } {
  const runner = writeFile(path.join(dir, "run-shell.mjs"), [
    `import { shell } from ${JSON.stringify(EXEC_MODULE)}`,
    'import { writeFileSync } from "node:fs"',
    "const [outFile, optionsJson] = process.argv.slice(2)",
    "const options = JSON.parse(optionsJson)",
    "const result = await shell('fake command', options)",
    "writeFileSync(outFile, JSON.stringify(result))",
    "",
  ].join("\n"))
  const outFile = path.join(dir, `shell-result-${++runCounter}.json`)
  const payload = JSON.stringify({ cwd: dir, timeout: 60_000, env: launcherEnv(fake, env), ...options })
  const child = spawnSync(process.execPath, [runner, outFile, payload], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  })
  const result = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) as Record<string, unknown> : undefined
  return { code: child.status, stderr: child.stderr, result }
}

function runHelperLookup(dir: string, fake: FakeWindows, env: Record<string, string> = {}): ReturnType<typeof spawnSync> {
  const script = writeFile(path.join(dir, "lookup-helper.mjs"), [
    `import { windowsJobHelperPath } from ${JSON.stringify(WINDOWS_JOB_MODULE)}`,
    'import { existsSync } from "node:fs"',
    "try {",
    "  const first = windowsJobHelperPath()",
    "  const second = windowsJobHelperPath()",
    "  process.stdout.write(JSON.stringify({ first, second, exists: existsSync(first) }))",
    "} catch (error) {",
    "  process.stdout.write(`ERROR:${error instanceof Error ? error.message : String(error)}`)",
    "}",
    "",
  ].join("\n"))
  return spawnSync(process.execPath, [script], {
    cwd: dir,
    env: { ...process.env, SystemRoot: fake.systemRoot, TMPDIR: fake.cache, TEMP: fake.cache, TMP: fake.cache, ...env },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  })
}

// These scenarios simulate the Windows manager on POSIX: a fake csc.exe produces a Node script that
// speaks the helper's result/kill/started file protocol, so the manager protocol is covered on Linux CI.
if (process.platform !== "win32") {
  describe("Windows containment manager protocol", { concurrency: true }, () => {
    it("runs a command through the helper and preserves output and exit code", () => {
      const dir = tempDir("dev-rover-win-manager-ok-")
      const fake = installFakeWindows(dir)
      const run = runShellThroughWindowsManager(dir, fake, {}, { FAKE_HELPER_MODE: "exit-7", FAKE_HELPER_STDOUT: "windows helper stdout\n" })

      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.result?.code, 7, JSON.stringify(run))
      assert.match(String(run.result?.stdout), /windows helper stdout/)
      assert.equal(run.result?.cleanupFailed, undefined)
    })

    it("reports a helper cleanup failure with the original exit code", () => {
      const dir = tempDir("dev-rover-win-manager-cleanup-")
      const fake = installFakeWindows(dir)
      const run = runShellThroughWindowsManager(dir, fake, {}, {
        FAKE_HELPER_MODE: "ok",
        DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE: "1",
      })

      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.result?.cleanupFailed, true)
      assert.notEqual(run.result?.code, 0)
      assert.equal(run.result?.originalCode, 0)
      assert.match(String(run.result?.cleanupDiagnostic), /original exit code 0/)
    })

    it("kills the unit on timeout through the kill file and keeps timeout semantics", () => {
      const dir = tempDir("dev-rover-win-manager-timeout-")
      const fake = installFakeWindows(dir)
      const marker = path.join(dir, "killed.marker")
      const pidFile = path.join(dir, "helper.pid")
      const run = runShellThroughWindowsManager(dir, fake, { timeout: 300 }, {
        FAKE_HELPER_MODE: "wait-kill",
        FAKE_HELPER_KILL_MARKER: marker,
        FAKE_HELPER_PID: pidFile,
      })

      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.result?.killed, "timeout")
      assert.equal(run.result?.code, 124)
      assert.equal(existsSync(marker), true, "the manager asked the helper to terminate the unit")
      if (existsSync(pidFile)) assert.equal(alive(Number(readFileSync(pidFile, "utf8"))), false, "the helper exited")
    })

    it("reports a missing helper result as an unconfirmed cleanup", () => {
      const dir = tempDir("dev-rover-win-manager-no-result-")
      const fake = installFakeWindows(dir)
      const run = runShellThroughWindowsManager(dir, fake, {}, { FAKE_HELPER_MODE: "missing-result" })

      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.result?.cleanupFailed, true)
      assert.notEqual(run.result?.code, 0)
      assert.match(String(run.result?.cleanupDiagnostic), /Windows containment helper did not report a result/)
    })

    it("reports a helper that cannot start as an unconfirmed cleanup", () => {
      const dir = tempDir("dev-rover-win-manager-spawn-error-")
      const fake = installFakeWindows(dir)
      const run = runShellThroughWindowsManager(dir, fake, {}, {
        FAKE_HELPER_MODE: "ok",
        FAKE_HELPER_KIND: "unexecutable",
      })

      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.result?.cleanupFailed, true)
      assert.notEqual(run.result?.code, 0)
      assert.match(String(run.result?.cleanupDiagnostic), /Windows containment helper could not start/)
    })

    it("fails cleanly when no compiler can build the helper", () => {
      const dir = tempDir("dev-rover-win-manager-no-compiler-")
      const fake = installFakeWindows(dir)
      const emptyRoot = path.join(dir, "empty-windows")
      mkdirSync(emptyRoot)
      const run = runShellThroughWindowsManager(dir, fake, {}, {
        SystemRoot: emptyRoot,
        FAKE_HELPER_MODE: "ok",
      })

      assert.equal(run.code, 0, run.stderr)
      assert.equal(run.result?.cleanupFailed, true)
      assert.notEqual(run.result?.code, 0)
      assert.match(String(run.result?.cleanupDiagnostic), /launcher exited without reporting a result/)
    })

    it("kills the active unit when the owner dies hard", async () => {
      const dir = tempDir("dev-rover-win-manager-owner-death-")
      const fake = installFakeWindows(dir)
      const marker = path.join(dir, "killed.marker")
      const pidFile = path.join(dir, "helper.pid")
      const ownerScript = writeFile(path.join(dir, "owner.mjs"), [
        `import { shell } from ${JSON.stringify(EXEC_MODULE)}`,
        "const options = JSON.parse(process.argv[2])",
        "await shell('fake command', options)",
        "",
      ].join("\n"))
      const payload = JSON.stringify({
        cwd: dir,
        timeout: 60_000,
        env: launcherEnv(fake, {
          FAKE_HELPER_MODE: "wait-kill",
          FAKE_HELPER_KILL_MARKER: marker,
          FAKE_HELPER_PID: pidFile,
        }),
      })
      const owner: ChildProcess = spawn(process.execPath, [ownerScript, payload], {
        cwd: dir,
        stdio: "ignore",
        windowsHide: true,
      })
      try {
        await waitForFile(pidFile, 20_000)
        const helperPid = Number(readFileSync(pidFile, "utf8"))
        try {
          owner.kill("SIGKILL")
          await new Promise<void>((resolve) => owner.once("exit", () => resolve()))
          await waitForFile(marker, 10_000)
          await waitForGone(helperPid, 5_000)
          assert.equal(alive(helperPid), false, "the helper was terminated after the owner died")
        } finally {
          if (alive(helperPid)) {
            try {
              process.kill(helperPid, "SIGKILL")
            } catch {
              // Already gone.
            }
          }
        }
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL")
      }
    })

    it("compiles the helper once and reuses the cached executable", () => {
      const dir = tempDir("dev-rover-win-helper-cache-")
      const fake = installFakeWindows(dir)
      const run = runHelperLookup(dir, fake)
      const parsed = JSON.parse(String(run.stdout)) as { first: string; second: string; exists: boolean }

      assert.equal(run.status, 0, String(run.stderr))
      assert.equal(parsed.exists, true)
      assert.equal(parsed.first, parsed.second)
      assert.match(parsed.first, /containment-job-[0-9a-f]+\.exe$/)
    })

    it("reports a failed helper compilation", () => {
      const dir = tempDir("dev-rover-win-helper-compile-fail-")
      const fake = installFakeWindows(dir)
      const run = runHelperLookup(dir, fake, { FAKE_CSC_FAIL: "1" })

      assert.equal(run.status, 0, String(run.stderr))
      assert.match(String(run.stdout), /^ERROR:could not build the Windows containment helper: fake csc failure/)
    })
  })
}

describe("run-contained wrapper usage", () => {
  it("exits with usage when the shell command, file or arguments are missing", () => {
    for (const args of [[], ["--shell"]]) {
      const result = spawnSync(process.execPath, [RUN_CONTAINED, ...args], { encoding: "utf8", timeout: 30_000, windowsHide: true })
      assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`)
      assert.match(result.stderr, /usage: run-contained\.ts --shell <command> \| <file> \[args\.\.\.\]/)
    }
  })

  it("runs a direct file command as a contained unit", () => {
    const dir = tempDir("dev-rover-run-contained-file-")
    const ok = path.join(dir, "ok.mjs")
    writeFileSync(ok, "process.exit(0)\n")
    const result = spawnSync(process.execPath, [RUN_CONTAINED, process.execPath, ok], {
      cwd: dir,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    })
    assert.equal(result.status, 0, result.stderr)
  })
})
