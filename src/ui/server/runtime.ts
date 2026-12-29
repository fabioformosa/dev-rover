import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir } from "node:os"
import { ConfigEditService } from "../../application/config-edit-service.ts"
import { ConfigReadService } from "../../application/config-service.ts"
import { DiagnosticsService } from "../../application/diagnostics.ts"
import { DiscoveryService } from "../../application/discovery.ts"
import { IntegrationService, type GhAuthProbe } from "../../application/integrations/connection-test.ts"
import { RepositoriesService } from "../../application/repositories-service.ts"
import type { ToolCaller } from "../../adapters/invokers.ts"
import { AuthStore } from "./auth.ts"
import { SystemFolderPicker, type FolderPickerPort } from "./folders.ts"
import { createUiHttpServer } from "./http.ts"
import type { UiHost } from "./host.ts"
import type { InspectionLimits } from "./inspect.ts"
import { ProjectService } from "./projects.ts"
import { defaultProjectsRegistryPath } from "./registry.ts"

export interface UiRuntimeOptions {
  readonly tokenTtlMs?: number
  readonly sessionTtlMs?: number
  readonly now?: () => number
  readonly secret?: Buffer
  /** Environment used to resolve the per-user config directory and the picker's display session; defaults to `process.env`. */
  readonly env?: Record<string, string | undefined>
  /** Host home directory for `~/…` typed paths and the Linux dialog helper start folder. */
  readonly home?: string
  /** Overrides the native folder dialog, for tests or another host. */
  readonly folderPicker?: FolderPickerPort
  /** Bounds asynchronous folder inspection; defaults to the server's safe entry and time limits. */
  readonly inspectionLimits?: Partial<InspectionLimits>
  /** Overrides the registry path resolved from `env` and `home`. */
  readonly registryPath?: string
  /** Deterministic project id generator for tests. */
  readonly generateProjectId?: () => string
  /** Test seam for failure injection in atomic configuration replacement. */
  readonly replaceConfigFile?: (temp: string, target: string) => Promise<void>
  /** Test seam for the fixed `gh auth status --hostname github.com` call of safe forge tests. */
  readonly ghAuthStatus?: GhAuthProbe
  /** Test seam for MCP tools used by safe jira/github-issues tracker fetch tests. */
  readonly toolCaller?: ToolCaller
}

export interface UiOpenResult {
  /** Complete bootstrap URL; the single-use token lives only in the fragment. */
  readonly url: string
  readonly port: number
}

interface RunningServer {
  readonly server: Server
  readonly auth: AuthStore
  readonly picker: FolderPickerPort
  readonly abort: AbortController
  readonly port: number
  readonly origin: string
}

/**
 * Owns one loopback-only UI server for one plugin instance.
 *
 * Starting is lazy and single-flight: every concurrent or later call awaits the same initialisation
 * promise and reuses the same listening server. Every call still mints its own bootstrap token and
 * returns its own complete URL. Disposal is idempotent: it stops accepting connections, closes
 * active ones, clears all tokens, sessions and the instance secret.
 */
export class UiRuntime {
  private readonly host: UiHost
  private readonly options: UiRuntimeOptions
  private initialisation: Promise<RunningServer> | undefined
  private running: RunningServer | undefined
  private unregisterDisposal: (() => void) | undefined
  private disposed = false
  private disposal: Promise<void> | undefined

  constructor(host: UiHost, options: UiRuntimeOptions = {}) {
    this.host = host
    this.options = options
  }

  /** Address of the listening server, for tests and diagnostics. */
  get address(): string | undefined {
    return this.running?.origin
  }

  /** Actual local address the listening socket is bound to, for tests and diagnostics. */
  get boundAddress(): string | undefined {
    const address = this.running?.server.address()
    return address && typeof address !== "string" ? address.address : undefined
  }

  /** Lazily starts the server once, mints a fresh token, attempts to open the browser and returns the URL. */
  async open(): Promise<UiOpenResult> {
    if (this.disposed) throw new Error("dev-rover UI is not running")
    const running = await this.ensureStarted()
    if (this.disposed) throw new Error("dev-rover UI is not running")
    const token = running.auth.mintToken()
    const url = `${running.origin}/#token=${token}`
    this.openBrowserBestEffort(url)
    return { url, port: running.port }
  }

  /** Stops the server and clears all credentials. Safe to call repeatedly. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    this.disposal = this.shutdown()
    return this.disposal
  }

  private async shutdown(): Promise<void> {
    this.unregisterDisposal?.()
    this.unregisterDisposal = undefined
    const pending = this.initialisation
    let running = this.running
    if (!running && pending) {
      try {
        running = await pending
      } catch {
        running = this.running
      }
    }
    if (running) {
      running.abort.abort()
      running.auth.dispose()
      await running.picker.dispose().catch(() => undefined)
      await closeServer(running.server)
    }
    this.running = undefined
    this.initialisation = undefined
  }

  private ensureStarted(): Promise<RunningServer> {
    if (!this.initialisation) {
      this.initialisation = this.start()
    }
    return this.initialisation
  }

  private async start(): Promise<RunningServer> {
    if (this.disposed) throw new Error("dev-rover UI is not running")
    const auth = new AuthStore({
      ...(this.options.tokenTtlMs !== undefined ? { tokenTtlMs: this.options.tokenTtlMs } : {}),
      ...(this.options.sessionTtlMs !== undefined ? { sessionTtlMs: this.options.sessionTtlMs } : {}),
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
      ...(this.options.secret !== undefined ? { secret: this.options.secret } : {}),
    })
    const env = this.options.env ?? process.env
    const home = this.options.home ?? homedir()
    const registryPath = this.options.registryPath ?? defaultProjectsRegistryPath(env, home)
    const abort = new AbortController()
    const picker = this.options.folderPicker ?? new SystemFolderPicker({ env, home })
    const projects = new ProjectService({
      registryPath,
      home,
      signal: abort.signal,
      ...(this.options.inspectionLimits ? { inspectionLimits: this.options.inspectionLimits } : {}),
      ...(this.options.generateProjectId ? { generateId: this.options.generateProjectId } : {}),
    })
    const configs = new ConfigReadService({ registryPath, env, home })
    const configEdits = new ConfigEditService({
      registryPath,
      env,
      home,
      ...(this.options.replaceConfigFile ? { replaceFile: this.options.replaceConfigFile } : {}),
      ...(this.host.doctor ? { doctor: this.host.doctor } : {}),
    })
    const repositories = new RepositoriesService({
      registryPath,
      env,
      home,
      configEdits,
    })
    const discoveries = new DiscoveryService({
      registryPath,
      env,
      home,
      ...(this.options.now ? { now: this.options.now } : {}),
    })
    const integrations = this.integrationsFor(registryPath, env, home)
    const diagnostics = new DiagnosticsService({
      registryPath,
      env,
      home,
      ...(this.options.now ? { now: this.options.now } : {}),
      discoveries,
    })
    let port: number | undefined
    const authority = (): string | undefined => (port === undefined ? undefined : `127.0.0.1:${port}`)
    const origin = (): string | undefined => (port === undefined ? undefined : `http://127.0.0.1:${port}`)
    const server = createUiHttpServer({
      host: this.host,
      auth,
      assetRoot: this.host.assetRoot,
      projects,
      picker,
      configs,
      configEdits,
      repositories,
      discoveries,
      integrations,
      diagnostics,
      authority,
      origin,
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening)
          reject(error)
        }
        const onListening = () => {
          server.off("error", onError)
          const address = server.address() as AddressInfo | string | null
          if (!address || typeof address === "string") {
            reject(new Error("dev-rover UI could not determine its loopback port"))
            return
          }
          port = address.port
          resolve()
        }
        server.once("error", onError)
        server.once("listening", onListening)
        server.listen({ host: "127.0.0.1", port: 0 })
      })
    } catch (error) {
      abort.abort()
      auth.dispose()
      await picker.dispose().catch(() => undefined)
      await closeServer(server)
      throw error
    }
    if (port === undefined) {
      abort.abort()
      auth.dispose()
      await picker.dispose().catch(() => undefined)
      await closeServer(server)
      throw new Error("dev-rover UI could not determine its loopback port")
    }
    if (this.disposed) {
      abort.abort()
      auth.dispose()
      await picker.dispose().catch(() => undefined)
      await closeServer(server)
      throw new Error("dev-rover UI is not running")
    }
    const running: RunningServer = {
      server,
      auth,
      picker,
      abort,
      port,
      origin: `http://127.0.0.1:${port}`,
    }
    this.running = running
    this.unregisterDisposal = this.host.registerDisposal(() => this.dispose())
    if (this.disposed) throw new Error("dev-rover UI is not running")
    return running
  }

  private integrationsFor(registryPath: string, env: Record<string, string | undefined>, home: string): IntegrationService {
    const options: {
      registryPath: string
      env: Record<string, string | undefined>
      home: string
      now?: () => number
      ghAuthStatus?: GhAuthProbe
      toolCaller?: ToolCaller
    } = { registryPath, env, home }
    if (this.options.now) options.now = this.options.now
    if (this.options.ghAuthStatus) options.ghAuthStatus = this.options.ghAuthStatus
    if (this.options.toolCaller) options.toolCaller = this.options.toolCaller
    return new IntegrationService(options)
  }

  private openBrowserBestEffort(url: string): void {
    try {
      const result = this.host.openBrowser(url)
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void (result as Promise<unknown>).catch(() => {})
      }
    } catch {
      // Browser opening is best-effort: the printed URL remains usable.
    }
  }
}

async function closeServer(server: Server): Promise<void> {
  server.closeIdleConnections?.()
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}
