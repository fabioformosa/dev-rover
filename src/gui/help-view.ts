import { commandHelp, COMMANDS, type HelpPositional, type HelpFlag } from "../command/catalog.ts"
import { analyzeDraft, explicitPositional, type DraftAnalysis } from "../command/draft.ts"
import { RELEASE_FLAG } from "../command/flags.ts"
import { effectiveFor, type EffectiveConfig, type EffectiveValue } from "./effective.ts"

export interface HelpArgumentView {
  /** Stable id for the panel's keys. */
  id: string
  type: "positional" | "flag"
  name: string
  description: string
  required: boolean
  kind: HelpFlag["kind"] | "text"
  values?: readonly { value: string; description: string }[]
  format?: string
  /** Whether the draft already contains this argument or flag, with or without a value. */
  inDraft: boolean
  /** The value written explicitly in the draft, when there is one. */
  explicit?: string
  /** The effective configured value, for a configuration-backed flag. */
  effective?: EffectiveValue
  /** The positional slot, or the flag name the panel edits. */
  target: { type: "positional"; slot: number } | { type: "flag"; name: string }
}

export interface ReleaseParamView {
  name: string
  explicit?: string
  effective?: string
  unavailableReason?: string
}

export interface HelpCommandView {
  name: string
  summary: string
}

export interface HelpView {
  shown: boolean
  canEdit: boolean
  restriction?: string
  command?: {
    name: string
    usage: string
    summary: string
    note?: string
  }
  /** Every catalogued command, listed read-only for a draft that names none. */
  commands?: readonly HelpCommandView[]
  arguments: HelpArgumentView[]
  releaseNote: string
  releaseParams: ReleaseParamView[]
}

const RELEASE_NOTE =
  "Release parameter names are supplied by the release logic, not by a fixed list. A value set here is passed through as text."

export function buildHelpView(text: string, effective: EffectiveConfig): HelpView {
  const analysis = analyzeDraft(text)
  const command = analysis.command
  if (!command) return { shown: false, canEdit: false, arguments: [], releaseNote: RELEASE_NOTE, releaseParams: [] }

  const definition = commandHelp(command.subcommand)
  if (!definition) {
    return {
      shown: true,
      canEdit: false,
      restriction: analysis.restriction ?? `Unknown subcommand "${command.subcommand}".`,
      commands: COMMANDS.map(({ name, summary }) => ({ name, summary })),
      arguments: [],
      releaseNote: RELEASE_NOTE,
      releaseParams: [],
    }
  }

  return {
    shown: true,
    canEdit: analysis.restriction === undefined,
    ...(analysis.restriction ? { restriction: analysis.restriction } : {}),
    command: {
      name: definition.name,
      usage: definition.usage,
      summary: definition.summary,
      ...(definition.note ? { note: definition.note } : {}),
    },
    arguments: [
      ...definition.positionals.map((positional) => positionalView(analysis, positional)),
      ...definition.flags.map((flag) => flagView(analysis, flag, effective)),
    ],
    releaseNote: RELEASE_NOTE,
    // Only `run` accepts --release.<name>; resume takes the run parameters but no launch-only flag.
    releaseParams: definition.name === "run" ? releaseParamsView(analysis, effective) : [],
  }
}

function positionalView(analysis: DraftAnalysis, positional: HelpPositional): HelpArgumentView {
  const explicit = explicitPositional(analysis, positional.index)
  return {
    id: `positional-${positional.index}`,
    type: "positional",
    name: positional.label,
    description: positional.description,
    required: positional.required,
    kind: "text",
    inDraft: explicit !== undefined,
    ...(positional.values ? { values: positional.values } : {}),
    ...(explicit !== undefined ? { explicit } : {}),
    target: { type: "positional", slot: positional.index },
  }
}

function flagView(analysis: DraftAnalysis, flag: HelpFlag, effective: EffectiveConfig): HelpArgumentView {
  const found = analysis.explicitFlags.find((entry) => entry.name === flag.name)
  return {
    id: `flag-${flag.name}`,
    type: "flag",
    name: flag.name,
    description: flag.description,
    required: false,
    kind: flag.kind,
    inDraft: found !== undefined,
    ...(flag.values ? { values: flag.values } : {}),
    ...(flag.format ? { format: flag.format } : {}),
    ...(found?.value !== undefined ? { explicit: found.value } : {}),
    ...(flag.configPath ? { effective: effectiveFor(effective, flag.configPath) } : {}),
    target: { type: "flag", name: flag.name },
  }
}

function releaseParamsView(analysis: DraftAnalysis, effective: EffectiveConfig): ReleaseParamView[] {
  const explicit = new Map<string, string | undefined>()
  for (const flag of analysis.explicitFlags) {
    if (!flag.name.startsWith(RELEASE_FLAG)) continue
    explicit.set(flag.name.slice(RELEASE_FLAG.length), flag.value)
  }

  const names = new Set([...Object.keys(effective.releaseParams ?? {}), ...explicit.keys()])
  return [...names].sort((a, b) => a.localeCompare(b)).map((name) => {
    const configured = effective.releaseParams[name]
    const view: ReleaseParamView = { name }
    const draftValue = explicit.get(name)
    if (draftValue !== undefined) view.explicit = draftValue
    if (configured !== undefined) view.effective = typeof configured === "string" ? configured : JSON.stringify(configured)
    else if (effective.unavailable) view.unavailableReason = effective.unavailable
    else view.unavailableReason = "Not set in the current configuration; the release logic defines which names it accepts."
    return view
  })
}
