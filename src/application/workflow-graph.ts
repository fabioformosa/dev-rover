import type { RehearsalGraphEdge, RehearsalGraphNode, RehearsalWorkflowGraph } from "../ui/contracts/index.ts"
import { isSingleRepositoryFixture } from "./rehearsal/fixtures.ts"
import type { RehearsalFixtureDefinition } from "./rehearsal/types.ts"

const STEP_LABELS: Record<string, string> = {
  branch: "Create branch & worktree",
  develop: "Develop",
  checks: "Local checks",
  review: "Independent reviewers",
  push: "Push branch",
  "branch-ci": "Branch CI",
  checkpoint: "Human checkpoint",
  merge: "Merge or pull request",
  "target-push": "Push target branch",
  "target-ci": "Target CI",
  release: "Release",
  cleanup: "Clean up",
}

const LEG_LEVEL_STEPS = [
  "branch",
  "checks",
  "review",
  "push",
  "branch-ci",
  "checkpoint",
  "merge",
  "target-push",
  "target-ci",
  "release",
  "cleanup",
] as const

export type RehearsalLoopId = "checks" | "review" | "branch-ci" | "target-ci"

function legNodeId(legIndex: number): string {
  return `leg${legIndex + 1}`
}

function repoNodeId(legIndex: number, repo: string): string {
  return `leg${legIndex + 1}:${repo}`
}

/** Stable node id shared by the rehearsal timeline and the parameterized workflow graph. */
export function rehearsalStepNodeId(fixture: RehearsalFixtureDefinition, legIndex: number, stepId: string): string {
  if (isSingleRepositoryFixture(fixture)) return stepId
  return `leg${legIndex + 1}:${stepId}`
}

/** Stable development node id for one repository of a leg. */
export function rehearsalDevNodeId(fixture: RehearsalFixtureDefinition, legIndex: number, repo: string): string {
  if (isSingleRepositoryFixture(fixture)) return "develop"
  return `leg${legIndex + 1}:${repo}:develop`
}

/** Stable feedback-loop edge id; identical to slice 116's loop ids on the single-repository fixture. */
export function rehearsalLoopEdgeId(fixture: RehearsalFixtureDefinition, legIndex: number, loopKind: RehearsalLoopId): string {
  if (isSingleRepositoryFixture(fixture)) return loopKind
  return `leg${legIndex + 1}:${loopKind}`
}

function sequenceId(legIndex: number, from: string, to: string): string {
  return `seq:${legIndex}:${from}->${to}`
}

function legDependencies(fixture: RehearsalFixtureDefinition, legIndex: number): number[] {
  const leg = fixture.legs[legIndex]!
  if (leg.after !== undefined) return [...leg.after]
  return legIndex > 0 ? [legIndex - 1] : []
}

/**
 * The single shared builder for the designer graph and rehearsal highlighting. For the
 * single-repository fixture its step node ids (`branch`, `develop`, `checks`, `review`, `push`,
 * `branch-ci`, `checkpoint`, `merge`, `target-push`, `target-ci`, `release`, `cleanup`) and feedback
 * loop edge ids (`checks`, `review`, `branch-ci`, `target-ci`) are exactly slice 116's workflow
 * model ids; multi-leg and multi-repo fixtures add stable leg/repository segments.
 */
export function buildRehearsalWorkflowGraph(fixture: RehearsalFixtureDefinition): RehearsalWorkflowGraph {
  const nodes: RehearsalGraphNode[] = []
  const edges: RehearsalGraphEdge[] = []
  for (const leg of fixture.legs) {
    nodes.push({
      id: legNodeId(leg.index),
      kind: "leg",
      legIndex: leg.index,
      stepId: undefined,
      label: `Leg ${leg.index + 1}`,
    })
    for (const repo of leg.repos) {
      nodes.push({
        id: repoNodeId(leg.index, repo),
        kind: "repo",
        legIndex: leg.index,
        repo,
        label: repo,
      })
      edges.push({
        id: `repo:${leg.index}:${repo}`,
        from: legNodeId(leg.index),
        to: repoNodeId(leg.index, repo),
        kind: "repo",
      })
      nodes.push({
        id: rehearsalDevNodeId(fixture, leg.index, repo),
        kind: "step",
        legIndex: leg.index,
        repo,
        stepId: "develop",
        label: `Develop - ${repo}`,
      })
    }
    for (const stepId of LEG_LEVEL_STEPS) {
      nodes.push({
        id: rehearsalStepNodeId(fixture, leg.index, stepId),
        kind: "step",
        legIndex: leg.index,
        stepId,
        label: STEP_LABELS[stepId] ?? stepId,
      })
    }
    const devIds = leg.repos.map((repo) => rehearsalDevNodeId(fixture, leg.index, repo))
    const firstDev = devIds[0]!
    const branchId = rehearsalStepNodeId(fixture, leg.index, "branch")
    for (const devId of devIds) {
      edges.push({ id: sequenceId(leg.index, branchId, devId), from: branchId, to: devId, kind: "sequence" })
    }
    const firstLegStep = rehearsalStepNodeId(fixture, leg.index, "checks")
    for (const devId of devIds) {
      edges.push({ id: sequenceId(leg.index, devId, firstLegStep), from: devId, to: firstLegStep, kind: "sequence" })
    }
    for (let index = 1; index < LEG_LEVEL_STEPS.length; index++) {
      const from = rehearsalStepNodeId(fixture, leg.index, LEG_LEVEL_STEPS[index - 1]!)
      const to = rehearsalStepNodeId(fixture, leg.index, LEG_LEVEL_STEPS[index]!)
      edges.push({ id: sequenceId(leg.index, from, to), from, to, kind: "sequence" })
    }
    const feedback: ReadonlyArray<{ kind: RehearsalLoopId; from: string }> = [
      { kind: "checks", from: rehearsalStepNodeId(fixture, leg.index, "checks") },
      { kind: "review", from: rehearsalStepNodeId(fixture, leg.index, "review") },
      { kind: "branch-ci", from: rehearsalStepNodeId(fixture, leg.index, "branch-ci") },
      { kind: "target-ci", from: rehearsalStepNodeId(fixture, leg.index, "target-ci") },
    ]
    for (const loop of feedback) {
      edges.push({
        id: rehearsalLoopEdgeId(fixture, leg.index, loop.kind),
        from: loop.from,
        to: firstDev,
        kind: "feedback",
        loopKind: loop.kind,
      })
    }
    for (const dependency of legDependencies(fixture, leg.index)) {
      edges.push({
        id: `dep:${dependency}->${leg.index}`,
        from: legNodeId(dependency),
        to: legNodeId(leg.index),
        kind: "dependency",
      })
    }
  }
  return { fixtureId: fixture.id, nodes, edges }
}
