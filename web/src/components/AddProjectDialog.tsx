import { useRef, useState } from "react"
import type { AddProjectResponse, ProjectInspection } from "../../../src/ui/contracts/index.ts"
import { ApiError, type FetchLike } from "../api.ts"
import { errorMessage } from "../errors.ts"
import { useAddProject, useInspectProject, usePickFolder } from "../queries.ts"
import { PathAddForm } from "./PathAddForm.tsx"
import { useModalFocus } from "./useModalFocus.ts"

export interface AddProjectDialogProps {
  readonly fetchImpl?: FetchLike
  readonly onClose: () => void
  readonly onAdded: (result: AddProjectResponse) => void
}

const PICKER_BUSY_MESSAGE = "A folder dialog is already open. Finish or close it, then try again."

/** Add-project modal: native Choose folder action with inspection and confirmation, plus typed-path fallback. */
export function AddProjectDialog({ fetchImpl, onClose, onAdded }: AddProjectDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useModalFocus(dialogRef, onClose)
  const picker = usePickFolder(fetchImpl)
  const inspect = useInspectProject(fetchImpl)
  const add = useAddProject(fetchImpl)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [addError, setAddError] = useState<string | null>(null)
  const [inspection, setInspection] = useState<ProjectInspection | null>(null)
  const [inspecting, setInspecting] = useState(false)

  const chooseFolder = async () => {
    setPickerError(null)
    setInspectError(null)
    setAddError(null)
    try {
      const result = await picker.mutateAsync()
      if (result.status === "cancelled") return
      setInspection(null)
      setInspecting(true)
      try {
        const found = await inspect.mutateAsync(result.path)
        setInspection(found)
      } catch (failure) {
        setInspectError(errorMessage(failure, "The folder could not be inspected."))
      } finally {
        setInspecting(false)
      }
    } catch (failure) {
      setPickerError(failure instanceof ApiError && failure.code === "PICKER_BUSY"
        ? PICKER_BUSY_MESSAGE
        : errorMessage(failure, "The folder dialog could not be opened."))
    }
  }

  const addChosen = async () => {
    if (!inspection) return
    setAddError(null)
    try {
      const result = await add.mutateAsync({ path: inspection.canonicalPath })
      onAdded(result)
      onClose()
    } catch (failure) {
      setAddError(errorMessage(failure, "The local server could not add this folder."))
    }
  }

  const busy = picker.isPending || inspecting || add.isPending

  return (
    <div className="scrim" role="presentation">
      <div className="modal picker-modal" role="dialog" aria-modal="true" aria-labelledby="add-project-title" tabIndex={-1} ref={dialogRef}>
        <h2 id="add-project-title">Add a project</h2>
        <p className="why">Choose a folder with a Git repository, or a hub folder that contains several.</p>

        <div className="picker-actions">
          <button type="button" className="btn pri" onClick={() => { void chooseFolder() }} disabled={busy}>
            {picker.isPending ? "Opening folder dialog…" : "Choose folder"}
          </button>
        </div>
        {pickerError ? <p className="err-line" role="alert">{pickerError}</p> : null}
        {inspecting ? <p className="picker-status" role="status">Inspecting.</p> : null}
        {inspectError ? <p className="err-line" role="alert">{inspectError}</p> : null}
        {inspection ? (
          <InspectionDetails
            inspection={inspection}
            addError={addError}
            adding={add.isPending}
            onAdd={() => { void addChosen() }}
          />
        ) : null}

        <div className="path-add-block">
          <PathAddForm
            fetchImpl={fetchImpl}
            onAdded={(result) => { onAdded(result); onClose() }}
          />
        </div>

        <div className="side-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}

interface InspectionDetailsProps {
  readonly inspection: ProjectInspection
  readonly addError: string | null
  readonly adding: boolean
  readonly onAdd: () => void
}

function InspectionDetails({ inspection, addError, adding, onAdd }: InspectionDetailsProps) {
  const kindText = inspection.kind === "hub" ? `Hub · ${inspection.repositoryCount} repositories` : "Single repository"
  return (
    <div className="insp">
      <h3>{inspection.name}</h3>
      <div className="p">{inspection.canonicalPath}</div>
      <dl>
        <dt>Type</dt>
        <dd>{kindText}</dd>
        <dt>Repositories</dt>
        <dd>{inspection.repositoryCount}</dd>
        <dt>Max depth</dt>
        <dd>{inspection.maxDepth}</dd>
        <dt>Configuration</dt>
        <dd>{inspection.hasConfig ? "Present" : "Not found"}</dd>
      </dl>
      <div className={`cfgb ${inspection.hasConfig ? "has" : "no"}`}>
        {inspection.hasConfig
          ? <>Existing <code>.dev-rover/config.jsonc</code> was found. Its contents are not read here.</>
          : <>No <code>.dev-rover/config.jsonc</code> yet.</>}
      </div>
      {addError ? <p className="err-line" role="alert">{addError}</p> : null}
      <div className="insp-actions">
        <button type="button" className="btn pri" onClick={onAdd} disabled={adding}>
          {adding ? "Adding…" : "Add project"}
        </button>
      </div>
    </div>
  )
}
