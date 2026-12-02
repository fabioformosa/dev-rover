import type { Plugin } from "@opencode/plugin"
import type { CaptureQuestion } from "../engine/capture.ts"
import type { ToolSource } from "./gate.ts"

type Context = Pick<Plugin.Context, "tool">

/**
 * Warm path: not called by production right now.
 *
 * This module executes OpenCode's `question` tool from inside `dev_rover_capture`, passing the outer
 * call's `messageID` and id. OpenCode keys tool parts by the call id and draws a form through
 * `metadata.tool`, but a nested call has no part of its own: its form is never delivered and
 * `Form.ask` waits forever. `captureTool` therefore no longer calls it: the agent asks the declared
 * fields with its own `question` call before the tool, and the tool validates the answers in
 * `placement`.
 *
 * Upstream to monitor, not changed here:
 * - #57450 plugin API: let plugins create forms — https://github.com/anomalyco/opencode/issues/57450
 *   (a duplicate of #51108 — https://github.com/anomalyco/opencode/issues/51108)
 * - PR #51142 adds `ctx.session.form` (create/list/get/reply/cancel) —
 *   https://github.com/anomalyco/opencode/pull/51142
 * - #59759 question-tool forms arrive without `location` and never render —
 *   https://github.com/anomalyco/opencode/issues/59759
 *
 * Rewire `captureTool` to call this module again once the installed OpenCode can create and render
 * a form opened by a programmatic call: the `ctx.session.form` API of #51142, or the location fix of
 * #59759. Until then the engine's `placement` path is the production one.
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
