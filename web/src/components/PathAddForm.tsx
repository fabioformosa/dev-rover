import { useState, type SubmitEvent } from "react"
import type { AddProjectResponse } from "../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../api.ts"
import { errorMessage } from "../errors.ts"
import { useAddProject } from "../queries.ts"

export interface PathAddFormProps {
  readonly fetchImpl?: FetchLike
  readonly onAdded?: (result: AddProjectResponse) => void
}

/** Typed-path add: always available fallback when no native folder dialog can open. */
export function PathAddForm({ fetchImpl, onAdded }: PathAddFormProps) {
  const add = useAddProject(fetchImpl)
  const [path, setPath] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)

  const submitPath = async (target: string) => {
    const value = target.trim()
    if (!value) {
      setError("Enter a folder path.")
      return
    }
    setError(null)
    setFeedback(null)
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
    </>
  )
}
