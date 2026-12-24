/**
 * The small host port the embedded UI server depends on. The OpenCode plugin implements it with
 * the running project context and the package it was loaded from; tests use a fake host, and a
 * future standalone host can reuse the same server and bundled frontend.
 */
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
}
