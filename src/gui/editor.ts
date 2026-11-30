import { applyFlagValue, applyPositionalValue, applyReleaseParamValue, findDevRoverCommand, type EditResult } from "../command/draft.ts"

/** The part of the Desktop composer the help writes to. There is deliberately no send. */
export interface DraftComposer {
  text(): string
  setText(text: string): void
  /** False while the composer runs shell commands; help applies to prompt-mode drafts only. */
  quotable(): boolean
}

export type HelpEditTarget =
  | { type: "positional"; slot: number }
  | { type: "flag"; name: string }
  | { type: "release"; name: string }

/** What the composer pill shows, or undefined when help does not apply. */
export interface HelpPillView {
  label: string
  icon: "help"
  title: string
}

/** Whether the composer pill appears for this draft: prompt mode only, with a command present. */
export function helpPillVisible(text: string, quotable: boolean): boolean {
  return quotable && findDevRoverCommand(text) !== undefined
}

/**
 * The pill content for a screen, or undefined when help does not apply. The screen's `quotable()`
 * is false in shell mode, where `text()` is a shell command that may merely look like one.
 */
export function helpPillView(screen: { composer: DraftComposer }): HelpPillView | undefined {
  const composer = screen.composer
  const text = composer.text()
  if (!helpPillVisible(text, composer.quotable())) return undefined
  const command = findDevRoverCommand(text)?.subcommand
  return {
    label: "dev-rover help",
    icon: "help",
    title: command ? `Help for /dev-rover ${command}` : "Help for /dev-rover",
  }
}

/**
 * Applies one explicit user choice to the draft. It only ever replaces the text: the composer's
 * send action is never reached, so opening or using help cannot submit the command. It re-checks
 * `quotable()` so an open popover cannot edit a draft that switched to shell mode.
 */
export function applyHelpTarget(composer: DraftComposer, target: HelpEditTarget, value: string): EditResult {
  if (!composer.quotable()) {
    return { ok: false, reason: "Help edits prompt-mode drafts only; the composer is running a shell command." }
  }

  const draft = composer.text()
  let result: EditResult
  if (target.type === "positional") result = applyPositionalValue(draft, target.slot, value)
  else if (target.type === "release") result = applyReleaseParamValue(draft, target.name, value)
  else result = applyFlagValue(draft, target.name, value)

  if (result.ok && result.text !== draft) composer.setText(result.text)
  return result
}
