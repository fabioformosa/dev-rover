import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import path from "node:path"
import { PassThrough } from "node:stream"
import { describe, it } from "node:test"
import { ErrorEnvelopeSchema, PickFolderResponseSchema } from "../../src/ui/contracts/index.ts"
import {
  MACOS_DIALOG_INVOCATION,
  SystemFolderPicker,
  UiRuntime,
  UiServiceError,
  WINDOWS_DIALOG_INVOCATION,
  WINDOWS_LEGACY_DIALOG_INVOCATION,
  WINDOWS_MODERN_DIALOG_INVOCATION,
  linuxDialogInvocations,
  type DialogChild,
  type DialogInvocation,
  type DialogSpawn,
  type DialogSpawnOptions,
  type FolderPickerPort,
} from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeGitRepo, makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

class FakeDialogChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false

  kill(): boolean {
    this.killed = true
    this.complete(null, "", "", "SIGTERM")
    return true
  }

  complete(code: number | null, stdout = "", stderr = "", signal: NodeJS.Signals | null = null): void {
    if (stdout) this.stdout.end(stdout)
    if (stderr) this.stderr.end(stderr)
    queueMicrotask(() => this.emit("close", code, signal))
  }

  completeBytes(code: number | null, stdoutChunks: readonly Buffer[], signal: NodeJS.Signals | null = null): void {
    for (const chunk of stdoutChunks) this.stdout.write(chunk)
    this.stdout.end()
    queueMicrotask(() => this.emit("close", code, signal))
  }

  fail(code: string): void {
    queueMicrotask(() => this.emit("error", Object.assign(new Error(code), { code })))
  }
}

interface SpawnCall {
  readonly command: string
  readonly args: readonly string[]
  readonly options: DialogSpawnOptions
}

function createFakeSpawn(
  handler: (call: SpawnCall, child: FakeDialogChild, index: number) => void,
): { spawn: DialogSpawn; calls: SpawnCall[]; children: FakeDialogChild[] } {
  const calls: SpawnCall[] = []
  const children: FakeDialogChild[] = []
  const spawn: DialogSpawn = (command, args, options) => {
    const child = new FakeDialogChild()
    const call = { command, args: [...args], options }
    calls.push(call)
    children.push(child)
    const index = children.length - 1
    queueMicrotask(() => handler(call, child, index))
    return child as unknown as DialogChild
  }
  return { spawn, calls, children }
}

async function connect(runtime: UiRuntime): Promise<{ port: number; cookie: string; post(pathname: string, body?: unknown, options?: { cookie?: string; host?: string; origin?: string; method?: string }): Promise<ResponseResult> }> {
  const opened = await runtime.open()
  const { cookie } = await exchangeToken(opened.url)
  const port = portOf(opened.url)
  return {
    port,
    cookie,
    post(pathname, body, options = {}) {
      return request({
        port,
        method: options.method ?? "POST",
        path: pathname,
        ...(options.host ? { host: options.host } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
        headers: { Cookie: options.cookie ?? cookie },
        ...(body !== undefined ? { body: body as Record<string, unknown> } : {}),
      })
    },
  }
}

function runtimeFor(workspace: WorkspaceFixture, picker: FolderPickerPort): UiRuntime {
  return new UiRuntime(fakeHost(), {
    env: workspace.env,
    home: workspace.home,
    folderPicker: picker,
  })
}

function errorEnvelope(response: ResponseResult): { code: string; message: string; details?: Array<{ path: string; message: string }> } {
  return ErrorEnvelopeSchema.parse(response.json()).error
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition was not reached in time")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function decodedScript(invocation: DialogInvocation): string {
  return Buffer.from(invocation.args.at(-1)!, "base64").toString("utf16le")
}

describe("native folder dialog adapters", () => {
  it("invokes the fixed non-shell modern Windows Common Item Dialog and classifies its result", async () => {
    const selected = createFakeSpawn((_call, child) => child.complete(0, "C:\\work\\repo\r\n"))
    const picker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: selected.spawn })
    assert.deepEqual(await picker.pick(), { status: "selected", path: "C:\\work\\repo" })
    assert.equal(selected.calls.length, 1)
    assert.equal(selected.calls[0]!.command, WINDOWS_DIALOG_INVOCATION.command)
    assert.deepEqual(selected.calls[0]!.args, WINDOWS_DIALOG_INVOCATION.args)
    assert.deepEqual(selected.calls[0]!.args, WINDOWS_MODERN_DIALOG_INVOCATION.args)
    assert.equal(selected.calls[0]!.options.shell, false)
    assert.equal(selected.calls[0]!.options.windowsHide, true)
    assert.deepEqual(selected.calls[0]!.options.stdio, ["ignore", "pipe", "pipe"])
    const script = decodedScript(WINDOWS_MODERN_DIALOG_INVOCATION)
    assert.match(script, /IFileOpenDialog/)
    assert.match(script, /FOS_PICKFOLDERS/)
    assert.match(script, /\[System\.Text\.Encoding\]::UTF8\.GetBytes/)
    assert.doesNotMatch(script, /FolderBrowserDialog/)
    assert.ok(!selected.calls[0]!.args.some((arg) => arg.includes("C:\\work\\repo")), "no request path reaches the command line")

    const nonAsciiPath = "C:\\Utenti\\Città\\repo"
    const nonAsciiBytes = Buffer.from(`${nonAsciiPath}\r\n`, "utf8")
    const splitAt = nonAsciiBytes.indexOf(Buffer.from("à", "utf8")) + 1
    const unicode = createFakeSpawn((_call, child) => child.completeBytes(0, [nonAsciiBytes.subarray(0, splitAt), nonAsciiBytes.subarray(splitAt)]))
    const unicodePicker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: unicode.spawn })
    assert.deepEqual(await unicodePicker.pick(), { status: "selected", path: nonAsciiPath })
  })

  it("treats modern Windows cancellation as a normal result and never invokes the legacy fallback", async () => {
    const cancelled = createFakeSpawn((_call, child) => child.complete(0, "", ""))
    const cancelling = new SystemFolderPicker({ platform: "win32", env: {}, spawn: cancelled.spawn })
    assert.deepEqual(await cancelling.pick(), { status: "cancelled" })
    assert.equal(cancelled.calls.length, 1)
    assert.deepEqual(cancelled.calls[0]!.args, WINDOWS_MODERN_DIALOG_INVOCATION.args)
    assert.ok(!cancelled.calls.some((call) => JSON.stringify(call.args) === JSON.stringify(WINDOWS_LEGACY_DIALOG_INVOCATION.args)))
  })

  it("falls back to the legacy Windows Forms dialog only when the modern helper fails before showing", async () => {
    const fallback = createFakeSpawn((_call, child, index) => {
      if (index === 0) child.complete(2, "", "Add-Type failed")
      else child.complete(0, "C:\\work\\legacy\r\n")
    })
    const picker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: fallback.spawn })
    assert.deepEqual(await picker.pick(), { status: "selected", path: "C:\\work\\legacy" })
    assert.equal(fallback.calls.length, 2)
    assert.deepEqual(fallback.calls[0]!.args, WINDOWS_MODERN_DIALOG_INVOCATION.args)
    assert.deepEqual(fallback.calls[1]!.args, WINDOWS_LEGACY_DIALOG_INVOCATION.args)
    assert.equal(fallback.calls[1]!.options.shell, false)
    const legacyScript = decodedScript(WINDOWS_LEGACY_DIALOG_INVOCATION)
    assert.match(legacyScript, /System\.Windows\.Forms\.FolderBrowserDialog/)

    const missingModern = createFakeSpawn((_call, child, index) => {
      if (index === 0) child.fail("ENOENT")
      else child.complete(0, "C:\\work\\second\r\n")
    })
    const missingPicker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: missingModern.spawn })
    assert.deepEqual(await missingPicker.pick(), { status: "selected", path: "C:\\work\\second" })
    assert.deepEqual(missingModern.calls.map((call) => call.args), [
      WINDOWS_MODERN_DIALOG_INVOCATION.args,
      WINDOWS_LEGACY_DIALOG_INVOCATION.args,
    ])
  })

  it("returns PICKER_UNAVAILABLE without the legacy fallback when the modern dialog fails after showing", async () => {
    const postDisplay = createFakeSpawn((_call, child) => child.complete(3, "", "GetResult failed"))
    const failing = new SystemFolderPicker({ platform: "win32", env: {}, spawn: postDisplay.spawn })
    await assert.rejects(failing.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")
    assert.equal(postDisplay.calls.length, 1, "a post-display failure never spawns the legacy dialog")
    assert.deepEqual(postDisplay.calls[0]!.args, WINDOWS_MODERN_DIALOG_INVOCATION.args)
    const script = decodedScript(WINDOWS_MODERN_DIALOG_INVOCATION)
    assert.match(script, /exit 3/)
  })

  it("returns PICKER_UNAVAILABLE when both Windows dialogs fail", async () => {
    const bothFailed = createFakeSpawn((_call, child) => child.complete(1, "", "dialog failed"))
    const failing = new SystemFolderPicker({ platform: "win32", env: {}, spawn: bothFailed.spawn })
    await assert.rejects(failing.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")
    assert.equal(bothFailed.calls.length, 2)
    assert.deepEqual(bothFailed.calls.map((call) => call.args), [
      WINDOWS_MODERN_DIALOG_INVOCATION.args,
      WINDOWS_LEGACY_DIALOG_INVOCATION.args,
    ])

    const missing = createFakeSpawn((_call, child) => child.fail("ENOENT"))
    const missingPicker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: missing.spawn })
    await assert.rejects(missingPicker.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")
    assert.equal(missing.calls.length, 2)
  })

  it("invokes the fixed macOS osascript dialog and treats the user cancellation as a normal result", async () => {
    const selected = createFakeSpawn((_call, child) => child.complete(0, "/Users/me/dev/repo\n"))
    const picker = new SystemFolderPicker({ platform: "darwin", env: {}, spawn: selected.spawn })
    assert.deepEqual(await picker.pick(), { status: "selected", path: "/Users/me/dev/repo" })
    assert.equal(selected.calls[0]!.command, MACOS_DIALOG_INVOCATION.command)
    assert.deepEqual(selected.calls[0]!.args, MACOS_DIALOG_INVOCATION.args)
    assert.equal(selected.calls[0]!.options.shell, false)

    const cancelled = createFakeSpawn((_call, child) => child.complete(1, "", "execution error: User canceled. (-128)"))
    const cancelling = new SystemFolderPicker({ platform: "darwin", env: {}, spawn: cancelled.spawn })
    assert.deepEqual(await cancelling.pick(), { status: "cancelled" })

    const failed = createFakeSpawn((_call, child) => child.complete(1, "", "osascript: not permitted"))
    const failing = new SystemFolderPicker({ platform: "darwin", env: {}, spawn: failed.spawn })
    await assert.rejects(failing.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")
  })

  it("uses zenity or falls back to kdialog on Linux, rejects headless/unavailable platforms and never passes request input", async () => {
    const home = path.join("tmp", "home", "me")
    const expected = linuxDialogInvocations(home)
    const zenity = createFakeSpawn((_call, child) => child.complete(0, "/projects/projects/repo\n"))
    const picker = new SystemFolderPicker({ platform: "linux", env: { DISPLAY: ":0" }, home, spawn: zenity.spawn })
    assert.deepEqual(await picker.pick(), { status: "selected", path: "/projects/projects/repo" })
    assert.equal(zenity.calls[0]!.command, "zenity")
    assert.deepEqual(zenity.calls[0]!.args, expected[0]!.args)
    assert.equal(zenity.calls[0]!.options.shell, false)

    const cancelled = createFakeSpawn((_call, child) => child.complete(1, "", ""))
    const cancelling = new SystemFolderPicker({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" }, home, spawn: cancelled.spawn })
    assert.deepEqual(await cancelling.pick(), { status: "cancelled" })

    const fallback = createFakeSpawn((_call, child, index) => {
      if (index === 0) child.fail("ENOENT")
      else child.complete(0, "/projects/kdialog-choice\n")
    })
    const withFallback = new SystemFolderPicker({ platform: "linux", env: { DISPLAY: ":0" }, home, spawn: fallback.spawn })
    assert.deepEqual(await withFallback.pick(), { status: "selected", path: "/projects/kdialog-choice" })
    assert.deepEqual(fallback.calls.map((call) => call.command), ["zenity", "kdialog"])
    assert.deepEqual(fallback.calls[1]!.args, expected[1]!.args)

    const missingBoth = createFakeSpawn((_call, child) => child.fail("ENOENT"))
    const unavailable = new SystemFolderPicker({ platform: "linux", env: { DISPLAY: ":0" }, home, spawn: missingBoth.spawn })
    await assert.rejects(unavailable.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")

    const headlessCalls = createFakeSpawn((_call, child) => child.complete(0, "/projects/never\n"))
    const headless = new SystemFolderPicker({ platform: "linux", env: {}, home, spawn: headlessCalls.spawn })
    await assert.rejects(headless.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")
    assert.equal(headlessCalls.calls.length, 0, "headless Linux never spawns a helper")

    const unsupportedCalls = createFakeSpawn((_call, child) => child.complete(0, "/projects/never\n"))
    const unsupported = new SystemFolderPicker({ platform: "freebsd", env: {}, spawn: unsupportedCalls.spawn })
    await assert.rejects(unsupported.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 503 && error.code === "PICKER_UNAVAILABLE")
    assert.equal(unsupportedCalls.calls.length, 0)
  })

  it("allows one dialog at a time and rejects a concurrent picker call with PICKER_BUSY", async () => {
    const fake = createFakeSpawn((_call, child, index) => {
      if (index === 1) child.complete(0, "/projects/second\n")
    })
    const picker = new SystemFolderPicker({ platform: "linux", env: { DISPLAY: ":0" }, home: "/projects/home", spawn: fake.spawn })
    const first = picker.pick()
    await assert.rejects(picker.pick(), (error: unknown) => error instanceof UiServiceError && error.status === 409 && error.code === "PICKER_BUSY")
    fake.children[0]!.complete(0, "/projects/first\n")
    assert.deepEqual(await first, { status: "selected", path: "/projects/first" })
    assert.deepEqual(await picker.pick(), { status: "selected", path: "/projects/second" })
  })

  it("kills the open child dialog on disposal and accepts no further picker calls", async () => {
    const fake = createFakeSpawn(() => {})
    const picker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: fake.spawn })
    const pending = picker.pick()
    const outcome = pending.then(() => undefined, (error: unknown) => error)
    await waitFor(() => fake.children.length === 1)
    await picker.dispose()
    assert.equal(fake.children[0]!.killed, true)
    assert.equal(fake.children.length, 1, "disposal never falls back to another dialog")
    const error = await outcome
    assert.ok(error instanceof UiServiceError && error.code === "PICKER_UNAVAILABLE")
    await assert.rejects(picker.pick(), (reason: unknown) => reason instanceof UiServiceError && reason.code === "PICKER_UNAVAILABLE")
  })
})

describe("POST /api/folders/pick", () => {
  it("requires the session cookie, exact Host/Origin and no body or query, then returns selected or cancelled", async () => {
    const workspace = makeWorkspace()
    const repo = path.join(workspace.work, "picked-repo")
    makeGitRepo(repo)
    const results = [{ status: "selected" as const, path: repo }, { status: "cancelled" as const }]
    let calls = 0
    const picker: FolderPickerPort = {
      async pick() {
        calls++
        return results.shift() ?? { status: "cancelled" }
      },
      async dispose() {},
    }
    const runtime = runtimeFor(workspace, picker)
    try {
      const opened = await runtime.open()
      const port = portOf(opened.url)
      const { cookie } = await exchangeToken(opened.url)
      assert.equal((await request({ port, method: "POST", path: "/api/folders/pick" })).status, 401)
      assert.equal((await request({ port, method: "POST", path: "/api/folders/pick", headers: { Cookie: cookie }, host: "localhost" })).status, 403)
      assert.equal((await request({ port, method: "POST", path: "/api/folders/pick", headers: { Cookie: cookie }, origin: "http://evil.test" })).status, 403)
      assert.equal(calls, 0, "rejected requests never open a dialog")

      const api = await connect(runtime)
      const get = await api.post("/api/folders/pick", undefined, { method: "GET" })
      assert.equal(get.status, 405)
      assert.equal(get.headers.allow, "POST")
      const query = await api.post("/api/folders/pick?path=%2Ftmp")
      assert.equal(query.status, 400)
      assert.equal(errorEnvelope(query).code, "VALIDATION_ERROR")
      const body = await api.post("/api/folders/pick", { path: "/projects/input", command: "calc" })
      assert.equal(body.status, 400)
      assert.equal(errorEnvelope(body).code, "VALIDATION_ERROR")
      assert.equal(calls, 0, "no client-supplied path or command opens a dialog")

      const selected = await api.post("/api/folders/pick")
      assert.equal(selected.status, 200)
      assert.deepEqual(PickFolderResponseSchema.parse(selected.json()), { status: "selected", path: repo })
      const inspection = await api.post("/api/projects/inspect", { path: repo })
      assert.equal(inspection.status, 200)

      const cancelled = await api.post("/api/folders/pick")
      assert.equal(cancelled.status, 200)
      assert.deepEqual(PickFolderResponseSchema.parse(cancelled.json()), { status: "cancelled" })
      assert.equal(calls, 2)
    } finally {
      await runtime.dispose()
    }
  })

  it("invokes the OS dialog with fixed non-shell arguments and returns a structured error when unavailable", async () => {
    const workspace = makeWorkspace()
    const repo = path.join(workspace.work, "picked-repo")
    makeGitRepo(repo)
    const windowsSpawn = createFakeSpawn((_call, child) => child.complete(0, `${repo}\r\n`))
    const windowsPicker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: windowsSpawn.spawn })
    const runtime = runtimeFor(workspace, windowsPicker)
    try {
      const api = await connect(runtime)
      const response = await api.post("/api/folders/pick")
      assert.equal(response.status, 200)
      assert.deepEqual(response.json(), { status: "selected", path: repo })
      assert.equal(windowsSpawn.calls[0]!.command, WINDOWS_DIALOG_INVOCATION.command)
      assert.deepEqual(windowsSpawn.calls[0]!.args, WINDOWS_DIALOG_INVOCATION.args)
      assert.equal(windowsSpawn.calls[0]!.options.shell, false)
    } finally {
      await runtime.dispose()
    }

    const headlessSpawn = createFakeSpawn((_call, child) => child.complete(0, "/projects/never\n"))
    const headlessPicker = new SystemFolderPicker({ platform: "linux", env: {}, spawn: headlessSpawn.spawn })
    const headlessRuntime = runtimeFor(workspace, headlessPicker)
    try {
      const api = await connect(headlessRuntime)
      const response = await api.post("/api/folders/pick")
      assert.equal(response.status, 503)
      assert.equal(errorEnvelope(response).code, "PICKER_UNAVAILABLE")
      assert.equal(headlessSpawn.calls.length, 0)
    } finally {
      await headlessRuntime.dispose()
    }
  })

  it("terminates the open child dialog when the runtime is disposed", async () => {
    const workspace = makeWorkspace()
    const fake = createFakeSpawn(() => {})
    const picker = new SystemFolderPicker({ platform: "win32", env: {}, spawn: fake.spawn })
    const runtime = runtimeFor(workspace, picker)
    const opened = await runtime.open()
    const { cookie } = await exchangeToken(opened.url)
    const port = portOf(opened.url)
    const pending = request({ port, method: "POST", path: "/api/folders/pick", headers: { Cookie: cookie } }).catch(() => undefined)
    await waitFor(() => fake.children.length === 1)
    await runtime.dispose()
    assert.equal(fake.children[0]!.killed, true, "the open dialog process is terminated on disposal")
    await pending
  })
})
