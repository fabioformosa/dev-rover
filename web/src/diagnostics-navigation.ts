import type { DiagnosticScreen, DiagnosticTarget } from "../../src/ui/contracts/index.ts"

/** The focus parameter the shell hands to a view: a config section, property and optional repository. */
export interface DiagnosticFocus {
  readonly section?: string
  readonly property?: string
  readonly repository?: string
  /** The screen the finding originally named when it is not built yet and falls back to All settings. */
  readonly fallbackScreen?: DiagnosticScreen
}

export interface ShellRouteState {
  readonly sectionId: string
  readonly focus?: DiagnosticFocus
}

const SCREEN_LABELS: Record<DiagnosticScreen, string> = {
  settings: "All settings",
  connect: "Connect",
  repos: "Repos",
  workflow: "Workflow",
  "work-items": "Work items",
}

export function screenLabel(screen: DiagnosticScreen): string {
  return SCREEN_LABELS[screen]
}

/**
 * Resolves a typed finding target through the shared shell route and focus parameter.
 * Screens not built yet fall back to All settings focused on the same property; a target without a
 * section or property has no destination and therefore no link.
 */
export function resolveDiagnosticTarget(target: DiagnosticTarget | undefined): ShellRouteState | undefined {
  if (!target) return undefined
  if (!target.property && !target.section) return undefined
  const focus: DiagnosticFocus = {
    ...(target.section ? { section: target.section } : {}),
    ...(target.property ? { property: target.property } : {}),
    ...(target.repository ? { repository: target.repository } : {}),
    ...(target.screen !== "settings" ? { fallbackScreen: target.screen } : {}),
  }
  return { sectionId: "settings", focus }
}

/** The visible label of a finding's navigation affordance. */
export function targetLabel(target: DiagnosticTarget): string {
  const destination = target.screen === "settings" ? "All settings" : `${screenLabel(target.screen)} (opens All settings)`
  const detail = target.property ?? target.section
  return detail ? `Go to ${destination}: ${detail}` : `Go to ${destination}`
}
