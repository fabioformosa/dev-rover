import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { CaptureQuestion } from "../engine/capture.ts"

type Context = Pick<Plugin.Context, "tool">

/**
 * The native form `capture` asks through, built from OpenCode's `question` tool. Undefined when
 * OpenCode offers no such tool; dismissing the form resolves to undefined, which is not an error.
 */
export async function captureQuestions(
  ctx: Context,
  sessionID: string,
  agent: string,
): Promise<((questions: CaptureQuestion[]) => Promise<string[][] | undefined>) | undefined> {
  const tool = (await ctx.tool.list()).find((candidate) => candidate.id === "question")
  if (!tool) return undefined
  const id = randomUUID()
  let turn = 0
  const signal = new AbortController().signal
  return async (questions) => {
    try {
      const result = await tool.execute({ questions } as never, {
        sessionID: sessionID as never,
        agent: agent as never,
        messageID: `msg_dev-rover-capture-${id}` as never,
        id: `call_dev-rover-capture-${id}-${++turn}` as never,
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
