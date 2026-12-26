import { useMemo } from "react"
import type { ConfigPreviewRequest, ConfigResponse, CreationShapeId, TemplateFileEdit } from "../../src/ui/contracts/index.ts"
import type { FetchLike } from "./api.ts"
import { useConfigPreview, useDebouncedValue } from "./queries.ts"

/** Debounced live preview of the shared config-edit draft; stale or in-flight previews are never shown as current. */
export function useDraftPreview(
  activeProjectId: string | null,
  selectedRepo: string | undefined,
  edits: ConfigPreviewRequest["edits"],
  createInitial: boolean,
  creationShape: CreationShapeId | undefined,
  revisions: ConfigResponse["revisions"] | undefined,
  fetchImpl: FetchLike | undefined,
  templateFiles: readonly TemplateFileEdit[] = [],
) {
  const previewRequest = useMemo<ConfigPreviewRequest | null>(() => {
    if (!activeProjectId) return null
    if (edits.length === 0 && !createInitial && templateFiles.length === 0) return null
    return {
      edits,
      ...(createInitial ? { createInitial: true } : {}),
      ...(createInitial && creationShape ? { creationShape } : {}),
      ...(templateFiles.length > 0 ? { templateFiles: [...templateFiles] } : {}),
    }
  }, [activeProjectId, edits, createInitial, creationShape, templateFiles])
  const requestKey = previewRequest ? JSON.stringify(previewRequest) : ""
  const debouncedRequest = useDebouncedValue(previewRequest, 120)
  const debouncedRequestKey = debouncedRequest ? JSON.stringify(debouncedRequest) : ""
  const baseKey = revisions
    ? [revisions.project, revisions.hub, revisions.repo, revisions.gitignore, revisions.templates ? JSON.stringify(revisions.templates) : "{}"]
      .map((value) => value ?? "null").join("|")
    : ""
  const activeRequest = debouncedRequestKey === requestKey ? debouncedRequest : null
  const previewQuery = useConfigPreview(activeProjectId, selectedRepo, activeRequest, debouncedRequestKey, baseKey, fetchImpl)
  const previewCurrent = previewQuery.data && debouncedRequestKey === requestKey && !previewQuery.isFetching && activeRequest !== null
    ? previewQuery.data
    : undefined
  return { previewRequest, previewQuery, previewCurrent }
}
