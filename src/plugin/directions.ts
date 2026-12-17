import path from "node:path"
import {
  DIRECTIONS_EXPLANATION, DIRECTIONS_PRECEDENCE, type DirectionsChangeInput, type DirectionsChangeOutcome,
  type DirectionsEntry, type DirectionsRepository, type DirectionsScope,
} from "../directions/index.ts"
import type { Project } from "./project.ts"

/**
 * The discovered repositories with their repository configuration, as directions resolution reads it:
 * the project directory itself uses the project's configuration; every other repository its own
 * repository and hub files. A project that is not a git checkout still resolves `.` to its root.
 */
export function directionsRepositories(project: Project): DirectionsRepository[] {
  const repositories: DirectionsRepository[] = project.discovered.map((hit) => {
    const root = path.resolve(hit.path) === path.resolve(project.dir)
    const config = root ? project.config : project.repoConfig(hit.name)
    return { name: hit.name, names: hit.names, path: hit.path, ...(root ? { root: true } : {}), config }
  })
  const hasRoot = repositories.some((repository) => repository.root === true)
  if (!hasRoot) {
    repositories.unshift({
      name: ".",
      names: [".", "the project"],
      path: project.dir,
      root: true,
      config: project.config,
    })
  }
  return repositories
}

/** The brief the directions conversation receives: what exists, what can be targeted and the rules. */
export function directionsBrief(project: Project, repositories: readonly DirectionsRepository[], existing: readonly DirectionsEntry[]) {
  return {
    projectDir: project.dir,
    explanation: DIRECTIONS_EXPLANATION,
    precedence: DIRECTIONS_PRECEDENCE,
    existing: existing.map((entry) => ({ scope: entry.scope, target: entry.target, path: entry.path, content: entry.content })),
    repositories: repositories.map((repository) => ({
      name: repository.name,
      ...(repository.names && repository.names.length > 0 ? { aliases: repository.names } : {}),
      path: repository.path,
      ...(typeof repository.config?.directions_group === "string" ? { directions_group: repository.config.directions_group } : {}),
    })),
  }
}

export type DirectionsToolInput = { input: DirectionsChangeInput } | { error: string }

const SCOPES: readonly DirectionsScope[] = ["project", "group", "repository"]

/** Parses the `dev_rover_directions` tool input. The engine validates content, paths and guards. */
export function directionsToolInput(raw: unknown): DirectionsToolInput {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  if (value.action !== "write" && value.action !== "delete") {
    return { error: 'dev_rover_directions needs action "write" or "delete".' }
  }
  if (!SCOPES.includes(value.scope as DirectionsScope)) {
    return { error: 'dev_rover_directions needs scope "project", "group" or "repository".' }
  }
  if (value.target !== undefined && typeof value.target !== "string") {
    return { error: "dev_rover_directions target must be a string: the group name or repository name, omitted for project." }
  }
  const target = typeof value.target === "string" && value.target.trim() !== "" ? value.target.trim() : undefined
  const scope = value.scope as DirectionsScope
  if (value.action === "write") return directionsWriteInput(value, scope, target)
  return directionsDeleteInput(value, scope, target)
}

function directionsWriteInput(
  value: Record<string, unknown>,
  scope: DirectionsScope,
  target: string | undefined,
): DirectionsToolInput {
  if (typeof value.content !== "string") {
    return { error: "dev_rover_directions with action write needs content: the exact Markdown bullet list to write." }
  }
  return { input: { action: "write", scope, ...(target !== undefined ? { target } : {}), content: value.content } }
}

function directionsDeleteInput(
  value: Record<string, unknown>,
  scope: DirectionsScope,
  target: string | undefined,
): DirectionsToolInput {
  if (value.content !== undefined) return { error: "dev_rover_directions with action delete takes no content." }
  return { input: { action: "delete", scope, ...(target !== undefined ? { target } : {}) } }
}

/** What the model reads after calling the writer tool. */
function describeDirectionsScope(scope: DirectionsScope, target: string): string {
  if (scope === "project") return "project"
  if (scope === "group") return `group "${target}"`
  return `repository "${target}"`
}

export function describeDirectionsChange(outcome: DirectionsChangeOutcome): string {
  const what = describeDirectionsScope(outcome.scope, outcome.target)
  if (outcome.status === "written") return `Wrote directions for ${what} at \`${outcome.path}\`.`
  if (outcome.status === "deleted") return `Deleted directions for ${what} at \`${outcome.path}\`. Only that file was removed.`
  return `The human did not approve changing directions for ${what} at \`${outcome.path}\`. Nothing was changed.`
}

export const DIRECTIONS_KICKOFF =
  "/dev-rover directions: continue the guided directions conversation. Follow the dev-rover directions playbook in the dev-rover context; write or delete only with the dev_rover_directions tool after the human's explicit approval."
