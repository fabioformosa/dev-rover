import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { commitMessageProblem, renderCommitMessage } from "../../src/config/commit-message.ts"

describe("vcs.commit_message rendering", () => {
  it("renders the id, the tracker type and the title verbatim", () => {
    const message = renderCommitMessage("[{id}] {type}: {summary}", { id: "ABC-7", type: "Story", title: "Export invoices as CSV" })

    assert.equal(message, "[ABC-7] Story: Export invoices as CSV")
  })

  it("renders an absent or blank tracker type as task", () => {
    assert.equal(renderCommitMessage("{type}: {summary}", { id: "ABC-7", title: "x" }), "task: x")
    assert.equal(renderCommitMessage("{type}: {summary}", { id: "ABC-7", type: "   ", title: "x" }), "task: x")
  })

  it("leaves braces inside the title alone", () => {
    assert.equal(renderCommitMessage("{summary}", { id: "ABC-7", title: "read {foo} as text" }), "read {foo} as text")
  })

  it("rejects a template that spans more than one line", () => {
    const problem = commitMessageProblem("[{id}] {type}: {summary}\n")

    assert.ok(problem)
    assert.match(problem, /single line/)
  })

  it("folds a line break in the title onto one line", () => {
    assert.equal(renderCommitMessage("{type}: {summary}", { id: "ABC-7", title: "first line\nsecond line" }), "task: first line second line")
  })

  it("names the allowed placeholders when the template holds another one", () => {
    const problem = commitMessageProblem("{type}({foo}): {summary}")

    assert.ok(problem)
    assert.match(problem, /\{foo\}/)
    assert.match(problem, /\{id\}/)
    assert.match(problem, /\{type\}/)
    assert.match(problem, /\{summary\}/)
  })

  it("accepts every allowed placeholder", () => {
    assert.equal(commitMessageProblem("{type}({id}): {summary}"), undefined)
  })

  it("refuses to render a template it would leave a placeholder in", () => {
    assert.throws(() => renderCommitMessage("{type}({foo}): {summary}", { id: "ABC-7", title: "x" }), /\{id\}, \{type\} and \{summary\}/)
  })
})
