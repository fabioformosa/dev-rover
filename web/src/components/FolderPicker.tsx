import { useRef, useState, type ReactNode } from "react"
import type {
  AddProjectResponse,
  BrowseResponse,
  FolderCrumb,
  FolderEntry,
  ProjectInspection,
} from "../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../api.ts"
import { errorMessage } from "../errors.ts"
import { useAddProject, useBrowseFolders, useInspectFolder } from "../queries.ts"
import { FolderGlyph, RepoGlyph } from "./DialogKit.tsx"
import { PathAddForm } from "./PathAddForm.tsx"
import { useModalFocus } from "./useModalFocus.ts"

export interface FolderPickerProps {
  readonly fetchImpl?: FetchLike
  readonly onClose: () => void
  readonly onAdded: (result: AddProjectResponse) => void
}

function markerLabel(marker: FolderEntry["marker"]): string {
  if (marker === "hub") return "Hub"
  if (marker === "git") return "Git"
  return ""
}

/** Add-project modal: typed path plus the constrained host-root folder picker with live inspection. */
export function FolderPicker({ fetchImpl, onClose, onAdded }: FolderPickerProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useModalFocus(dialogRef, onClose)
  const [browseId, setBrowseId] = useState<string | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [addError, setAddError] = useState<string | null>(null)
  const browse = useBrowseFolders(browseId, fetchImpl)
  const inspect = useInspectFolder(selectedId, fetchImpl)
  const add = useAddProject(fetchImpl)

  const navigate = (folderId: string | undefined) => {
    setBrowseId(folderId)
    setSelectedId(null)
    setAddError(null)
  }

  const selectEntry = (entry: FolderEntry) => {
    if (!entry.navigable || !entry.id) return
    setSelectedId(entry.id)
    setAddError(null)
  }

  const addSelected = async () => {
    if (!selectedId) return
    setAddError(null)
    try {
      const result = await add.mutateAsync({ folderId: selectedId })
      onAdded(result)
      onClose()
    } catch (failure) {
      setAddError(errorMessage(failure, "The local server could not add this folder."))
    }
  }

  let browserContent: ReactNode = null
  if (browse.isPending) {
    browserContent = <p className="picker-status" role="status">Loading folders.</p>
  } else if (browse.error) {
    browserContent = (
      <div className="picker-status">
        <p className="err-line" role="alert">{errorMessage(browse.error, "The folder list could not be loaded.")}</p>
        <button type="button" className="btn" onClick={() => { void browse.refetch() }}>Retry</button>
      </div>
    )
  } else if (browse.data) {
    browserContent = (
      <PickerLayout
        data={browse.data}
        selectedId={selectedId}
        inspection={inspect.data}
        inspectPending={inspect.isPending}
        inspectError={inspect.error ? errorMessage(inspect.error, "The folder could not be inspected.") : null}
        addError={addError}
        adding={add.isPending}
        onNavigate={navigate}
        onSelect={selectEntry}
        onAdd={() => { void addSelected() }}
      />
    )
  }

  return (
    <div className="scrim" role="presentation">
      <div className="modal picker-modal" role="dialog" aria-modal="true" aria-labelledby="add-project-title" tabIndex={-1} ref={dialogRef}>
        <h2 id="add-project-title">Add a project</h2>
        <p className="why">Choose a folder with a Git repository, or a hub folder that contains several.</p>

        <div className="path-add-block">
          <PathAddForm
            fetchImpl={fetchImpl}
            showSuggestions
            onAdded={(result) => { onAdded(result); onClose() }}
          />
        </div>

        {browserContent}

        <div className="side-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}

interface PickerLayoutProps {
  readonly data: BrowseResponse
  readonly selectedId: string | null
  readonly inspection: ProjectInspection | undefined
  readonly inspectPending: boolean
  readonly inspectError: string | null
  readonly addError: string | null
  readonly adding: boolean
  readonly onNavigate: (folderId: string | undefined) => void
  readonly onSelect: (entry: FolderEntry) => void
  readonly onAdd: () => void
}

function PickerLayout({ data, selectedId, inspection, inspectPending, inspectError, addError, adding, onNavigate, onSelect, onAdd }: PickerLayoutProps) {
  return (
    <div className="picker">
      <BrowsePane data={data} selectedId={selectedId} onNavigate={onNavigate} onSelect={onSelect} />
      <InspectionPane
        selectedId={selectedId}
        pending={inspectPending}
        error={inspectError}
        inspection={inspection}
        addError={addError}
        adding={adding}
        onAdd={onAdd}
        onOpen={(id) => onNavigate(id)}
      />
    </div>
  )
}

interface BrowsePaneProps {
  readonly data: BrowseResponse
  readonly selectedId: string | null
  readonly onNavigate: (folderId: string | undefined) => void
  readonly onSelect: (entry: FolderEntry) => void
}

function BrowsePane({ data, selectedId, onNavigate, onSelect }: BrowsePaneProps) {
  return (
    <div className="left">
      <div className="root-switch" aria-label="Browse roots">
        {data.roots.map((root) => {
          const current = data.crumbs[0]?.id === root.id
          return (
            <button
              key={root.id}
              type="button"
              className={current ? "is-active" : ""}
              aria-current={current ? "true" : undefined}
              onClick={() => onNavigate(root.id)}
            >
              {root.kind === "home" ? "Home" : root.label}
            </button>
          )
        })}
      </div>
      <nav className="crumbs" aria-label="Folder path">
        {data.crumbs.map((crumb, index) => (
          <Crumb key={crumb.id} crumb={crumb} last={index === data.crumbs.length - 1} onNavigate={onNavigate} />
        ))}
      </nav>
      <ul className="fl" aria-label="Folders">
        {data.entries.map((entry) => (
          <FolderEntryRow key={entry.name} entry={entry} selectedId={selectedId} onSelect={onSelect} />
        ))}
      </ul>
      <SuggestionList data={data} selectedId={selectedId} onSelect={onSelect} />
    </div>
  )
}

function Crumb({ crumb, last, onNavigate }: { readonly crumb: FolderCrumb; readonly last: boolean; readonly onNavigate: (id: string) => void }) {
  if (last) {
    return (
      <span className="crumb-item">
        <span className="last" aria-current="location">{crumb.name}</span>
      </span>
    )
  }
  return (
    <span className="crumb-item">
      <button type="button" onClick={() => onNavigate(crumb.id)}>{crumb.name}</button>
      <span aria-hidden="true">/</span>
    </span>
  )
}

function FolderEntryRow({ entry, selectedId, onSelect }: { readonly entry: FolderEntry; readonly selectedId: string | null; readonly onSelect: (entry: FolderEntry) => void }) {
  const selected = entry.id !== null && entry.id === selectedId
  const unavailable = !entry.navigable || !entry.id
  const markerText = markerLabel(entry.marker)
  const unavailableReason = entry.reason ?? "Unavailable"
  const label = entry.navigable ? entry.name : `${entry.name} — ${unavailableReason}`
  return (
    <li>
      <button
        type="button"
        className={selected ? "sel" : ""}
        disabled={unavailable}
        aria-label={label}
        onClick={() => onSelect(entry)}
      >
        <span className="entry-icon" aria-hidden="true">{entry.marker ? <RepoGlyph /> : <FolderGlyph />}</span>
        <span className="entry-name">{entry.name}</span>
        {markerText ? <span className="tag">{markerText}</span> : null}
        {unavailable ? <span className="tag warn">{unavailableReason}</span> : null}
      </button>
    </li>
  )
}

function SuggestionList({ data, selectedId, onSelect }: { readonly data: BrowseResponse; readonly selectedId: string | null; readonly onSelect: (entry: FolderEntry) => void }) {
  if (data.suggestions.length === 0) return null
  return (
    <div className="picker-suggestions">
      <h4>Git folders here</h4>
      {data.suggestions.map((entry) => (
        <button
          type="button"
          key={entry.id ?? entry.name}
          className={entry.id === selectedId ? "sel" : ""}
          onClick={() => onSelect(entry)}
        >
          <span aria-hidden="true">{entry.name}</span>
          <span className="tag">{markerLabel(entry.marker)}</span>
        </button>
      ))}
    </div>
  )
}

interface InspectionPaneProps {
  readonly selectedId: string | null
  readonly pending: boolean
  readonly error: string | null
  readonly inspection: ProjectInspection | undefined
  readonly addError: string | null
  readonly adding: boolean
  readonly onAdd: () => void
  readonly onOpen: (id: string) => void
}

function InspectionPane({ selectedId, pending, error, inspection, addError, adding, onAdd, onOpen }: InspectionPaneProps) {
  let content: ReactNode = null
  if (selectedId === null) {
    content = <p className="why">Select a folder to inspect it.</p>
  } else if (pending) {
    content = <p className="why" role="status">Inspecting.</p>
  } else if (error) {
    content = <p className="err-line" role="alert">{error}</p>
  } else if (inspection) {
    content = (
      <InspectionDetails
        inspection={inspection}
        addError={addError}
        adding={adding}
        onAdd={onAdd}
        onOpen={() => onOpen(selectedId)}
      />
    )
  }
  return <div className="right insp">{content}</div>
}

interface InspectionDetailsProps {
  readonly inspection: ProjectInspection
  readonly addError: string | null
  readonly adding: boolean
  readonly onAdd: () => void
  readonly onOpen: () => void
}

function InspectionDetails({ inspection, addError, adding, onAdd, onOpen }: InspectionDetailsProps) {
  const kindText = inspection.kind === "hub" ? `Hub · ${inspection.repositoryCount} repositories` : "Single repository"
  return (
    <>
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
        <button type="button" className="btn" onClick={onOpen}>Open folder</button>
      </div>
    </>
  )
}
