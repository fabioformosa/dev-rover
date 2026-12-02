import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { CaptureQuestion } from "../../src/engine/capture.ts"
import { captureQuestions } from "../../src/plugin/capture-questions.ts"

/**
 * The warm path kept for the OpenCode fix: a nested `question` call has no tool part of its own, so
 * its form is never drawn. Production no longer wires it (see the module header); these tests keep
 * its behaviour when a caller does.
 */

const QUESTIONS: CaptureQuestion[] = [{ header: "assignee", question: "Assignee (login)", options: [] }]

function context(question?: (input: unknown, call: Record<string, unknown>) => Promise<unknown>) {
  const tools = question ? [{ id: "question", execute: question }] : [{ id: "other", execute: async () => ({}) }]
  return { tool: { list: async () => tools } } as never
}

describe("captureQuestions", () => {
  it("returns undefined when the caller has no tool call to name", async () => {
    assert.equal(await captureQuestions(context(async () => ({})), "ses_1", "build"), undefined)
  })

  it("returns undefined when OpenCode offers no question tool", async () => {
    assert.equal(await captureQuestions(context(), "ses_1", "build", { messageID: "msg_1", id: "call_1" }), undefined)
  })

  it("asks with the caller's session, agent, message and call ids", async () => {
    const calls: Array<Record<string, unknown>> = []
    const inputs: unknown[] = []
    const ask = await captureQuestions(
      context(async (input, call) => {
        inputs.push(input)
        calls.push(call)
        return { content: "", output: { answers: [["octocat"]] } }
      }),
      "ses_1",
      "build",
      { messageID: "msg_9", id: "call_9" },
    )

    assert.ok(ask)
    assert.deepEqual(await ask(QUESTIONS), [["octocat"]])
    assert.deepEqual(inputs, [{ questions: QUESTIONS }])
    assert.equal(calls[0]!.sessionID, "ses_1")
    assert.equal(calls[0]!.agent, "build")
    assert.equal(calls[0]!.messageID, "msg_9")
    assert.equal(calls[0]!.id, "call_9")
    assert.ok(calls[0]!.signal instanceof AbortSignal)
  })

  it("treats a dismissed question as no answer", async () => {
    const ask = await captureQuestions(
      context(async () => { throw new Error("The user dismissed this question") }),
      "ses_1",
      "build",
      { messageID: "msg_1", id: "call_1" },
    )

    assert.ok(ask)
    assert.equal(await ask(QUESTIONS), undefined)
  })
})
