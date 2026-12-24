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

/** Why each required skill is required: the phases and roles that put it in a session's context. */
export function requiredSkillReasons(config: DevRoverConfig): Map<string, string[]> {
  const roles: WorkerRole[] = ["dev", "check-fixer", "coordinator", ...config.run.reviewers.map((kind) => `reviewer.${kind}` as WorkerRole)]
  if (config.ci.adapter !== "none") roles.push("ci-fixer")
  const reasons = new Map<string, string[]>()
  const add = (id: string, reason: string) => {
    const list = reasons.get(id) ?? []
    if (!list.includes(reason)) list.push(reason)
    reasons.set(id, list)
  }
  for (const [phase, ids] of Object.entries(PHASE_SKILLS)) for (const id of ids) add(id, phase)
  for (const role of roles) for (const id of ROLE_SKILLS[role]) add(id, role)
  return reasons
}
