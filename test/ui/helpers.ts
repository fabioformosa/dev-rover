import { mkdirSync, writeFileSync } from "node:fs"
import http from "node:http"
import path from "node:path"
import type { HostMcpServer, HostProvider, HostSkill, UiHost } from "../../src/ui/server/index.ts"
import { tempDir } from "../support/temp.ts"

export interface UiFixture {
  readonly root: string
  readonly assetRoot: string
}

/** A built-ui fixture inside a temporary directory, with a secret file next to the asset root. */
export function createUiFixture(): UiFixture {
  const root = tempDir("dev-rover-ui-")
  const assetRoot = path.join(root, "ui")
  mkdirSync(path.join(assetRoot, "assets"), { recursive: true })
  mkdirSync(path.join(assetRoot, "subdir"), { recursive: true })
  writeFileSync(path.join(root, "secret.txt"), "TOP-SECRET-OUTSIDE-ROOT\n")
  writeFileSync(path.join(assetRoot, "index.html"), [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head><meta charset=\"utf-8\"><title>dev-rover UI</title><link rel=\"stylesheet\" href=\"/assets/app.css\"></head>",
    "<body><div id=\"root\"></div><script type=\"module\" src=\"/assets/app.js\"></script></body>",
    "</html>",
  ].join("\n"))
  writeFileSync(path.join(assetRoot, "assets", "app.js"), "console.log('dev-rover ui fixture')\n")
  writeFileSync(path.join(assetRoot, "assets", "app.css"), "body { color: #111; }\n")
  writeFileSync(path.join(assetRoot, "assets", "logo.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n")
  writeFileSync(path.join(assetRoot, "subdir", "listed.txt"), "LISTED-FILE-MUST-NOT-APPEAR\n")
  return { root, assetRoot }
}

export type FakeEnvironmentCapability = "mcpServers" | "mcpTools" | "skills" | "providers"

/** Mutable environment data a test can change before an explicit refresh. */
export interface FakeHostEnvironment {
  mcpServers?: HostMcpServer[]
  mcpTools?: Record<string, string[]>
  skills?: HostSkill[]
  providers?: HostProvider[]
  /** Capabilities omitted from the host port entirely. */
  missing?: FakeEnvironmentCapability[]
  /** Capabilities whose host call throws the given raw error text. */
  fail?: Partial<Record<FakeEnvironmentCapability, string | Error>>
}

export interface FakeHost extends UiHost {
  readonly browserUrls: string[]
  readonly disposals: Set<() => void | Promise<void>>
  readonly disposalRegistrations: () => number
  readonly environment?: FakeHostEnvironment
  hostDispose(): Promise<void>
}

export interface FakeHostOptions {
  readonly assetRoot?: string
  readonly project?: { readonly name: string; readonly directory: string }
  readonly version?: string
  readonly openBrowser?: (url: string) => void | Promise<void>
  readonly environment?: FakeHostEnvironment
}

export function fakeHost(options: FakeHostOptions = {}): FakeHost {
  const fixture = options.assetRoot ? { root: "", assetRoot: options.assetRoot } : createUiFixture()
  const project = options.project ?? { name: "demo-project", directory: path.join(fixture.root || tempDir("dev-rover-ui-project-"), "demo-project") }
  const disposals = new Set<() => void | Promise<void>>()
  const browserUrls: string[] = []
  let registrations = 0
  const environment = options.environment
  const capabilities: Partial<UiHost> = {}
  if (environment) {
    const read = <K extends FakeEnvironmentCapability>(key: K, value: () => unknown) => {
      if (environment.missing?.includes(key)) return
      const failure = environment.fail?.[key]
      if (failure !== undefined) {
        Object.assign(capabilities, {
          [capabilityMethod(key)]: async () => { throw failure instanceof Error ? failure : new Error(failure) },
        })
        return
      }
      if (environment[key] !== undefined) {
        Object.assign(capabilities, {
          [capabilityMethod(key)]: async () => structuredClone(value()),
        })
      }
    }
    read("mcpServers", () => environment.mcpServers ?? [])
    read("mcpTools", () => environment.mcpTools ?? {})
    read("skills", () => environment.skills ?? [])
    read("providers", () => environment.providers ?? [])
  }
  const host: FakeHost = {
    project,
    version: options.version ?? "9.9.9-test",
    assetRoot: fixture.assetRoot,
    browserUrls,
    disposals,
    ...(environment ? { environment } : {}),
    disposalRegistrations: () => registrations,
    openBrowser(url: string) {
      browserUrls.push(url)
      return options.openBrowser?.(url)
    },
    registerDisposal(cleanup: () => void | Promise<void>) {
      registrations++
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
    async hostDispose() {
      for (const cleanup of [...disposals]) {
        disposals.delete(cleanup)
        await cleanup()
      }
    },
    ...capabilities,
  }
  return host
}

function capabilityMethod(key: FakeEnvironmentCapability): "listMcpServers" | "listMcpTools" | "listSkills" | "listProviders" {
  switch (key) {
    case "mcpServers": return "listMcpServers"
    case "mcpTools": return "listMcpTools"
    case "skills": return "listSkills"
    case "providers": return "listProviders"
  }
}

export interface RequestOptions {
  readonly method?: string
  readonly path?: string
  readonly host?: string
  readonly origin?: string | null
  readonly headers?: Record<string, string>
  readonly body?: string | Record<string, unknown>
  readonly port: number
}

export interface ResponseResult {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
  json<T = unknown>(): T
}

/** Raw HTTP request so tests control Host and Origin exactly, as a browser or attacker would. */
export function request(options: RequestOptions): Promise<ResponseResult> {
  const method = options.method ?? "GET"
  let body: string | undefined
  if (options.body !== undefined) {
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body)
  }
  const headers: Record<string, string> = {
    Host: options.host ?? `127.0.0.1:${options.port}`,
    ...(options.headers ?? {}),
  }
  if (options.origin !== null && options.origin !== undefined) headers.Origin = options.origin
  else if (options.origin === undefined && !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) {
    headers.Origin = `http://127.0.0.1:${options.port}`
  }
  if (body !== undefined) {
    headers["Content-Type"] ??= "application/json"
    headers["Content-Length"] = String(Buffer.byteLength(body))
  }
  return sendRequest(options, method, headers, body, 0)
}

/**
 * Sends one HTTP request. On Windows a loopback client can be assigned the just-freed port of a
 * stopped server as its own source port, connecting to itself and parsing its request bytes as an
 * invalid HTTP response; that self-connection is retried once with a fresh ephemeral port.
 */
function sendRequest(
  options: RequestOptions,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  attempt: number,
): Promise<ResponseResult> {
  return new Promise((resolve, reject) => {
    let localPort: number | undefined
    const req = http.request({
      host: "127.0.0.1",
      port: options.port,
      method,
      path: options.path ?? "/",
      headers,
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: text,
          json<T = unknown>() {
            return JSON.parse(text) as T
          },
        })
      })
      res.on("error", reject)
    })
    req.once("socket", (socket) => {
      socket.once("connect", () => { localPort = socket.localPort })
    })
    req.on("error", (error) => {
      const selfConnected = attempt === 0 && localPort === options.port && (error as NodeJS.ErrnoException).code === "HPE_INVALID_CONSTANT"
      if (selfConnected) resolve(sendRequest(options, method, headers, body, attempt + 1))
      else reject(error)
    })
    if (body !== undefined) req.write(body)
    req.end()
  })
}

export function portOf(url: string): number {
  const parsed = new URL(url)
  return Number(parsed.port)
}

export function tokenOf(url: string): string {
  const parsed = new URL(url)
  const token = parsed.hash.startsWith("#token=") ? parsed.hash.slice("#token=".length) : ""
  if (!token) throw new Error(`URL has no fragment token: ${url}`)
  return token
}

export function cookieOf(headers: http.IncomingHttpHeaders): string {
  const raw = headers["set-cookie"]?.[0]
  if (!raw) throw new Error("response set no cookie")
  return raw.split(";")[0]!
}

export async function exchangeToken(url: string): Promise<{ cookie: string; setCookie: string; status: number; headers: http.IncomingHttpHeaders }> {
  const response = await request({
    port: portOf(url),
    method: "POST",
    path: "/api/session",
    body: { token: tokenOf(url) },
  })
  const setCookie = response.headers["set-cookie"]?.[0] ?? ""
  return { cookie: cookieOf(response.headers), setCookie, status: response.status, headers: response.headers }
}
