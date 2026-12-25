import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type {
  RehearsalBlockingReason,
  RehearsalCatalogResponse,
  RehearsalDraftIssue,
  RehearsalDraftRequest,
  RehearsalFixtureId,
  RehearsalScenarioId,
  RehearsalSimulateBlocked,
  RehearsalSimulateRequest,
  RehearsalTimeline,
  RehearsalTick,
  RehearsalWorkflowGraph,
} from "../../../../../src/ui/contracts/index.ts"
import { fetchRehearsalCatalog, simulateRehearsal, type FetchLike } from "../../../api.ts"
import { errorMessage } from "../../../errors.ts"
import { queryKeys } from "../../../queries.ts"

export const REHEARSAL_PLAYBACK_INTERVAL_MS = 300

export interface RehearsalHighlight {
  readonly nodeIds: readonly string[]
  readonly loopIds: readonly string[]
}

export interface UseRehearsalInput {
  readonly activeProjectId: string | null
  readonly repo: string | undefined
  readonly draft: RehearsalDraftRequest
  readonly draftRevision: string
  readonly fetchImpl?: FetchLike
}

interface TimelineTrigger {
  readonly revision: string
  readonly request: RehearsalDraftRequest
  readonly fixtureId: RehearsalFixtureId
  readonly scenarioId: RehearsalScenarioId
  readonly nonce: number
  readonly autoPlay: boolean
}
const DEFAULT_FIXTURE: RehearsalFixtureId = "single-repo"
const DEFAULT_SCENARIO: RehearsalScenarioId = "happy-path"

function dedupeReasons(reasons: readonly RehearsalBlockingReason[]): RehearsalBlockingReason[] {
  const seen = new Set<string>()
  const out: RehearsalBlockingReason[] = []
  for (const reason of reasons) {
    const key = `${reason.code}|${reason.settingPath ?? ""}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(reason)
  }
  return out
}

function nextTrigger(
  previous: TimelineTrigger,
  draft: RehearsalDraftRequest,
  draftRevision: string,
  patch: { fixtureId?: RehearsalFixtureId; scenarioId?: RehearsalScenarioId; autoPlay?: boolean } = {},
): TimelineTrigger {
  return {
    revision: draftRevision,
    request: draft,
    fixtureId: patch.fixtureId ?? previous.fixtureId,
    scenarioId: patch.scenarioId ?? previous.scenarioId,
    nonce: previous.nonce + 1,
    autoPlay: patch.autoPlay === true,
  }
}

function selectionStateOf(catalog: RehearsalCatalogResponse | undefined, fixtureId: RehearsalFixtureId, scenarioId: RehearsalScenarioId) {
  const selectedFixture = catalog?.fixtures.find((fixture) => fixture.id === fixtureId)
  const selectedScenario = catalog?.scenarios.find((scenario) => scenario.id === scenarioId)
  const selectedApplicability = selectedScenario?.byFixture[fixtureId]
  const selectedApplicable = selectedApplicability?.applicable ?? selectedScenario?.applicable ?? false
  const selectionBlocked = Boolean(catalog?.valid && selectedFixture && selectedScenario && (!selectedFixture.applicable || !selectedApplicable))
  return { selectedFixture, selectedScenario, selectedApplicability, selectionBlocked }
}

function invalidIssuesOf(catalog: RehearsalCatalogResponse | undefined, blockedResponse: RehearsalSimulateBlocked | undefined): readonly RehearsalDraftIssue[] {
  if (catalog !== undefined && !catalog.valid) return catalog.issues
  if (blockedResponse?.reason === "invalid-draft") return blockedResponse.issues
  return []
}

function blockersOf(
  selectionBlocked: boolean,
  selectedFixture: RehearsalCatalogResponse["fixtures"][number] | undefined,
  selectedApplicability: RehearsalCatalogResponse["scenarios"][number]["byFixture"][RehearsalFixtureId] | undefined,
  selectedScenario: RehearsalCatalogResponse["scenarios"][number] | undefined,
  blockedResponse: RehearsalSimulateBlocked | undefined,
): readonly RehearsalBlockingReason[] {
  if (!selectionBlocked) {
    return blockedResponse?.reason === "inapplicable" ? blockedResponse.blockers : []
  }
  const fixtureReasons = selectedFixture?.reasons ?? []
  const scenarioReasons = selectedApplicability?.reasons ?? selectedScenario?.reasons ?? []
  return dedupeReasons([...fixtureReasons, ...scenarioReasons]).filter((reason) => reason.code !== "draft-invalid")
}

function statusTextOf(timeline: RehearsalTimeline | undefined, stale: boolean, playing: boolean, completed: boolean, started: boolean): string {
  if (!timeline) return "Paused at tick 0"
  if (stale) return "Timeline stale - Replay to refresh"
  if (playing) return "Playing"
  if (completed) return "Completed"
  return started ? "Paused" : "Paused at tick 0"
}

interface PlaybackTimerInput {
  readonly playing: boolean
  readonly timeline: RehearsalTimeline | undefined
  readonly timelineShown: boolean
  readonly tickIndex: number
  readonly lastTickIndex: number
  readonly mountedRef: { current: boolean }
  readonly setTickIndex: (update: (current: number) => number) => void
  readonly setPlaying: (playing: boolean) => void
  readonly setCompleted: (completed: boolean) => void
}

/** Advances the displayed tick on a constant local interval and completes at the last tick. */
function usePlaybackTimer(input: PlaybackTimerInput): void {
  const { playing, timeline, timelineShown, tickIndex, lastTickIndex, mountedRef, setTickIndex, setPlaying, setCompleted } = input
  useEffect(() => {
    if (!playing || !timeline || !timelineShown) return undefined
    if (tickIndex >= lastTickIndex) {
      setPlaying(false)
      setCompleted(true)
      return undefined
    }
    const timer = window.setTimeout(() => {
      if (!mountedRef.current) return
      setTickIndex((current) => {
        const next = Math.min(current + 1, lastTickIndex)
        if (next >= lastTickIndex) {
          setPlaying(false)
          setCompleted(true)
        }
        return next
      })
    }, REHEARSAL_PLAYBACK_INTERVAL_MS)
    return () => window.clearTimeout(timer)
  }, [playing, tickIndex, lastTickIndex, timeline, timelineShown, mountedRef, setTickIndex, setPlaying, setCompleted])
}

export interface UseRehearsalResult {
  readonly fixtureId: RehearsalFixtureId
  readonly scenarioId: RehearsalScenarioId
  readonly catalog: RehearsalCatalogResponse | undefined
  readonly catalogPending: boolean
  readonly catalogError: string | undefined
  readonly refetchCatalog: () => void
  readonly timeline: RehearsalTimeline | undefined
  readonly workflow: RehearsalWorkflowGraph | undefined
  readonly timelinePending: boolean
  readonly timelineError: string | undefined
  readonly retryTimeline: () => void
  readonly invalidIssues: readonly RehearsalDraftIssue[]
  readonly blockers: readonly RehearsalBlockingReason[]
  readonly draftInvalid: boolean
  readonly selectionBlocked: boolean
  readonly stale: boolean
  readonly tickIndex: number
  readonly lastTickIndex: number
  readonly currentTick: RehearsalTick | undefined
  readonly playing: boolean
  readonly started: boolean
  readonly completed: boolean
  readonly canPlay: boolean
  readonly canPause: boolean
  readonly canResume: boolean
  readonly canReplay: boolean
  readonly statusText: string
  readonly selectFixture: (fixtureId: RehearsalFixtureId) => void
  readonly selectScenario: (scenarioId: RehearsalScenarioId) => void
  readonly play: () => void
  readonly pause: () => void
  readonly resume: () => void
  readonly replay: () => void
}

/**
 * Server queries are keyed by draft revision and selection. The timeline only changes on open,
 * fixture/scenario change or an explicit Replay refresh; a draft edit keeps the old timeline
 * marked stale until Replay. Unmounting cancels timers and in-flight query requests.
 */
export function useRehearsal(input: UseRehearsalInput): UseRehearsalResult {
  const { activeProjectId, repo, draft, draftRevision, fetchImpl } = input
  const [fixtureId, setFixtureIdState] = useState<RehearsalFixtureId>(DEFAULT_FIXTURE)
  const [scenarioId, setScenarioIdState] = useState<RehearsalScenarioId>(DEFAULT_SCENARIO)
  const [catalogNonce, setCatalogNonce] = useState(0)
  const [trigger, setTrigger] = useState<TimelineTrigger>(() => ({
    revision: draftRevision,
    request: draft,
    fixtureId: DEFAULT_FIXTURE,
    scenarioId: DEFAULT_SCENARIO,
    nonce: 0,
    autoPlay: false,
  }))
  const [tickIndex, setTickIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [started, setStarted] = useState(false)
  const [completed, setCompleted] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const catalogQuery = useQuery({
    queryKey: [...queryKeys.rehearsalCatalog(activeProjectId, repo, draftRevision, fixtureId, scenarioId), catalogNonce] as const,
    queryFn: ({ signal }) => fetchRehearsalCatalog(
      activeProjectId!,
      repo,
      { ...draft, fixtureId },
      fetchImpl,
      signal,
    ),
    enabled: Boolean(activeProjectId),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    retry: false,
  })

  const timelineRequest: RehearsalSimulateRequest = useMemo(
    () => ({ ...trigger.request, fixtureId: trigger.fixtureId, scenarioId: trigger.scenarioId }),
    [trigger],
  )
  const timelineQuery = useQuery({
    queryKey: queryKeys.rehearsalTimeline(activeProjectId, repo, trigger.revision, trigger.fixtureId, trigger.scenarioId, trigger.nonce),
    queryFn: ({ signal }) => simulateRehearsal(activeProjectId!, repo, timelineRequest, fetchImpl, signal),
    enabled: Boolean(activeProjectId),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    retry: false,
  })

  const catalog = catalogQuery.data
  const timelineResponse = timelineQuery.data
  const ready = timelineResponse?.status === "ready" ? timelineResponse : undefined
  const blockedResponse = timelineResponse?.status === "blocked" ? timelineResponse : undefined
  const timeline = ready?.timeline
  const workflow = ready?.workflow

  const draftInvalid = catalog !== undefined && !catalog.valid
  const selectionState = selectionStateOf(catalog, fixtureId, scenarioId)
  const selectionBlocked = selectionState.selectionBlocked
  const invalidIssues = invalidIssuesOf(catalog, blockedResponse)
  const blockers = blockersOf(
    selectionBlocked,
    selectionState.selectedFixture,
    selectionState.selectedApplicability,
    selectionState.selectedScenario,
    blockedResponse,
  )
  const stale = trigger.revision !== draftRevision
  const timelineShown = Boolean(timeline) && !draftInvalid && !selectionBlocked && blockedResponse?.reason !== "inapplicable"
  const lastTickIndex = timeline ? Math.max(0, timeline.ticks.length - 1) : 0
  const currentTick = timeline && timelineShown ? timeline.ticks[Math.min(tickIndex, lastTickIndex)] : undefined

  // A draft change stops playback and keeps the old timeline marked stale until Replay refreshes.
  useEffect(() => {
    if (trigger.revision !== draftRevision) setPlaying(false)
  }, [draftRevision, trigger.revision])

  // When the draft was blocked (invalid or inapplicable) there is no usable timeline to keep
  // stale, so fixing it fetches a fresh paused timeline for the preserved selection.
  useEffect(() => {
    if (trigger.revision === draftRevision) return
    if (timelineResponse && timelineResponse.status !== "blocked") return
    setTrigger((previous) => nextTrigger(previous, draft, draftRevision))
  }, [draft, draftRevision, timelineResponse, trigger.revision])

  useEffect(() => {
    if (draftInvalid || selectionBlocked) setPlaying(false)
  }, [draftInvalid, selectionBlocked])

  // New timeline responses reset to tick 0; a Replay refresh starts playing once ready.
  useEffect(() => {
    if (!timelineResponse) return
    setTickIndex(0)
    setCompleted(false)
    const autoPlay = timelineResponse.status === "ready" && trigger.autoPlay
    setStarted(autoPlay)
    setPlaying(autoPlay)
  }, [timelineResponse])

  usePlaybackTimer({ playing, timeline, timelineShown, tickIndex, lastTickIndex, mountedRef, setTickIndex, setPlaying, setCompleted })

  const selectFixture = useCallback((nextFixtureId: RehearsalFixtureId) => {
    if (nextFixtureId === fixtureId) return
    setFixtureIdState(nextFixtureId)
    setTickIndex(0)
    setPlaying(false)
    setStarted(false)
    setCompleted(false)
    setTrigger((previous) => nextTrigger(previous, draft, draftRevision, { fixtureId: nextFixtureId }))
  }, [draft, draftRevision, fixtureId])

  const selectScenario = useCallback((nextScenarioId: RehearsalScenarioId) => {
    if (nextScenarioId === scenarioId) return
    setScenarioIdState(nextScenarioId)
    setTickIndex(0)
    setPlaying(false)
    setStarted(false)
    setCompleted(false)
    setTrigger((previous) => nextTrigger(previous, draft, draftRevision, { scenarioId: nextScenarioId }))
  }, [draft, draftRevision, scenarioId])

  const play = useCallback(() => {
    if (!timeline || !timelineShown || stale || playing) return
    if (completed) {
      setTickIndex(0)
      setCompleted(false)
    }
    setStarted(true)
    setPlaying(true)
  }, [completed, playing, stale, timeline, timelineShown])

  const pause = useCallback(() => {
    if (!playing) return
    setPlaying(false)
  }, [playing])

  const resume = useCallback(() => {
    if (!timeline || !timelineShown || stale || playing || !started || completed) return
    setPlaying(true)
  }, [completed, playing, stale, started, timeline, timelineShown])

  const replay = useCallback(() => {
    if (!timeline || !timelineShown) return
    setTickIndex(0)
    setCompleted(false)
    if (!stale) {
      setStarted(true)
      setPlaying(true)
      return
    }
    setPlaying(false)
    setStarted(false)
    setCatalogNonce((current) => current + 1)
    // The catalog and timeline query keys carry the draft revision and incrementing nonce, so the
    // new keys always fetch fresh responses from the current draft.
    setTrigger((previous) => nextTrigger(previous, draft, draftRevision, { autoPlay: true }))
  }, [draft, draftRevision, stale, timeline, timelineShown])

  const refetchCatalog = useCallback(() => {
    void catalogQuery.refetch()
  }, [catalogQuery])

  const retryTimeline = useCallback(() => {
    setTrigger((previous) => nextTrigger(previous, draft, draftRevision))
  }, [draft, draftRevision])

  const blockedNow = draftInvalid || selectionBlocked
  const hasTimeline = Boolean(timeline) && timelineShown
  const canPlay = hasTimeline && !stale && !playing && !started && !completed && !blockedNow
  const canPause = hasTimeline && playing
  const canResume = hasTimeline && !stale && !playing && started && !completed && !blockedNow
  const canReplay = hasTimeline && !blockedNow && !timelineQuery.isPending
  const statusText = statusTextOf(timeline, stale, playing, completed, started)

  return {
    fixtureId,
    scenarioId,
    catalog,
    catalogPending: catalogQuery.isPending,
    catalogError: catalogQuery.error ? errorMessage(catalogQuery.error, "The rehearsal catalog could not be loaded.") : undefined,
    refetchCatalog,
    timeline,
    workflow,
    timelinePending: timelineQuery.isPending,
    timelineError: timelineQuery.error ? errorMessage(timelineQuery.error, "The rehearsal timeline could not be simulated.") : undefined,
    retryTimeline,
    invalidIssues,
    blockers,
    draftInvalid,
    selectionBlocked,
    stale,
    tickIndex,
    lastTickIndex,
    currentTick,
    playing,
    started,
    completed,
    canPlay,
    canPause,
    canResume,
    canReplay,
    statusText,
    selectFixture,
    selectScenario,
    play,
    pause,
    resume,
    replay,
  }
}
