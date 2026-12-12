import type { GateAction } from "../engine/types.ts"

/**
 * What one gate call shows when its prompt really appears: the line with the summary, and the beacon
 * that says the run now waits for the human.
 */
export interface ApprovalPrompt {
  /** The gate action, without the `dev-rover.` prefix. */
  action: GateAction
  /** The resource the gate asserts, so two gates of one session never announce each other's prompt. */
  resource: string
  /** The text the session shows while the prompt waits. */
  text: string
  announce: (text: string) => Promise<void>
  asking?: (action: GateAction, taskId?: string) => Promise<void>
  taskId?: string
  /** The event was read for this prompt: a prompt is announced once. */
  asked?: boolean
}

/**
 * The prompts the gates of a session expect, and the one `permission.asked` subscription that
 * announces them.
 *
 * OpenCode allows every action unless a rule says otherwise, so a gate is an ordinary permission: no
 * rule or an `allow` resolves it without a prompt, and only `ask` opens one. A gate that resolves
 * without asking emits no event here, so the `approval needed` line and the `waiting` beacon appear
 * only when a human is really being asked.
 */
export class ApprovalPrompts {
  private readonly pending = new Map<string, ApprovalPrompt[]>()

  /** Registers the prompt of one gate call; the returned function withdraws it when the call ends. */
  watch(sessionID: string, prompt: ApprovalPrompt): () => void {
    const list = this.pending.get(sessionID) ?? []
    list.push(prompt)
    this.pending.set(sessionID, list)
    return () => {
      const kept = (this.pending.get(sessionID) ?? []).filter((entry) => entry !== prompt)
      if (kept.length > 0) this.pending.set(sessionID, kept)
      else this.pending.delete(sessionID)
    }
  }

  /** One `permission.asked` event: announce the prompt that expected it, once. */
  async asked(input: { sessionID: string; action: string; resources: readonly string[] }): Promise<void> {
    const list = this.pending.get(input.sessionID)
    if (!list) return
    const prompt = list.find((entry) => !entry.asked
      && input.action === `dev-rover.${entry.action}`
      && input.resources.includes(entry.resource))
    if (!prompt) return
    prompt.asked = true
    await prompt.announce(prompt.text)
    await prompt.asking?.(prompt.action, prompt.taskId)
  }
}
