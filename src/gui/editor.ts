import { applyFlagValue, applyPositionalValue, applyReleaseParamValue, findDevRoverCommand, type EditResult } from "../command/draft.ts"

/** The part of the Desktop composer the help writes to. There is deliberately no send. */
export interface DraftComposer {
  text(): string
  setText(text: string): void
}

export type HelpEditTarget =
  | { type: "positional"; slot: number }
  | { type: "flag"; name: string }
  | { type: "release"; name: string }

/** Whether the composer pill appears for this draft. */
export function helpPillVisible(text: string): boolean {
  return findDevRoverCommand(text) !== undefined
}

/**
 * Applies one explicit user choice to the draft. It only ever replaces the text: the composer's
 * send action is never reached, so opening or using help cannot submit the command.
 */
export function applyHelpTarget(composer: DraftComposer, target: HelpEditTarget, value: string): EditResult {
  const draft = composer.text()
  const result =
    target.type === "positional"
      ? applyPositionalValue(draft, target.slot, value)
      : target.type === "release"
        ? applyReleaseParamValue(draft, target.name, value)
        : applyFlagValue(draft, target.name, value)

  if (result.ok && result.text !== draft) composer.setText(result.text)
  return result
}
