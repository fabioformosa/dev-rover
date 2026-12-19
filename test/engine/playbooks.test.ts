import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

const playbook = (role: string) => readFileSync(new URL(`../../skills/dev-rover/roles/${role}.md`, import.meta.url), "utf8")

describe("playbooks — the developer declares a proof per criterion", () => {
  const dev = playbook("dev")

  it("asks for the proof before reporting, one per criterion", () => {
    assert.match(dev, /Before you report, prove each acceptance criterion/)
    assert.match(dev, /1-based index in the brief's\s+`task\.acceptanceCriteria`/)
  })

  it("names the test and the mutation, or none with a reason", () => {
    assert.match(dev, /name the test that covers it and the mutation that makes that test fail/)
    assert.match(dev, /`none` with the reason no test can prove it/)
    assert.match(dev, /A proof is only a proof when the mutation makes the test fail/)
  })

  it("accumulates across turns, the newest entry replacing the earlier one", () => {
    assert.match(dev, /A later turn that adds behaviour proves it the same\s+way/)
    assert.match(dev, /the newest entry for a criterion replacing the earlier one/)
  })

  it("carries the proof in the report's sample", () => {
    assert.match(dev, /"proofs":\s*\[\s*\{\s*"criterion": 2/)
    assert.match(dev, /A report without `proofs` is accepted and changes nothing/)
  })
})

describe("playbooks — the reviewer verifies every proof", () => {
  const reviewer = playbook("reviewer")

  it("reads one entry per criterion, and a missing one as no proof declared", () => {
    assert.match(reviewer, /one entry per acceptance criterion, in order/)
    assert.match(reviewer, /which reads "no proof declared for criterion N"/)
  })

  it("requires the reviewer to open every declared proof", () => {
    assert.match(reviewer, /Open every declared test and check by reading that\s+its mutation would make it fail/)
    assert.match(reviewer, /A missing or false proof is a MUST-FIX under its criterion/)
  })

  it("requires a mutation and the real mechanism, and the two assertions for model-facing text", () => {
    assert.match(reviewer, /names the mutation the test must catch/)
    assert.match(reviewer, /requires the real mechanism:\s*the real shell, hook or host, never a copy of it/)
    assert.match(reviewer, /require a\s+positive and a negative assertion: first that the text is present, then that it is gone/)
  })

  it("defines a required behaviour as a criterion or a security property", () => {
    assert.match(reviewer, /\*\*A required behaviour is an acceptance criterion or a security property\.\*\*/)
  })

  it("tells a finding about an undeclared check to name it with needsCheck, without stopping the run", () => {
    assert.match(reviewer, /raise it as a MUST-FIX with\s+`needsCheck`/)
    assert.match(reviewer, /may name any check it needs,\s+declared or not/)
    assert.match(reviewer, /never runs it itself/)
    assert.doesNotMatch(reviewer, /the run stops right after this review/)
    assert.doesNotMatch(reviewer, /repository owner declares/)
  })

  it("shows needsCheck as a plain id or command line, never a composite no check can match", () => {
    // The engine compares the value with a check's id or its command line alone: a sample like
    // "e2e: npm run e2e" matches neither, so a reviewer copying it does not name a declared check.
    assert.match(reviewer, /"needsCheck": "npm run e2e"/)
    assert.doesNotMatch(reviewer, /"needsCheck": "[^"]*:\s[^"]*"/)
  })
})

describe("playbooks — an undeclared check reaches the coordinator and the developer", () => {
  const reviewer = playbook("reviewer")
  const coordinator = playbook("coordinator")
  const dev = playbook("dev")

  it("tells reviewers and the coordinator to read the brief's evidence", () => {
    for (const [role, text] of [["reviewer", reviewer], ["coordinator", coordinator]] as const) {
      assert.match(text, /brief's `evidence` block/, role)
      assert.match(text, /`finding`, `command` and `result`/, role)
    }
  })

  it("lets the coordinator ask the developer for the evidence or drop the finding with a reason", () => {
    assert.match(coordinator, /declared check runs with the next development turn/)
    assert.match(coordinator, /development \(`dev`\) agent\s+to collect that evidence/)
    assert.match(coordinator, /drop a reviewer MUST-FIX through the `dropped` ledger with a reason/)
    assert.match(coordinator, /Do not run the command yourself/)
    assert.match(coordinator, /do not ask anyone to add it to `\.dev-rover\/repo\.jsonc`/)
    assert.doesNotMatch(coordinator, /repository owner adds it/)
    assert.doesNotMatch(coordinator, /repository owner adds/)
  })

  it("tells the developer to run one-off evidence once and report it in evidence", () => {
    assert.match(dev, /run it once in the worktree/)
    assert.match(dev, /do not add it to the repository config/)
    assert.match(dev, /fix code if it shows a defect/)
    assert.match(dev, /report it in `evidence`/)
    assert.match(dev, /"finding": "<change-request finding title>"/)
    assert.match(dev, /"command": "<command run>"/)
    assert.match(dev, /"result": "<what it showed/)
  })
})

describe("playbooks — an alignment narrows the review", () => {
  const reviewer = playbook("reviewer")
  const coordinator = playbook("coordinator")

  for (const [role, text] of [["reviewer", reviewer], ["coordinator", coordinator]] as const) {
    it(`${role} reads the alignment's main commit as the review base`, () => {
      assert.match(text, /git diff <alignment\.main>/)
      assert.match(text, /conflict files|conflict resolutions/)
      assert.match(text, /files\s+(the developer\s+)?changed beyond\s+the automatic merge/)
      assert.match(text, /content identical to main is context/)
      assert.match(text, /never a MUST-FIX/)
    })
  }

  it("no longer sends the reviewer to reviewFrom unconditionally on a later review", () => {
    assert.match(reviewer, /On a later review without an alignment/)
    assert.doesNotMatch(reviewer, /On a later review, first check every MUST-FIX/)
  })

  it("no longer sends the coordinator to reviewFrom alone", () => {
    assert.match(coordinator, /with an open `alignment`/)
    assert.doesNotMatch(coordinator, /Look at the diff yourself, in each repository of the brief: from its/)
  })
})
