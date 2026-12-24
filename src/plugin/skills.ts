import path from "node:path"

export { PHASE_SKILLS, ROLE_SKILLS, requiredSkillReasons, requiredSkills } from "../application/skill-requirements.ts"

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
