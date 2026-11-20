import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { SkillRun } from "../adapters/release.ts"
import type { Brief, WorkerRole, Workspace } from "../engine/types.ts"

const SKILL_DIR = fileURLToPath(new URL("../../skills/dev-rover/", import.meta.url))
const cache = new Map<string, string>()

export function playbook(relative: string): string {
  let text = cache.get(relative)
  if (text === undefined) {
    text = readFileSync(`${SKILL_DIR}${relative}`, "utf8")
    cache.set(relative, text)
  }
  return text
}

function roleFile(role: WorkerRole): string {
  return role.startsWith("reviewer.") ? "roles/reviewer.md" : `roles/${role}.md`
}

/** What a worker session receives as context: its playbook, the skills of its role and its brief. */
export function workerContext(role: WorkerRole, brief: Brief, workspaces: Workspace[], skills = ""): string {
  const where = workspaces.map((w) => `- ${w.repo === "." ? "repository" : w.repo}: ${w.path} (branch ${w.branch})`).join("\n")
  return [
    playbook(roleFile(role)),
    ...(skills ? [skills] : []),
    "## Your worktrees",
    where,
    "## Brief",
    "```json",
    JSON.stringify(brief, null, 2),
    "```",
  ].join("\n\n")
}

export function workerKickoff(role: WorkerRole, brief: Brief): string {
  return `dev-rover ${brief.task.id} · ${role} · turn ${brief.turn}. Your playbook and your brief are in the dev-rover context. Do your turn, then answer with the JSON report only.`
}

/** What a release skill's session receives: the releaser playbook, the skill and the operation. */
export function releaserContext(run: SkillRun, skills: string): string {
  return [
    playbook("roles/releaser.md"),
    ...(skills ? [skills] : []),
    "## Brief",
    "```json",
    JSON.stringify({ operation: run.operation, skill: run.skill, worktree: run.directory, ...run.input }, null, 2),
    "```",
  ].join("\n\n")
}

export function releaserKickoff(run: SkillRun): string {
  return `dev-rover ${run.input.taskId} · release ${run.operation} of ${run.input.repo}. Your playbook, the skill \`${run.skill}\` and your brief are in the dev-rover context. Do the ${run.operation}, then answer with the JSON only.`
}

/** What the main session receives when an explore or a plan starts: the playbook, its skills and the brief. */
export function phaseContext(phase: "explore" | "plan", brief: unknown, skills = ""): string {
  return [
    playbook(`phases/${phase}.md`),
    ...(skills ? [skills] : []),
    "## Brief",
    "```json",
    JSON.stringify(brief, null, 2),
    "```",
  ].join("\n\n")
}

/** The JSON report a worker ended with: the whole message, a fenced block, or the outermost object. */
export function extractReport(text: string): unknown {
  const trimmed = text.trim()
  const candidates = [trimmed, ...[...trimmed.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => m[1]!).reverse()]
  const first = trimmed.indexOf("{")
  const last = trimmed.lastIndexOf("}")
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // try the next candidate
    }
  }
  return text
}
