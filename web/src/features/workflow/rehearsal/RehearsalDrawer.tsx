import { useEffect, useMemo, useRef, type MouseEvent } from "react"
import type {
  RehearsalBlockingReason,
  RehearsalDraftRequest,
  RehearsalFixtureLeg,
  RehearsalFixtureOption,
  RehearsalScenarioOption,
} from "../../../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../../../api.ts"
import { useModalFocus } from "../../../components/useModalFocus.ts"
import { RehearsalControls } from "./RehearsalControls.tsx"
import { RehearsalOutcome } from "./RehearsalOutcome.tsx"
import { RehearsalTimeline } from "./RehearsalTimeline.tsx"
import { useRehearsal, type RehearsalHighlight } from "./useRehearsal.ts"

export interface RehearsalDrawerProps {
  readonly activeProjectId: string | null
  readonly repo: string | undefined
  readonly draft: RehearsalDraftRequest
  readonly draftRevision: string
  readonly fetchImpl?: FetchLike
  readonly onClose: () => void
  readonly onOpenSetting?: (path: string) => void
  readonly onHighlightChange?: (highlight: RehearsalHighlight | null) => void
}

function legsSummary(legs: readonly RehearsalFixtureLeg[]): string {
  const repos = new Set(legs.flatMap((leg) => leg.repos))
  const release = legs.some((leg) => leg.release) ? " - includes [release]" : ""
  return `${legs.length} leg${legs.length === 1 ? "" : "s"} - ${repos.size} repositor${repos.size === 1 ? "y" : "ies"}${release}`
}

function SettingLink({ reason, onOpenSetting }: { readonly reason: RehearsalBlockingReason; readonly onOpenSetting?: (path: string) => void }) {
  if (!reason.settingPath) return null
  const path = reason.settingPath
  const label = reason.settingLabel ?? reason.settingPath
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    onOpenSetting?.(path)
  }
  return (
    <a
      className="rehearsal-setting-link"
      href={`#setting-${encodeURIComponent(path)}`}
      data-setting-path={path}
      onClick={onClick}
    >
      {label} ({path})
    </a>
  )
}

function ReasonList({ reasons, onOpenSetting }: { readonly reasons: readonly RehearsalBlockingReason[]; readonly onOpenSetting?: (path: string) => void }) {
  if (reasons.length === 0) return null
  return (
    <ul className="rehearsal-reasons" aria-label="Blocking reasons">
      {reasons.map((reason, index) => (
        <li key={`${reason.code}-${reason.settingPath ?? ""}-${index}`} data-reason-code={reason.code}>
          <span>{reason.message}</span>
          <SettingLink reason={reason} onOpenSetting={onOpenSetting} />
        </li>
      ))}
    </ul>
  )
}

function CatalogList<T extends { id: string; label: string; description: string }>({
  kind,
  legend,
  entries,
  selectedId,
  disabled,
  applicableOf,
  reasonsOf,
  summaryOf,
  onSelect,
  onOpenSetting,
}: {
  readonly kind: "fixture" | "scenario"
  readonly legend: string
  readonly entries: readonly T[]
  readonly selectedId: string
  readonly disabled: boolean
  readonly applicableOf: (entry: T) => boolean
  readonly reasonsOf: (entry: T) => readonly RehearsalBlockingReason[]
  readonly summaryOf?: (entry: T) => string
  readonly onSelect: (id: string) => void
  readonly onOpenSetting?: (path: string) => void
}) {
  return (
    <fieldset className="rehearsal-catalog" data-catalog={kind}>
      <legend>{legend}</legend>
      <ul>
        {entries.map((entry) => {
          const applicable = !disabled && applicableOf(entry)
          const selected = entry.id === selectedId
          const reasons = reasonsOf(entry)
          return (
            <li
              key={entry.id}
              {...(kind === "fixture" ? { "data-fixture-id": entry.id } : { "data-scenario-id": entry.id })}
              data-applicable={applicable ? "true" : "false"}
            >
              <button
                type="button"
                className={`rehearsal-option${selected ? " is-selected" : ""}`}
                aria-pressed={selected}
                aria-label={entry.label}
                disabled={!applicable}
                onClick={() => { if (applicable) onSelect(entry.id) }}
              >
                <strong>{entry.label}</strong>
                <span>{entry.description}</span>
                {summaryOf ? <small>{summaryOf(entry)}</small> : null}
              </button>
              <ReasonList reasons={reasons} onOpenSetting={onOpenSetting} />
            </li>
          )
        })}
      </ul>
    </fieldset>
  )
}

/**
 * The Rehearse a run drawer: loads server catalogs, plays a deterministic timeline locally and
 * discards all local playback/timeline state when closed. It never saves the draft or starts a run.
 */
export function RehearsalDrawer({
  activeProjectId,
  repo,
  draft,
  draftRevision,
  fetchImpl,
  onClose,
  onOpenSetting,
  onHighlightChange,
}: RehearsalDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null)
  useModalFocus(drawerRef, onClose)
  const rehearsal = useRehearsal({ activeProjectId, repo, draft, draftRevision, fetchImpl })
  const {
    fixtureId,
    scenarioId,
    catalog,
    catalogPending,
    catalogError,
    refetchCatalog,
    timeline,
    workflow,
    timelinePending,
    timelineError,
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
  } = rehearsal

  const timelineShown = Boolean(timeline && workflow) && !draftInvalid && !selectionBlocked
  const highlight = useMemo<RehearsalHighlight | null>(() => {
    if (!currentTick || !timelineShown) return null
    return { nodeIds: [...currentTick.activeNodeIds], loopIds: [...currentTick.activeLoopIds] }
  }, [currentTick, timelineShown])
  const highlightKey = highlight ? `${highlight.nodeIds.join("|")}#${highlight.loopIds.join("|")}` : ""
  const highlightRef = useRef(onHighlightChange)
  highlightRef.current = onHighlightChange
  useEffect(() => {
    highlightRef.current?.(highlight)
  }, [highlightKey])
  useEffect(() => () => { highlightRef.current?.(null) }, [])

  const invalid = draftInvalid || invalidIssues.length > 0
  const scenarioReasons = (scenario: RehearsalScenarioOption): readonly RehearsalBlockingReason[] => {
    if (!catalog) return scenario.reasons
    if (!catalog.valid) return scenario.reasons
    return scenario.byFixture[fixtureId]?.reasons ?? scenario.reasons
  }
  const scenarioApplicable = (scenario: RehearsalScenarioOption): boolean => {
    if (!catalog?.valid) return false
    return scenario.byFixture[fixtureId]?.applicable ?? scenario.applicable
  }
  const fixtureReasons = (fixture: RehearsalFixtureOption) => fixture.reasons
  const fixtureApplicable = (fixture: RehearsalFixtureOption) => fixture.applicable

  return (
    <div className="rehearsal-overlay">
      <aside
        className="rehearsal-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rehearsal-drawer-title"
        tabIndex={-1}
        ref={drawerRef}
      >
        <header className="rehearsal-head">
          <p className="rehearsal-kicker">Workflow rehearsal</p>
          <h2 id="rehearsal-drawer-title">Rehearse a run</h2>
          <p>Simulates one work item from the current unsaved draft. It starts no run, calls no external service and saves nothing.</p>
        </header>

        <RehearsalControls
          tickIndex={timelineShown ? tickIndex : 0}
          lastTickIndex={timelineShown ? lastTickIndex : 0}
          statusText={statusText}
          playing={playing}
          started={started}
          completed={completed}
          canPlay={canPlay}
          canPause={canPause}
          canResume={canResume}
          canReplay={canReplay}
          onPlay={play}
          onPause={pause}
          onResume={resume}
          onReplay={replay}
          onClose={onClose}
        />

        {catalogPending && !catalog ? <p className="status-card" role="status">Loading rehearsal catalogs.</p> : null}
        {catalogError ? (
          <div className="error-card" role="alert">
            <p>{catalogError}</p>
            <button type="button" className="btn sm" onClick={refetchCatalog}>Retry catalogs</button>
          </div>
        ) : null}

        {invalid ? (
          <section className="rehearsal-blocked" role="alert" aria-label="Rehearsal blocked: invalid draft">
            <h3>Rehearsal blocked: invalid draft</h3>
            <p>Fix the reported draft issues before rehearsing. No partial simulation runs and the persisted configuration is not used as a fallback.</p>
            <ul className="rehearsal-issues">
              {invalidIssues.map((issue, index) => (
                <li key={`${issue.source}-${issue.path}-${index}`}>
                  <code>{issue.path}</code>: {issue.message} <small>({issue.source})</small>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {!invalid && blockers.length > 0 ? (
          <section className="rehearsal-blockers" role="alert" aria-label="Selection cannot be rehearsed">
            <h3>Selection cannot be rehearsed</h3>
            <p>The selected fixture and scenario combination is not applicable to the current draft. Choose an applicable combination or fix the linked settings.</p>
            <ReasonList reasons={blockers} onOpenSetting={onOpenSetting} />
          </section>
        ) : null}

        {catalog ? (
          <div className="rehearsal-catalogs">
            <CatalogList<RehearsalFixtureOption>
              kind="fixture"
              legend="Route fixture"
              entries={catalog.fixtures}
              selectedId={fixtureId}
              disabled={!catalog.valid}
              applicableOf={fixtureApplicable}
              reasonsOf={fixtureReasons}
              summaryOf={(fixture) => legsSummary(fixture.legs)}
              onSelect={(id) => selectFixture(id as typeof fixtureId)}
              onOpenSetting={onOpenSetting}
            />
            <CatalogList<RehearsalScenarioOption>
              kind="scenario"
              legend="Scenario"
              entries={catalog.scenarios}
              selectedId={scenarioId}
              disabled={!catalog.valid}
              applicableOf={scenarioApplicable}
              reasonsOf={scenarioReasons}
              onSelect={(id) => selectScenario(id as typeof scenarioId)}
              onOpenSetting={onOpenSetting}
            />
          </div>
        ) : null}

        {!invalid && stale && timeline && timelineShown ? (
          <p className="rehearsal-stale" role="status" data-stale="true">
            Timeline is stale because the draft changed. Replay refreshes it from the current draft.
          </p>
        ) : null}

        {!invalid && timelineError ? (
          <div className="error-card" role="alert">
            <p>{timelineError}</p>
            <button type="button" className="btn sm" onClick={retryTimeline}>Retry simulation</button>
          </div>
        ) : null}

        {!invalid && !timelineError && timelinePending && !timeline ? (
          <p className="status-card" role="status">Loading rehearsal timeline.</p>
        ) : null}

        {!invalid && timeline && !selectionBlocked ? (
          <>
            <RehearsalOutcome
              outcome={timeline.outcome}
              findings={timeline.findings}
              budgets={timeline.budgets}
              retries={timeline.retries}
            />
            {workflow ? (
              <RehearsalTimeline
                timeline={timeline}
                workflow={workflow}
                currentTick={currentTick}
                tickIndex={tickIndex}
              />
            ) : null}
          </>
        ) : null}
      </aside>
    </div>
  )
}
