import { create } from "zustand"
import type {
  ConfigPropertyEdit,
  ConfigTabId,
  CreationShapeId,
  WritableConfigLayer,
} from "../../src/ui/contracts/index.ts"

export interface DraftConflict {
  readonly files: readonly string[]
  readonly message: string
}

export interface DraftState {
  scope: string
  edits: ConfigPropertyEdit[]
  redoStack: ConfigPropertyEdit[]
  /** Number of edits added by each undoable action, so a batch (adapter switch) undoes atomically. */
  historyGroups: number[]
  /** Number of edits in each redo action, parallel to redoStack. */
  redoGroups: number[]
  createInitial: boolean
  creationShape: CreationShapeId | undefined
  selectedRepo: string | undefined
  activeTabId: ConfigTabId
  editTarget: WritableConfigLayer
  search: string
  reviewOpen: boolean
  confirmed: boolean
  conflict: DraftConflict | undefined
  reapplyNotice: boolean
  resetForProject(projectId: string): void
  setSelectedRepo(repo: string | undefined): void
  setActiveTab(tab: ConfigTabId): void
  setEditTarget(layer: WritableConfigLayer): void
  setSearch(search: string): void
  appendEdit(edit: ConfigPropertyEdit): void
  appendBatch(edits: ConfigPropertyEdit[]): void
  cancelFieldEdits(path: string): void
  undo(): void
  redo(): void
  discard(): void
  startInitial(): void
  startCreation(shape: CreationShapeId): void
  openReview(): void
  closeReview(): void
  setConfirmed(confirmed: boolean): void
  setConflict(conflict: DraftConflict): void
  clearConflict(reapplyNotice?: boolean): void
  clearReapplyNotice(): void
  clearAfterSave(): void
  reset(): void
}

function initial(scope = ""): Pick<
  DraftState,
  "scope" | "edits" | "redoStack" | "historyGroups" | "redoGroups" | "createInitial" | "creationShape" | "selectedRepo" | "activeTabId" |
  "editTarget" | "search" | "reviewOpen" | "confirmed" | "conflict" | "reapplyNotice"
> {
  return {
    scope,
    edits: [],
    redoStack: [],
    historyGroups: [],
    redoGroups: [],
    createInitial: false,
    creationShape: undefined,
    selectedRepo: undefined,
    activeTabId: "project",
    editTarget: "repo",
    search: "",
    reviewOpen: false,
    confirmed: false,
    conflict: undefined,
    reapplyNotice: false,
  }
}

function clearDraft(): Pick<DraftState, "edits" | "redoStack" | "historyGroups" | "redoGroups" | "createInitial" | "creationShape" | "reviewOpen" | "confirmed" | "conflict" | "reapplyNotice"> {
  return {
    edits: [],
    redoStack: [],
    historyGroups: [],
    redoGroups: [],
    createInitial: false,
    creationShape: undefined,
    reviewOpen: false,
    confirmed: false,
    conflict: undefined,
    reapplyNotice: false,
  }
}

/** Local draft state only: server config, preview, save results and doctor stay in TanStack Query. */
export const useConfigDraftStore = create<DraftState>((set, get) => ({
  ...initial(""),
  resetForProject(projectId) {
    if (get().scope === projectId) return
    set({ ...initial(projectId) })
  },
  setSelectedRepo(repo) {
    const state = get()
    if (state.selectedRepo === repo) return
    set({
      ...clearDraft(),
      selectedRepo: repo,
      editTarget: "repo",
      ...(repo === undefined ? {} : { activeTabId: "repo" as const }),
    })
  },
  setActiveTab(tab) {
    if (get().activeTabId === tab) return
    set({ activeTabId: tab })
  },
  setEditTarget(layer) {
    if (get().editTarget === layer) return
    set({ editTarget: layer })
  },
  setSearch(search) {
    if (get().search === search) return
    set({ search })
  },
  appendEdit(edit) {
    set((state) => {
      const last = state.edits.at(-1)
      const coalesce = last && last.kind === edit.kind && last.layer === edit.layer && last.path === edit.path
        && state.historyGroups.at(-1) === 1
      return {
        edits: coalesce ? [...state.edits.slice(0, -1), edit] : [...state.edits, edit],
        historyGroups: coalesce ? state.historyGroups : [...state.historyGroups, 1],
        redoStack: [],
        redoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  appendBatch(edits) {
    if (edits.length === 0) return
    set((state) => ({
      edits: [...state.edits, ...edits],
      historyGroups: [...state.historyGroups, edits.length],
      redoStack: [],
      redoGroups: [],
      confirmed: false,
      conflict: undefined,
      reapplyNotice: false,
    }))
  },
  cancelFieldEdits(path) {
    set((state) => {
      const matches = (edit: ConfigPropertyEdit) => edit.path === path || edit.path.startsWith(`${path}.`)
      if (!state.edits.some(matches)) return state
      const edits: ConfigPropertyEdit[] = []
      const historyGroups: number[] = []
      let cursor = 0
      for (const size of state.historyGroups) {
        const kept = state.edits.slice(cursor, cursor + size).filter((edit) => !matches(edit))
        cursor += size
        if (kept.length === 0) continue
        edits.push(...kept)
        historyGroups.push(kept.length)
      }
      if (cursor < state.edits.length) {
        const kept = state.edits.slice(cursor).filter((edit) => !matches(edit))
        if (kept.length > 0) {
          edits.push(...kept)
          historyGroups.push(kept.length)
        }
      }
      return {
        edits,
        historyGroups,
        redoStack: [],
        redoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  undo() {
    set((state) => {
      const size = state.historyGroups.at(-1) ?? 1
      if (state.edits.length === 0) return state
      const removed = state.edits.slice(-size)
      return {
        edits: state.edits.slice(0, -size),
        historyGroups: state.historyGroups.slice(0, -1),
        redoStack: [...state.redoStack, ...removed],
        redoGroups: [...state.redoGroups, size],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  redo() {
    set((state) => {
      const size = state.redoGroups.at(-1) ?? 1
      if (state.redoStack.length === 0) return state
      const restored = state.redoStack.slice(-size)
      return {
        edits: [...state.edits, ...restored],
        historyGroups: [...state.historyGroups, size],
        redoStack: state.redoStack.slice(0, -size),
        redoGroups: state.redoGroups.slice(0, -1),
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  discard() {
    set(clearDraft())
  },
  startInitial() {
    set({
      ...clearDraft(),
      createInitial: true,
    })
  },
  startCreation(shape) {
    set({
      ...clearDraft(),
      createInitial: true,
      creationShape: shape,
    })
  },
  openReview() {
    set({ reviewOpen: true, confirmed: false })
  },
  closeReview() {
    set({ reviewOpen: false, confirmed: false })
  },
  setConfirmed(confirmed) {
    if (get().reviewOpen) set({ confirmed })
  },
  setConflict(conflict) {
    set({ conflict, confirmed: false })
  },
  clearConflict(reapplyNotice = true) {
    set({ conflict: undefined, confirmed: false, reapplyNotice })
  },
  clearReapplyNotice() {
    if (!get().reapplyNotice) return
    set({ reapplyNotice: false })
  },
  clearAfterSave() {
    set((state) => ({
      ...clearDraft(),
      scope: state.scope,
      selectedRepo: state.selectedRepo,
      activeTabId: state.activeTabId,
      editTarget: state.editTarget,
      search: state.search,
    }))
  },
  reset() {
    set({ ...initial("") })
  },
}))

/** Whether the draft carries unsaved local work, for the top-bar pending-changes indicator. */
export function draftHasPendingChanges(state: Pick<DraftState, "edits" | "createInitial">): boolean {
  return state.edits.length > 0 || state.createInitial
}
