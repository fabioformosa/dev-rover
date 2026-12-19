/**
 * The one ending every message dev-rover renders itself closes with: what the human can do next.
 *
 * One helper keeps the layout the same wherever a call to action appears, and the icon vocabulary
 * stays closed so a new surface picks an icon instead of inventing one.
 */

import { MONO, STATE } from "./format.ts"

export type ActionKind =
  | "answer"
  | "value"
  | "cancel"
  | "run"
  | "plan"
  | "explore"
  | "doctor"
  | "resume"
  | "merge"
  | "status"
  | "capture"
  | "warning"
  | "error"

/** The icons an action may carry; `▸` is the fallback when no kind applies. */
export const ACTION_ICONS: Record<ActionKind, string> = {
  answer: MONO.reply,
  value: MONO.edit,
  cancel: MONO.cross,
  run: MONO.run,
  plan: MONO.plan,
  explore: MONO.explore,
  doctor: MONO.doctor,
  resume: MONO.rework,
  merge: MONO.merge,
  status: MONO.status,
  capture: MONO.plus,
  warning: STATE.attention,
  error: STATE.blocked,
}

const FALLBACK_ICON = MONO.run

/** Icons for the setup wizard's sections and known adapters; everything else gets `▸`. */
const OPTION_ICONS: Record<string, string> = {
  "task tracker": MONO.plus,
  repository: MONO.merge,
  ci: MONO.status,
  release: MONO.run,
  run: MONO.run,
  "ai models": MONO.explore,
  "task templates": MONO.plan,
  "local-md": MONO.plan,
  jira: MONO.plus,
  "github-issues": MONO.plus,
  none: MONO.cross,
  "github-actions": MONO.run,
  jenkins: MONO.run,
  github: MONO.merge,
  command: MONO.run,
  skill: MONO.plan,
}

/** One action: a short label, the exact command and condition, and the icon family it belongs to. */
export interface Action {
  kind?: ActionKind
  label: string
  detail: string
}

/** The closing block: its title, a blank line, then one numbered row per action. */
export function actionsBlock(actions: readonly Action[]): string {
  if (actions.length === 0) return ""
  const rows = actions.map((action, index) => `${index + 1}. ${iconOf(action.kind)} **${action.label}** — ${action.detail}`)
  return [`**What do I do now?**`, "", ...rows].join("\n")
}

/** The icon of an action kind, or the neutral marker when the action names none. */
function iconOf(kind: ActionKind | undefined): string {
  return kind ? ACTION_ICONS[kind] : FALLBACK_ICON
}

/** The icon of a setup option: a section or a known adapter, else the neutral marker. */
export function optionIcon(label: string): string {
  return OPTION_ICONS[label.trim().toLowerCase()] ?? FALLBACK_ICON
}
