import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { PHASE_SKILLS, ROLE_SKILLS, skillsSection } from "../../src/plugin/skills.ts"

describe("skills of a role", () => {
  it("preloads task breakdown for explore and plan", () => {
    assert.ok(PHASE_SKILLS.explore.includes("planning-and-task-breakdown"))
    assert.ok(PHASE_SKILLS.plan.includes("planning-and-task-breakdown"))
  })

  it("preloads the interview, spec and task breakdown skills for plan", () => {
    assert.deepEqual(PHASE_SKILLS.plan, ["interview-me", "spec-driven-development", "planning-and-task-breakdown"])
  })

  it("preloads the interview skills for the directions conversation", () => {
    assert.deepEqual(PHASE_SKILLS.directions, ["idea-refine", "interview-me"])
  })

  it("preloads simplification, API design and UI engineering for developers", () => {
    for (const id of ["code-simplification", "api-and-interface-design", "frontend-ui-engineering"]) {
      assert.ok(ROLE_SKILLS.dev.includes(id), id)
    }
  })

  it("gives the reviewers the skills behind the agent-skills personas", () => {
    assert.deepEqual(ROLE_SKILLS["reviewer.code"], ["code-review-and-quality"])
    assert.deepEqual(ROLE_SKILLS["reviewer.security"], ["security-and-hardening"])
    assert.deepEqual(ROLE_SKILLS["reviewer.test"], ["test-driven-development"])
  })

  it("puts the content of each skill in context with its base directory, and names the missing ones", () => {
    const text = skillsSection(["code-review-and-quality", "security-and-hardening"], [
      { id: "code-review-and-quality", path: "/skills/code-review-and-quality/SKILL.md", content: "Review on five axes." },
      { id: "other", path: "/skills/other/SKILL.md", content: "Not this one." },
    ])
    assert.match(text, /## Skill `code-review-and-quality`/)
    assert.match(text, /Base directory: [\\/]skills[\\/]code-review-and-quality/)
    assert.match(text, /Review on five axes\./)
    assert.doesNotMatch(text, /Not this one/)
    assert.match(text, /`security-and-hardening`: apply their principles/)
  })

  it("is empty for a role without skills", () => {
    assert.equal(skillsSection([], []), "")
  })
})
