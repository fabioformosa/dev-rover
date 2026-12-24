/**
 * The small host port the embedded UI server depends on. The OpenCode plugin implements it with
 * the running project context and the package it was loaded from; tests use a fake host, and a
 * future standalone host can reuse the same server and bundled frontend.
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
  /** Optional host availability for the post-save doctor report. */
  readonly doctor?: UiDoctorContext
}
