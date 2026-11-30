import type { Plugin } from "@opencode/plugin"
import type { CaptureQuestion } from "../engine/capture.ts"
import type { ToolSource } from "./gate.ts"

type Context = Pick<Plugin.Context, "tool">

/**
 * The native form `capture` asks through, built from OpenCode's `question` tool. Undefined when
 * OpenCode offers no such tool, or when there is no tool call to show the form on.
 *
 * The card is recorded with the tool call it belongs to (see `setupQuestions`): asked from the
 * command executor, which has no call of its own, no client would have a place to draw it and the
 * capture would wait for an answer nobody can see. Only a capture that runs inside a tool call
 * (the bare one, through `dev_rover_capture`) names one, and only there is the form asked.
 */
export async function captureQuestions(
  ctx: Context,
  sessionID: string,
  agent: string,
  source?: ToolSource,
): Promise<((questions: CaptureQuestion[]) => Promise<string[][] | undefined>) | undefined> {
  if (!source) return undefined
  const tool = (await ctx.tool.list()).find((candidate) => candidate.id === "question")
  if (!tool) return undefined
  const signal = new AbortController().signal
  return async (questions) => {
    try {
      const result = await tool.execute({ questions } as never, {
        sessionID: sessionID as never,
        agent: agent as never,
        messageID: source.messageID as never,
        id: source.id as never,
        signal,
        progress: async () => {},
      })
      const output = result.output as { answers?: string[][] } | undefined
      if (!Array.isArray(output?.answers)) throw new Error("OpenCode did not return a capture answer.")
      return output.answers
    } catch (error) {
      if (/user dismissed this question|questiontool\.cancellederror/i.test(String(error))) return undefined
      throw error
    }
  }
}
