import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { ToolSource } from "./gate.ts"
import type { SetupQuestion } from "./setup.ts"

/**
 * OpenCode exposes its native question form as a registered tool, not as a plugin context method.
 * The form records the tool call it belongs to (`metadata.tool`), and a client shows it with that
 * call: asked from inside a tool call (the launch of a run), it must name that call, or no client
 * has a place to show it and the run waits for an answer nobody can see.
 */
export function setupQuestions(ctx: Pick<Plugin.Context, "tool">, sessionID: string, agent: string, signal: AbortSignal, source?: ToolSource) {
  const id = randomUUID()
  let turn = 0
  return async (questions: SetupQuestion[]): Promise<string[][] | undefined> => {
    const tool = (await ctx.tool.list()).find((candidate) => candidate.id === "question")
    if (!tool) throw new Error("This OpenCode does not offer the interactive question tool. Use /dev-rover init for non-interactive setup.")
    turn++
    try {
      const result = await tool.execute({ questions } as never, {
        sessionID: sessionID as never,
        agent: agent as never,
        messageID: (source?.messageID ?? `msg_dev-rover-setup-${id}`) as never,
        id: (source?.id ?? `call_dev-rover-setup-${id}-${turn}`) as never,
        signal,
        progress: async () => {},
      })
      const output = result.output as { answers?: string[][] } | undefined
      if (!Array.isArray(output?.answers)) throw new Error("OpenCode did not return a setup answer.")
      return output.answers
    } catch (error) {
      if (signal.aborted || /user dismissed this question|questiontool\.cancellederror/i.test(String(error))) return undefined
      throw error
    }
  }
}
