import path from "node:path"
import type { DevRoverConfig } from "../config/index.ts"
import type { WorkerRole } from "../engine/types.ts"

/**
 * The agent-skills every session of a role works with. dev-rover puts them in the session's context
 * itself, instead of leaving them to the model's choice. The reviewers get the skills behind the
 * agent-skills personas (code-reviewer, security-auditor, test-engineer): the personas are not used.
 */
export const ROLE_SKILLS: Record<WorkerRole, string[]> = {
  recon: [],
  dev: ["test-driven-development", "incremental-implementation", "code-simplification", "api-and-interface-design", "frontend-ui-engineering"],
  "check-fixer": ["debugging-and-error-recovery"],
  "reviewer.code": ["code-review-and-quality"],
  "reviewer.security": ["security-and-hardening"],
  "reviewer.test": ["test-driven-development"],
  coordinator: ["shipping-and-launch"],
  "ci-fixer": ["ci-cd-and-automation", "debugging-and-error-recovery"],
}

export const PHASE_SKILLS: Record<"explore" | "plan" | "directions", string[]> = {
  explore: ["idea-refine", "interview-me", "spec-driven-development", "planning-and-task-breakdown"],
  plan: ["interview-me", "spec-driven-development", "planning-and-task-breakdown"],
  directions: ["idea-refine", "interview-me"],
}

/** The skills the phases and the roles of a run with this configuration put in context. */
export function requiredSkills(config: DevRoverConfig): string[] {
  const roles: WorkerRole[] = ["dev", "check-fixer", "coordinator", ...config.run.reviewers.map((kind) => `reviewer.${kind}` as WorkerRole)]
  if (config.ci.adapter !== "none") roles.push("ci-fixer")
  return [...new Set([...PHASE_SKILLS.explore, ...PHASE_SKILLS.plan, ...PHASE_SKILLS.directions, ...roles.flatMap((role) => ROLE_SKILLS[role])])]
}

export interface SkillText {
  id: string
  path: string
  content: string
}

/** The skills as a section of the session's context; the ones not installed are named, not invented. */
export function skillsSection(wanted: string[], available: readonly SkillText[]): string {
  if (wanted.length === 0) return ""
  const found = wanted.map((id) => available.find((skill) => skill.id === id))
  const parts = found.flatMap((skill) => (skill ? [`## Skill \`${skill.id}\`\n\nBase directory: ${path.dirname(skill.path)}\n\n${skill.content.trim()}`] : []))
  const missing = wanted.filter((_, index) => !found[index])
  if (missing.length > 0) {
    const named = missing.map((id) => `\`${id}\``).join(", ")
    parts.push(`## Skills not installed\n\n${named}: apply their principles from what you know of them.`)
  }
  return ["# Skills of your role\n\nAlready loaded for you: follow them, do not load them again.", ...parts].join("\n\n")
}
