import type {
  RehearsalBlockingReason,
  RehearsalCatalogRequest,
  RehearsalCatalogResponse,
  RehearsalDraftIssue,
  RehearsalFixtureId,
  RehearsalFixtureOption,
  RehearsalScenarioId,
  RehearsalScenarioOption,
  RehearsalSimulateRequest,
  RehearsalSimulateResponse,
} from "../../ui/contracts/index.ts"
import { buildRehearsalWorkflowGraph } from "../workflow-graph.ts"
import { firstEligibleTarget, fixtureApplicability, scenarioApplicability } from "./applicability.ts"
import { fixtureById, REHEARSAL_FIXTURES } from "./fixtures.ts"
import { REHEARSAL_SCENARIOS } from "./scenarios.ts"
import { simulateRehearsalTimeline } from "./simulator.ts"
import { settingsFromEffective } from "./types.ts"

const DRAFT_INVALID_REASON: RehearsalBlockingReason = {
  code: "draft-invalid",
  message: "The draft is invalid: fix the reported issues before rehearsing.",
  settingPath: null,
  settingLabel: null,
}

function fixtureOption(fixtureId: RehearsalFixtureId): RehearsalFixtureOption {
  const fixture = fixtureById(fixtureId)
  return {
    id: fixture.id,
    label: fixture.label,
    description: fixture.description,
    legs: fixture.legs.map((leg) => ({
      index: leg.index,
      repos: [...leg.repos],
      release: leg.release,
      after: leg.after ? [...leg.after] : [],
      summary: leg.summary,
    })),
    applicable: false,
    reasons: [],
  }
}

function allFixtureIds(): RehearsalFixtureId[] {
  return REHEARSAL_FIXTURES.map((fixture) => fixture.id)
}

/** Catalog from the resolved candidate draft; invalid drafts keep every entry visible but disabled. */
export function buildRehearsalCatalog(input: {
  readonly effective: Record<string, unknown> | undefined
  readonly valid: boolean
  readonly issues: readonly RehearsalDraftIssue[]
  readonly selectedFixtureId?: RehearsalFixtureId
}): RehearsalCatalogResponse {
  const issues = [...input.issues]
  if (!input.valid || !input.effective) {
    const reasons = [DRAFT_INVALID_REASON]
    const byFixture = Object.fromEntries(allFixtureIds().map((id) => [id, { applicable: false, reasons }])) as RehearsalScenarioOption["byFixture"]
    const fixtures: RehearsalFixtureOption[] = allFixtureIds().map((id) => ({
      ...fixtureOption(id),
      applicable: false,
      reasons,
    }))
    const scenarios: RehearsalScenarioOption[] = REHEARSAL_SCENARIOS.map((scenario) => ({
      id: scenario.id,
      label: scenario.label,
      description: scenario.description,
      applicable: false,
      reasons,
      byFixture,
    }))
    return { valid: false, issues, fixtures, scenarios }
  }
  const settings = settingsFromEffective(input.effective)
  const fixtures: RehearsalFixtureOption[] = REHEARSAL_FIXTURES.map((fixture) => {
    const result = fixtureApplicability(fixture, settings)
    return {
      ...fixtureOption(fixture.id),
      applicable: result.applicable,
      reasons: result.reasons,
    }
  })
  const selectedFixture = input.selectedFixtureId ?? "single-repo"
  const scenarios: RehearsalScenarioOption[] = REHEARSAL_SCENARIOS.map((scenario) => {
    const byFixture = Object.fromEntries(
      REHEARSAL_FIXTURES.map((fixture) => [fixture.id, scenarioApplicability(scenario.id, fixture, settings)]),
    ) as RehearsalScenarioOption["byFixture"]
    const selected = byFixture[selectedFixture]
    return {
      id: scenario.id,
      label: scenario.label,
      description: scenario.description,
      applicable: selected.applicable,
      reasons: selected.reasons,
      byFixture,
    }
  })
  return { valid: true, issues: [], fixtures, scenarios }
}

/** Simulate from the resolved candidate draft, with no fallback to persisted configuration. */
export function buildRehearsalSimulation(input: {
  readonly effective: Record<string, unknown> | undefined
  readonly valid: boolean
  readonly issues: readonly RehearsalDraftIssue[]
  readonly request: RehearsalSimulateRequest
}): RehearsalSimulateResponse {
  const { request } = input
  if (!input.valid || !input.effective) {
    return {
      status: "blocked",
      reason: "invalid-draft",
      fixtureId: request.fixtureId,
      scenarioId: request.scenarioId,
      issues: [...input.issues],
      blockers: [],
    }
  }
  const settings = settingsFromEffective(input.effective)
  const fixture = fixtureById(request.fixtureId)
  const applicability = scenarioApplicability(request.scenarioId as RehearsalScenarioId, fixture, settings)
  if (!applicability.applicable) {
    return {
      status: "blocked",
      reason: "inapplicable",
      fixtureId: request.fixtureId,
      scenarioId: request.scenarioId,
      issues: [],
      blockers: applicability.reasons,
    }
  }
  const faultTarget = firstEligibleTarget(request.scenarioId, fixture, settings)
  const timeline = simulateRehearsalTimeline({
    settings,
    fixture,
    scenarioId: request.scenarioId,
    ...(faultTarget ? { faultTarget } : {}),
  })
  return {
    status: "ready",
    fixtureId: request.fixtureId,
    scenarioId: request.scenarioId,
    timeline,
    workflow: buildRehearsalWorkflowGraph(fixture),
  }
}

export type { RehearsalCatalogRequest }
