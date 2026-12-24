/** Neutral connection/sign-in state of an MCP server reported by the host. */
export type HostMcpStatus = "connected" | "pending" | "auth_required" | "failed" | "disabled" | "unknown"

/** One MCP server as the host reports it: never its command, URL, headers, environment or tokens. */
export interface HostMcpServer {
  readonly name: string
  readonly title?: string
  readonly status: HostMcpStatus
  /** Raw error text from the host; the discovery service redacts it before returning anything. */
  readonly error?: string
}

/** An installed agent skill: never its content or filesystem path. */
export interface HostSkill {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** One model offered by the host: never provider settings, credentials or cost metadata. */
export interface HostModel {
  readonly id: string
  readonly name?: string
}

/** One provider and the models it offers, without settings or credentials. */
export interface HostProvider {
  readonly providerID: string
  readonly name?: string
  readonly models: readonly HostModel[]
}

/**
 * The small host port the embedded UI server depends on. The OpenCode plugin implements it with
 * the running project context and the package it was loaded from; tests use a fake host, and a
 * future standalone host can reuse the same server and bundled frontend.
 *
 * Environment capabilities are optional: a host that does not expose one reports that section as
 * unavailable instead of failing discovery.
 */
export interface UiDoctorContext {
  /** Model references offered by the editor host; used by the post-save doctor report. */
  readonly models?: () => readonly string[] | Promise<readonly string[]>
  /** Installed skill ids offered by the editor host. */
  readonly skills?: () => readonly string[] | Promise<readonly string[]>
  /** MCP tools a server offers, when the host can list them. */
  readonly tools?: (server: string) => Promise<string[]>
}

export interface UiHost {
  /** The project the running plugin belongs to. Request data never chooses it. */
  readonly project: { readonly name: string; readonly directory: string }
  /** The installed dev-rover version reported by the status endpoint. */
  readonly version: string
  /** Absolute path of the built `dist/ui` directory the server serves static files from. */
  readonly assetRoot: string
  /** Best-effort browser launch. Failures are swallowed by the runtime. */
  openBrowser(url: string): void | Promise<void>
  /** Registers a cleanup to run when the host disposes the plugin. Returns an unregister callback. */
  registerDisposal(cleanup: () => void | Promise<void>): () => void
  /** MCP servers the host knows about, with neutral status and raw error text. */
  listMcpServers?(): Promise<readonly HostMcpServer[]>
  /** Tool names grouped by MCP server namespace. */
  listMcpTools?(): Promise<Readonly<Record<string, readonly string[]>>>
  /** Installed agent skills, without content or paths. */
  listSkills?(): Promise<readonly HostSkill[]>
  /** Providers and their offered models, without settings or credentials. */
  listProviders?(): Promise<readonly HostProvider[]>
  /** Calls one read-only MCP tool for a safe connection test; absent when the host cannot call tools. */
  callMcpTool?(server: string, tool: string, args: unknown): Promise<unknown>
  /** Optional host availability for the post-save doctor report. */
  readonly doctor?: UiDoctorContext
}
