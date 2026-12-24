import { useState, type SubmitEvent } from "react"
import type { AddProjectResponse } from "../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../api.ts"
import { errorMessage } from "../errors.ts"
import { useAddProject, useSuggestions } from "../queries.ts"
import { FolderGlyph } from "./DialogKit.tsx"

export interface PathAddFormProps {
  readonly fetchImpl?: FetchLike
  readonly onAdded?: (result: AddProjectResponse) => void
  readonly showSuggestions?: boolean
}

/** Typed-path add: server inspection and structured error feedback, with nearby Git suggestions when available. */
export function PathAddForm({ fetchImpl, onAdded, showSuggestions = true }: PathAddFormProps) {
  const add = useAddProject(fetchImpl)
  const [path, setPath] = useState("")
  const [suggestPath, setSuggestPath] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const suggestionsQuery = useSuggestions(showSuggestions ? suggestPath : null, fetchImpl)
  const suggestions = suggestionsQuery.data?.suggestions ?? []

  const submitPath = async (target: string) => {
    const value = target.trim()
    if (!value) {
      setError("Enter a folder path.")
      return
    }
    setError(null)
    setFeedback(null)
    setSuggestPath(value)
    try {
      const result = await add.mutateAsync({ path: value })
      const message = result.created ? "Project added." : "Already in the list — switched to it."
      setFeedback(message)
      setPath(result.project.path)
      onAdded?.(result)
    } catch (failure) {
      setError(errorMessage(failure, "The local server could not add this folder."))
    }
  }

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitPath(path)
  }

  return (
    <>
      <form className="paste" onSubmit={onSubmit}>
        <input
          name="path"
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="or paste a path, e.g. ~/dev/dev-rover"
          aria-label="Folder path"
          autoComplete="off"
        />
        <button className="btn" type="submit" disabled={add.isPending || path.trim().length === 0}>
          {add.isPending ? "Adding…" : "Add"}
        </button>
      </form>
      <div className="err-line" role={error ? "alert" : undefined}>{error}</div>
      {feedback ? <p className="form-feedback" role="status">{feedback}</p> : null}
      {suggestions.length > 0 ? (
        <div className="sugg">
          <h4>Git folders found nearby</h4>
          {suggestions.map((suggestion) => (
            <button
              type="button"
              key={suggestion.canonicalPath}
              onClick={() => { void submitPath(suggestion.canonicalPath) }}
              disabled={add.isPending}
            >
              <span className="sugg-icon"><FolderGlyph /></span>
              <span className="sugg-text">
                <b>{suggestion.name}</b>
                <small>{suggestion.canonicalPath}</small>
              </span>
              <span className={`pill ${suggestion.hasConfig ? "vi" : ""}`}>
                {suggestion.kind === "hub" ? `${suggestion.repositoryCount} repos` : "Git repo"}
              </span>
              <span className="add">Add</span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  )
}
