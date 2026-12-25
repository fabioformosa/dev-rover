import { defaults } from "../../src/config/defaults.ts"
import type { RehearsalFixtureId, RehearsalScenarioId, RehearsalTimeline } from "../../src/ui/contracts/index.ts"
import { isPlainObject } from "../../src/config/jsonc.ts"
import { fixtureById } from "../../src/application/rehearsal/fixtures.ts"
import { firstEligibleTarget } from "../../src/application/rehearsal/applicability.ts"
import { simulateRehearsalTimeline } from "../../src/application/rehearsal/simulator.ts"
import { settingsFromEffective, type RehearsalSettings } from "../../src/application/rehearsal/types.ts"

export function mergeConfig(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    const existing = out[key]
    out[key] = isPlainObject(existing) && isPlainObject(value)
      ? mergeConfig(existing, value)
      : value
  }
  return out
}

export function effectiveWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return mergeConfig(defaults(), overrides)
}

export function settingsFor(overrides: Record<string, unknown> = {}): RehearsalSettings {
  return settingsFromEffective(effectiveWith(overrides))
}

export function simulateFor(
  scenarioId: RehearsalScenarioId,
  settings: RehearsalSettings,
  fixtureId: RehearsalFixtureId = "single-repo",
  overrides: Record<string, unknown> = {},
): RehearsalTimeline {
  const fixture = fixtureById(fixtureId)
  const merged = overrides && Object.keys(overrides).length > 0 ? settingsFromEffective(effectiveWith({ ...overrides })) : settings
  const faultTarget = firstEligibleTarget(scenarioId, fixture, merged)
  return simulateRehearsalTimeline({
    settings: merged,
    fixture,
    scenarioId,
    ...(faultTarget ? { faultTarget } : {}),
  })
}
