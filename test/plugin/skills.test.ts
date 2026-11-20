import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ROLE_SKILLS, skillsSection } from "../../src/plugin/skills.ts"

describe("skills of a role", () => {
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
