import type { RehearsalFixtureId } from "../../ui/contracts/index.ts"
import type { RehearsalFixtureDefinition } from "./types.ts"

/**
 * Deterministic, in-memory route fixtures. They use stable ids and synthetic repository labels and
 * perform no tracker or filesystem reads. `after` holds 0-based leg indices; an absent value waits
 * for the preceding leg, exactly like the work-item route.
 */
export const REHEARSAL_FIXTURES: readonly RehearsalFixtureDefinition[] = [
  {
    id: "single-repo",
    label: "Single repository",
    description: "One leg with one synthetic repository; the default route.",
    legs: [
      { index: 0, repos: ["fixture-repo"], release: false, after: [], summary: "Single synthetic repository" },
    ],
  },
  {
    id: "multi-repo-leg",
    label: "Multi-repository leg",
    description: "One leg with three synthetic repositories; exercises run.parallel.repos.",
    legs: [
      { index: 0, repos: ["fixture-core", "fixture-api", "fixture-web"], release: false, after: [], summary: "Core, API and web in one leg" },
    ],
  },
  {
    id: "multi-leg-after",
    label: "Multi-leg fork and join",
    description: "Four legs: foundation; api after 1; web after 1; integration after 2 and 3.",
    legs: [
      { index: 0, repos: ["fixture-foundation"], release: false, after: [], summary: "Foundation leg" },
      { index: 1, repos: ["fixture-api"], release: false, after: [0], summary: "API after the foundation leg" },
      { index: 2, repos: ["fixture-web"], release: false, after: [0], summary: "Web after the foundation leg" },
      { index: 3, repos: ["fixture-integration"], release: false, after: [1, 2], summary: "Integration after api and web" },
    ],
  },
  {
    id: "release-leg",
    label: "Release leg",
    description: "Leg 1 is marked [release]; leg 2 depends on it and is released only with a configured release adapter.",
    legs: [
      { index: 0, repos: ["fixture-core"], release: true, after: [], summary: "Published [release] leg" },
      { index: 1, repos: ["fixture-web"], release: false, after: [0], summary: "Web leg after the release" },
    ],
  },
]

export function fixtureById(id: RehearsalFixtureId): RehearsalFixtureDefinition {
  const found = REHEARSAL_FIXTURES.find((fixture) => fixture.id === id)
  if (!found) throw new Error(`Unknown rehearsal fixture: ${id}`)
  return found
}

/** The 0-based legs a leg waits for: its explicit `after`, or the preceding leg. */
export function legDependencies(fixture: RehearsalFixtureDefinition, legIndex: number): number[] {
  const leg = fixture.legs[legIndex]
  if (!leg) return []
  if (leg.after !== undefined) return [...leg.after]
  return legIndex > 0 ? [legIndex - 1] : []
}

export function isSingleRepositoryFixture(fixture: RehearsalFixtureDefinition): boolean {
  return fixture.legs.length === 1 && fixture.legs[0]!.repos.length === 1
}
