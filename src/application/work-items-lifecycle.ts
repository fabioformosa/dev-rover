import { isPlainObject } from "../config/jsonc.ts"
import { sourceOf, type ConfigProvenanceEntry, type Sources } from "../config/index.ts"
import { buildIntegrationCatalog, configuredAdapterPackages } from "./integrations/catalog.ts"
import type {
  DerivedLifecycleStep,
  LifecycleIntegration,
  LifecycleListControl,
  LifecycleOrigin,
  LifecycleScalarControl,
  LogicalStateMapping,
  LogicalStateMappingKind,
  UnsupportedLifecycleMode,
  WorkItemsLifecycle,
} from "../ui/contracts/work-items.ts"

export const LIFECYCLE_STATES = ["draft", "ready", "in_progress", "in_review", "done", "blocked"] as const

const STATE_LABELS: Record<(typeof LIFECYCLE_STATES)[number], string> = {
  draft: "Draft",
  ready: "Ready",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  blocked: "Blocked",
}

export const TRACKER_STATUSES_NOTE =
  "The selected integration cannot enumerate the tracker's available statuses. Enter tracker status names as free text; suggestions come from the tracker.states values currently configured in this project."

const MUTATION_NOTE =
  "This view only edits configuration. It never reads, creates or changes statuses in the tracker."

const UNSUPPORTED_MODES: readonly UnsupportedLifecycleMode[] = [
  {
    id: "extra-stages",
    label: "Additional lifecycle stages",
    reason: "dev-rover models exactly six logical states (draft, ready, in_progress, in_review, done, blocked); extra stages have no schema or engine equivalent and are not written.",
  },
  {
    id: "transition-automation",
    label: "Transition automation between statuses",
    reason: "dev-rover does not automate tracker status transitions; tracker.states only maps each logical state to a tracker state name or comment-only null.",
  },
  {
    id: "status-creation",
    label: "Creating tracker statuses or boards",
    reason: "No tracker adapter exposes status listing or creation, and this view never mutates the tracker; use the status names your tracker already has.",
  },
]

export interface LifecycleBuildInput {
  readonly effective: Record<string, unknown>
  readonly defaults: Record<string, unknown>
  readonly provenance: Record<string, ConfigProvenanceEntry[]>
  readonly sources: Sources
  readonly projectDir: string
}

function own(target: unknown, key: string): unknown {
  return isPlainObject(target) && Object.hasOwn(target, key) ? target[key] : undefined
}

function propertyValue(target: Record<string, unknown>, dotted: string): unknown {
  let current: unknown = target
  for (const part of dotted.split(".")) current = own(current, part)
  return current
}

function stringArray(value: unknown, fallback: readonly string[] = []): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [...fallback]
}

function textValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

interface ProvenanceStatus {
  readonly configured: boolean
  readonly explicitInProject: boolean
  readonly origin: LifecycleOrigin
  readonly source: string
}

function provenanceStatus(
  path: string,
  provenance: Record<string, ConfigProvenanceEntry[]>,
  sources: Sources,
): ProvenanceStatus {
  const entries = [...(provenance[path] ?? [])].sort((left, right) => left.order - right.order)
  const source = sources[path] ?? sourceOf(sources, path)
  const last = entries.at(-1)
  const configured = entries.length > 0
  const explicitInProject = entries.some((entry) => entry.layer === "project")
  let origin: LifecycleOrigin = "inherited"
  if (last === undefined) origin = "default"
  else if (last.layer === "project") origin = "explicit"
  return { configured, explicitInProject, origin, source }
}

function stateMapping(
  state: (typeof LIFECYCLE_STATES)[number],
  effective: Record<string, unknown>,
  provenance: Record<string, ConfigProvenanceEntry[]>,
  sources: Sources,
): LogicalStateMapping {
  const path = `tracker.states.${state}`
  const raw = propertyValue(effective, path)
  const info = provenanceStatus(path, provenance, sources)
  let kind: LogicalStateMappingKind
  let value: string | null
  if (raw === null) {
    kind = "comment-only"
    value = null
  } else if (typeof raw === "string") {
    kind = raw.trim() === "" ? "unmapped" : "mapped"
    value = raw
  } else {
    kind = "unmapped"
    value = null
  }
  return {
    state,
    label: STATE_LABELS[state],
    effective: value,
    kind,
    commentOnly: kind === "comment-only",
    source: info.source,
    configured: info.configured,
    explicitInProject: info.explicitInProject,
    origin: info.origin,
  }
}

function listControl(
  path: string,
  label: string,
  effective: Record<string, unknown>,
  defaults: Record<string, unknown>,
  provenance: Record<string, ConfigProvenanceEntry[]>,
  sources: Sources,
  allowedValues?: readonly (typeof LIFECYCLE_STATES)[number][],
): LifecycleListControl {
  const raw = propertyValue(effective, path)
  const fallback = propertyValue(defaults, path)
  const value = Array.isArray(raw) ? stringArray(raw) : stringArray(fallback)
  const info = provenanceStatus(path, provenance, sources)
  return {
    path,
    label,
    value,
    ...(allowedValues ? { allowedValues: [...allowedValues] } : {}),
    source: info.source,
    explicitlyConfigured: info.configured,
    explicitInProject: info.explicitInProject,
  }
}

function scalarControl(
  path: string,
  label: string,
  effective: Record<string, unknown>,
  defaults: Record<string, unknown>,
  provenance: Record<string, ConfigProvenanceEntry[]>,
  sources: Sources,
): LifecycleScalarControl {
  const raw = propertyValue(effective, path)
  const fallback = propertyValue(defaults, path)
  let value = ""
  if (typeof raw === "string") value = raw
  else if (typeof fallback === "string") value = fallback
  const info = provenanceStatus(path, provenance, sources)
  return {
    path,
    label,
    value,
    allowedValues: [...LIFECYCLE_STATES],
    source: info.source,
    explicitlyConfigured: info.configured,
    explicitInProject: info.explicitInProject,
  }
}

function derivedStep(
  id: "explored" | "planned",
  targetPath: string,
  targetState: string,
  acceptedEntryPath: string,
  acceptedEntryStates: readonly string[],
): DerivedLifecycleStep {
  const logicalEntryStates = acceptedEntryStates.filter((state): state is (typeof LIFECYCLE_STATES)[number] =>
    (LIFECYCLE_STATES as readonly string[]).includes(state))
  const accepted = logicalEntryStates.includes(targetState as (typeof LIFECYCLE_STATES)[number])
  const label = id === "explored" ? "explored (derived step)" : "planned (derived step)"
  const description = id === "explored"
    ? "Read-only derived step: explore leaves written work items in explore.target_state, which must be accepted by plan.entry_states. explored is not a LogicalState."
    : "Read-only derived step: plan leaves planned work items in plan.target_state, which must be accepted by tracker.entry_states. planned is not a LogicalState."
  return {
    id,
    label,
    description,
    targetPath,
    targetState,
    acceptedEntryPath,
    acceptedEntryStates: logicalEntryStates,
    accepted,
  }
}

function integrationFor(effective: Record<string, unknown>, projectDir: string): LifecycleIntegration {
  const adapterRaw = propertyValue(effective, "tracker.adapter")
  const adapter = typeof adapterRaw === "string" && adapterRaw.trim() !== "" ? adapterRaw : null
  if (adapter === null) {
    return {
      adapter: null,
      label: "No tracker configured",
      description: "No tracker adapter is configured yet.",
      source: "none",
      known: false,
      canEnumerateStatuses: false,
      statusesNote: TRACKER_STATUSES_NOTE,
      mutationNote: MUTATION_NOTE,
      explanation: "No tracker adapter is configured in tracker.adapter; configure one in Connect or All settings before mapping statuses.",
      optionKeys: [],
    }
  }
  const adaptersRaw = propertyValue(effective, "adapters")
  const packages = Array.isArray(adaptersRaw)
    ? adaptersRaw.filter((entry): entry is string => typeof entry === "string")
    : configuredAdapterPackages(projectDir)
  const catalog = buildIntegrationCatalog(projectDir, packages)
  const tracker = catalog.ports.find((port) => port.port === "tracker")
  const found = tracker?.adapters.find((entry) => entry.name === adapter)
  if (!found) {
    return {
      adapter,
      label: adapter,
      description: `Tracker adapter "${adapter}" is not present in the shared integration catalog.`,
      source: "unknown",
      known: false,
      canEnumerateStatuses: false,
      statusesNote: TRACKER_STATUSES_NOTE,
      mutationNote: MUTATION_NOTE,
      explanation: `Tracker adapter "${adapter}" is not known to the shared integration catalog; check tracker.adapter and adapter presets in Connect. Status names stay free text.`,
      optionKeys: [],
    }
  }
  const optionKeys = found.fields.map((field) => field.key)
  const optionsText = optionKeys.length > 0
    ? `Adapter options: ${optionKeys.join(", ")}.`
    : "This adapter declares no adapter-specific options."
  return {
    adapter,
    label: found.label,
    description: found.description,
    source: found.source,
    known: true,
    canEnumerateStatuses: false,
    statusesNote: TRACKER_STATUSES_NOTE,
    mutationNote: MUTATION_NOTE,
    explanation: `${found.label} (${found.source} ${found.kind === "preset" ? "preset" : "adapter"}): ${found.description} ${optionsText} No tracker adapter exposes a status-listing operation, so tracker state names stay free text and no tracker request is made from this view.`,
    optionKeys,
  }
}

/** Builds the server-derived Work items lifecycle model from an effective configuration and its provenance. */
export function buildWorkItemsLifecycle(input: LifecycleBuildInput): WorkItemsLifecycle {
  const { effective, defaults, provenance, sources, projectDir } = input
  const states = LIFECYCLE_STATES.map((state) => stateMapping(state, effective, provenance, sources))
  const suggestions: string[] = []
  const seen = new Set<string>()
  for (const mapping of states) {
    if (typeof mapping.effective !== "string") continue
    const value = mapping.effective.trim()
    if (value === "" || seen.has(value)) continue
    seen.add(value)
    suggestions.push(value)
  }
  const trackerEntryStates = listControl("tracker.entry_states", "Run entry states", effective, defaults, provenance, sources, LIFECYCLE_STATES)
  const trackerFinishedStates = listControl("tracker.finished_states", "Additional finished states", effective, defaults, provenance, sources)
  const exploreTargetState = scalarControl("explore.target_state", "Explore target state", effective, defaults, provenance, sources)
  const planEntryStates = listControl("plan.entry_states", "Plan entry states", effective, defaults, provenance, sources, LIFECYCLE_STATES)
  const planTargetState = scalarControl("plan.target_state", "Plan target state", effective, defaults, provenance, sources)
  return {
    states,
    suggestions,
    trackerEntryStates,
    trackerFinishedStates,
    exploreTargetState,
    planEntryStates,
    planTargetState,
    derived: {
      explored: derivedStep("explored", "explore.target_state", exploreTargetState.value, "plan.entry_states", planEntryStates.value),
      planned: derivedStep("planned", "plan.target_state", planTargetState.value, "tracker.entry_states", trackerEntryStates.value),
    },
    integration: integrationFor(effective, projectDir),
    unsupported: UNSUPPORTED_MODES.map((mode) => ({ ...mode })),
  }
}
