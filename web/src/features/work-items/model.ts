import type { ConfigPropertyEdit, WritableConfigLayer } from "../../../../src/ui/contracts/index.ts"

/** The last draft edit targeting exactly this logical layer and property path. */
export function lastEditFor(
  edits: readonly ConfigPropertyEdit[],
  path: string,
  layer: WritableConfigLayer = "project",
): ConfigPropertyEdit | undefined {
  let found: ConfigPropertyEdit | undefined
  for (const edit of edits) {
    if (edit.layer === layer && edit.path === path) found = edit
  }
  return found
}

export function pathIsPendingRemoved(edits: readonly ConfigPropertyEdit[], path: string): boolean {
  return lastEditFor(edits, path)?.kind === "remove"
}
