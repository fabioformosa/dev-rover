import { create } from "zustand"
import type {
  ConfigPropertyEdit,
  ConfigTabId,
  CreationShapeId,
  TemplateFileEdit,
  WritableConfigLayer,
} from "../../src/ui/contracts/index.ts"

export interface DraftConflict {
  readonly files: readonly string[]
  readonly message: string
}

export interface DraftAction {
  readonly edits: number
  readonly templates: number
}

export interface DraftState {
  scope: string
  edits: ConfigPropertyEdit[]
  templateFiles: TemplateFileEdit[]
  actions: DraftAction[]
  redoActions: DraftAction[]
  redoStack: ConfigPropertyEdit[]
  templateRedoStack: TemplateFileEdit[]
  /** Number of edits added by each undoable action, so a batch (adapter switch) undoes atomically. */
  historyGroups: number[]
  /** Number of edits in each redo action, parallel to redoStack. */
  redoGroups: number[]
  templateHistoryGroups: number[]
  templateRedoGroups: number[]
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
  appendTemplateFile(file: TemplateFileEdit): void
  applyAction(action: { edits?: ConfigPropertyEdit[]; templateFiles?: TemplateFileEdit[] }): void
  reconcileTemplateFiles(existingRefs: ReadonlySet<string>): void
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

type ClearedDraft = Pick<
  DraftState,
  "edits" | "templateFiles" | "actions" | "redoActions" | "redoStack" | "templateRedoStack" |
  "historyGroups" | "redoGroups" | "templateHistoryGroups" | "templateRedoGroups" |
  "createInitial" | "creationShape" | "reviewOpen" | "confirmed" | "conflict" | "reapplyNotice"
>

function clearDraft(): ClearedDraft {
  return {
    edits: [],
    templateFiles: [],
    actions: [],
    redoActions: [],
    redoStack: [],
    templateRedoStack: [],
    historyGroups: [],
    redoGroups: [],
    templateHistoryGroups: [],
    templateRedoGroups: [],
    createInitial: false,
    creationShape: undefined,
    reviewOpen: false,
    confirmed: false,
    conflict: undefined,
    reapplyNotice: false,
  }
}

function initial(scope = ""): Pick<DraftState, "scope" | "selectedRepo" | "activeTabId" | "editTarget" | "search"> & ClearedDraft {
  return {
    scope,
    selectedRepo: undefined,
    activeTabId: "project",
    editTarget: "repo",
    search: "",
    ...clearDraft(),
  }
}

function groupsOf(actions: readonly DraftAction[], key: "edits" | "templates"): number[] {
  return actions.map((action) => action[key])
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
      const lastAction = state.actions.at(-1)
      const coalesce = last && last.kind === edit.kind && last.layer === edit.layer && last.path === edit.path
        && lastAction !== undefined && lastAction.edits === 1 && lastAction.templates === 0
      if (coalesce) {
        const edits = [...state.edits.slice(0, -1), edit]
        return {
          edits,
          templateFiles: state.templateFiles,
          actions: state.actions,
          redoActions: [],
          redoStack: [],
          templateRedoStack: [],
          historyGroups: state.historyGroups,
          redoGroups: [],
          templateRedoGroups: [],
          confirmed: false,
          conflict: undefined,
          reapplyNotice: false,
        }
      }
      const actions = [...state.actions, { edits: 1, templates: 0 }]
      return {
        edits: [...state.edits, edit],
        templateFiles: state.templateFiles,
        actions,
        redoActions: [],
        redoStack: [],
        templateRedoStack: [],
        historyGroups: groupsOf(actions, "edits"),
        redoGroups: [],
        templateRedoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  appendBatch(edits) {
    if (edits.length === 0) return
    set((state) => {
      const actions = [...state.actions, { edits: edits.length, templates: 0 }]
      return {
        edits: [...state.edits, ...edits],
        templateFiles: state.templateFiles,
        actions,
        redoActions: [],
        redoStack: [],
        templateRedoStack: [],
        historyGroups: groupsOf(actions, "edits"),
        redoGroups: [],
        templateRedoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  appendTemplateFile(file) {
    set((state) => {
      const lastAction = state.actions.at(-1)
      const lastFile = state.templateFiles.at(-1)
      const coalesce = lastAction !== undefined && lastAction.edits === 0 && lastAction.templates === 1
        && lastFile !== undefined && lastFile.path === file.path && lastFile.content !== null && file.content !== null
      if (coalesce) {
        const create = lastFile.create === true || file.create === true ? true : undefined
        const merged: TemplateFileEdit = {
          path: file.path,
          content: file.content,
          ...(create ? { create: true } : {}),
        }
        const templateFiles = [...state.templateFiles.slice(0, -1), merged]
        return {
          templateFiles,
          actions: state.actions,
          redoActions: [],
          redoStack: [],
          templateRedoStack: [],
          redoGroups: [],
          templateRedoGroups: [],
          confirmed: false,
          conflict: undefined,
          reapplyNotice: false,
        }
      }
      const templateFiles = [...state.templateFiles, file]
      const actions = [...state.actions, { edits: 0, templates: 1 }]
      return {
        templateFiles,
        actions,
        redoActions: [],
        redoStack: [],
        templateRedoStack: [],
        templateHistoryGroups: groupsOf(actions, "templates"),
        redoGroups: [],
        templateRedoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  applyAction(action) {
    const edits = action.edits ?? []
    const templateFiles = action.templateFiles ?? []
    if (edits.length === 0 && templateFiles.length === 0) return
    set((state) => {
      const actions = [...state.actions, { edits: edits.length, templates: templateFiles.length }]
      return {
        edits: [...state.edits, ...edits],
        templateFiles: [...state.templateFiles, ...templateFiles],
        actions,
        redoActions: [],
        redoStack: [],
        templateRedoStack: [],
        historyGroups: groupsOf(actions, "edits"),
        templateHistoryGroups: groupsOf(actions, "templates"),
        redoGroups: [],
        templateRedoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  reconcileTemplateFiles(existingRefs) {
    set((state) => {
      if (!state.templateFiles.some((file) => file.create === true && file.content !== null && existingRefs.has(file.path))) return state
      return {
        templateFiles: state.templateFiles.map((file) => file.create === true && file.content !== null && existingRefs.has(file.path)
          ? { path: file.path, content: file.content }
          : file),
      }
    })
  },
  cancelFieldEdits(path) {
    set((state) => {
      const matches = (edit: ConfigPropertyEdit) => edit.path === path || edit.path.startsWith(`${path}.`)
      if (!state.edits.some(matches)) return state
      const edits: ConfigPropertyEdit[] = []
      const actions: DraftAction[] = []
      let cursor = 0
      for (const action of state.actions) {
        const group = state.edits.slice(cursor, cursor + action.edits)
        cursor += action.edits
        const kept = group.filter((edit) => !matches(edit))
        edits.push(...kept)
        if (kept.length > 0 || action.templates > 0) actions.push({ edits: kept.length, templates: action.templates })
      }
      if (cursor < state.edits.length) {
        const kept = state.edits.slice(cursor).filter((edit) => !matches(edit))
        if (kept.length > 0) {
          edits.push(...kept)
          actions.push({ edits: kept.length, templates: 0 })
        }
      }
      return {
        edits,
        actions,
        redoActions: [],
        redoStack: [],
        templateRedoStack: [],
        historyGroups: groupsOf(actions, "edits"),
        templateHistoryGroups: groupsOf(actions, "templates"),
        redoGroups: [],
        templateRedoGroups: [],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  undo() {
    set((state) => {
      const action = state.actions.at(-1)
      if (!action) return state
      const removedEdits = action.edits === 0 ? [] : state.edits.slice(-action.edits)
      const removedTemplates = action.templates === 0 ? [] : state.templateFiles.slice(-action.templates)
      const actions = state.actions.slice(0, -1)
      return {
        edits: state.edits.slice(0, state.edits.length - action.edits),
        templateFiles: state.templateFiles.slice(0, state.templateFiles.length - action.templates),
        actions,
        redoActions: [...state.redoActions, action],
        redoStack: [...state.redoStack, ...removedEdits],
        templateRedoStack: [...state.templateRedoStack, ...removedTemplates],
        historyGroups: groupsOf(actions, "edits"),
        templateHistoryGroups: groupsOf(actions, "templates"),
        redoGroups: [...state.redoGroups, action.edits],
        templateRedoGroups: [...state.templateRedoGroups, action.templates],
        confirmed: false,
        conflict: undefined,
        reapplyNotice: false,
      }
    })
  },
  redo() {
    set((state) => {
      const action = state.redoActions.at(-1)
      if (!action) return state
      const restoredEdits = action.edits === 0 ? [] : state.redoStack.slice(-action.edits)
      const restoredTemplates = action.templates === 0 ? [] : state.templateRedoStack.slice(-action.templates)
      const actions = [...state.actions, action]
      return {
        edits: [...state.edits, ...restoredEdits],
        templateFiles: [...state.templateFiles, ...restoredTemplates],
        actions,
        redoActions: state.redoActions.slice(0, -1),
        redoStack: action.edits === 0 ? state.redoStack : state.redoStack.slice(0, state.redoStack.length - action.edits),
        templateRedoStack: action.templates === 0 ? state.templateRedoStack : state.templateRedoStack.slice(0, state.templateRedoStack.length - action.templates),
        historyGroups: groupsOf(actions, "edits"),
        templateHistoryGroups: groupsOf(actions, "templates"),
        redoGroups: state.redoGroups.slice(0, -1),
        templateRedoGroups: state.templateRedoGroups.slice(0, -1),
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
export function draftHasPendingChanges(state: Pick<DraftState, "edits" | "createInitial"> & { templateFiles?: readonly unknown[] }): boolean {
  return state.edits.length > 0 || state.createInitial || (state.templateFiles?.length ?? 0) > 0
}
