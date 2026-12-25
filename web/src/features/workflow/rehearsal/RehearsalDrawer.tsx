import { useEffect, useMemo, useRef, type MouseEvent } from "react"
import type {
  RehearsalBlockingReason,
  RehearsalCatalogResponse,
  RehearsalDraftIssue,
  RehearsalDraftRequest,
  RehearsalFixtureId,
  RehearsalFixtureLeg,
  RehearsalFixtureOption,
  RehearsalScenarioId,
  RehearsalScenarioOption,
  RehearsalTick,
  RehearsalTimeline as RehearsalTimelineModel,
  RehearsalWorkflowGraph,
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

function scenarioReasonsFor(catalog: RehearsalCatalogResponse, scenario: RehearsalScenarioOption, fixtureId: RehearsalFixtureId): readonly RehearsalBlockingReason[] {
  if (!catalog.valid) return scenario.reasons
  return scenario.byFixture[fixtureId]?.reasons ?? scenario.reasons
}

function scenarioApplicableFor(catalog: RehearsalCatalogResponse, scenario: RehearsalScenarioOption, fixtureId: RehearsalFixtureId): boolean {
  if (!catalog.valid) return false
  return scenario.byFixture[fixtureId]?.applicable ?? scenario.applicable
}

function fixtureReasonsOf(fixture: RehearsalFixtureOption): readonly RehearsalBlockingReason[] {
  return fixture.reasons
}

function fixtureApplicableOf(fixture: RehearsalFixtureOption): boolean {
  return fixture.applicable
}

function RehearsalCatalogPanel(props: {
  readonly catalog: RehearsalCatalogResponse | undefined
  readonly fixtureId: RehearsalFixtureId
  readonly scenarioId: RehearsalScenarioId
  readonly selectFixture: (fixtureId: RehearsalFixtureId) => void
  readonly selectScenario: (scenarioId: RehearsalScenarioId) => void
  readonly onOpenSetting?: (path: string) => void
}) {
  const { catalog, fixtureId, scenarioId } = props
  if (!catalog) return null
  return (
    <div className="rehearsal-catalogs">
      <CatalogList<RehearsalFixtureOption>
        kind="fixture"
        legend="Route fixture"
        entries={catalog.fixtures}
        selectedId={fixtureId}
        disabled={!catalog.valid}
        applicableOf={fixtureApplicableOf}
        reasonsOf={fixtureReasonsOf}
        summaryOf={(fixture) => legsSummary(fixture.legs)}
        onSelect={(id) => props.selectFixture(id as RehearsalFixtureId)}
        onOpenSetting={props.onOpenSetting}
      />
      <CatalogList<RehearsalScenarioOption>
        kind="scenario"
        legend="Scenario"
        entries={catalog.scenarios}
        selectedId={scenarioId}
        disabled={!catalog.valid}
        applicableOf={(scenario) => scenarioApplicableFor(catalog, scenario, fixtureId)}
        reasonsOf={(scenario) => scenarioReasonsFor(catalog, scenario, fixtureId)}
        onSelect={(id) => props.selectScenario(id as RehearsalScenarioId)}
        onOpenSetting={props.onOpenSetting}
      />
    </div>
  )
}

interface NoticeProps {
  readonly invalid: boolean
  readonly invalidIssues: readonly RehearsalDraftIssue[]
  readonly blockers: readonly RehearsalBlockingReason[]
  readonly onOpenSetting?: (path: string) => void
}

function RehearsalTopNotices(props: NoticeProps & {
  readonly catalog: RehearsalCatalogResponse | undefined
  readonly catalogPending: boolean
  readonly catalogError: string | undefined
  readonly refetchCatalog: () => void
}) {
  return (
    <>
      {props.catalogPending && !props.catalog ? <p className="status-card" role="status">Loading rehearsal catalogs.</p> : null}
      {props.catalogError ? (
        <div className="error-card" role="alert">
          <p>{props.catalogError}</p>
          <button type="button" className="btn sm" onClick={props.refetchCatalog}>Retry catalogs</button>
        </div>
      ) : null}
      {props.invalid ? (
        <section className="rehearsal-blocked" role="alert" aria-label="Rehearsal blocked: invalid draft">
          <h3>Rehearsal blocked: invalid draft</h3>
          <p>Fix the reported draft issues before rehearsing. No partial simulation runs and the persisted configuration is not used as a fallback.</p>
          <ul className="rehearsal-issues">
            {props.invalidIssues.map((issue, index) => (
              <li key={`${issue.source}-${issue.path}-${index}`}>
                <code>{issue.path}</code>: {issue.message} <small>({issue.source})</small>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {!props.invalid && props.blockers.length > 0 ? (
        <section className="rehearsal-blockers" role="alert" aria-label="Selection cannot be rehearsed">
          <h3>Selection cannot be rehearsed</h3>
          <p>The selected fixture and scenario combination is not applicable to the current draft. Choose an applicable combination or fix the linked settings.</p>
          <ReasonList reasons={props.blockers} onOpenSetting={props.onOpenSetting} />
        </section>
      ) : null}
    </>
  )
}

function RehearsalBottomNotices(props: {
  readonly invalid: boolean
  readonly stale: boolean
  readonly timeline: RehearsalTimelineModel | undefined
  readonly timelineShown: boolean
  readonly timelineError: string | undefined
  readonly timelinePending: boolean
  readonly retryTimeline: () => void
}) {
  return (
    <>
      {!props.invalid && props.stale && props.timeline && props.timelineShown ? (
        <p className="rehearsal-stale" role="status" data-stale="true">
          Timeline is stale because the draft changed. Replay refreshes it from the current draft.
        </p>
      ) : null}
      {!props.invalid && props.timelineError ? (
        <div className="error-card" role="alert">
          <p>{props.timelineError}</p>
          <button type="button" className="btn sm" onClick={props.retryTimeline}>Retry simulation</button>
        </div>
      ) : null}
      {!props.invalid && !props.timelineError && props.timelinePending && !props.timeline ? (
        <p className="status-card" role="status">Loading rehearsal timeline.</p>
      ) : null}
    </>
  )
}

function RehearsalResult(props: {
  readonly invalid: boolean
  readonly selectionBlocked: boolean
  readonly timeline: RehearsalTimelineModel | undefined
  readonly workflow: RehearsalWorkflowGraph | undefined
  readonly currentTick: RehearsalTick | undefined
  readonly tickIndex: number
}) {
  if (props.invalid || !props.timeline || props.selectionBlocked) return null
  return (
    <>
      <RehearsalOutcome
        outcome={props.timeline.outcome}
        findings={props.timeline.findings}
        budgets={props.timeline.budgets}
        retries={props.timeline.retries}
      />
      {props.workflow ? (
        <RehearsalTimeline
          timeline={props.timeline}
          workflow={props.workflow}
          currentTick={props.currentTick}
          tickIndex={props.tickIndex}
        />
      ) : null}
    </>
  )
}

function timelineShownOf(
  timeline: RehearsalTimelineModel | undefined,
  workflow: RehearsalWorkflowGraph | undefined,
  draftInvalid: boolean,
  selectionBlocked: boolean,
): boolean {
  return Boolean(timeline && workflow) && !draftInvalid && !selectionBlocked
}

function highlightOf(currentTick: RehearsalTick | undefined, timelineShown: boolean): RehearsalHighlight | null {
  if (!currentTick || !timelineShown) return null
  return { nodeIds: [...currentTick.activeNodeIds], loopIds: [...currentTick.activeLoopIds] }
}

function highlightKeyOf(highlight: RehearsalHighlight | null): string {
  if (!highlight) return ""
  return `${highlight.nodeIds.join("|")}#${highlight.loopIds.join("|")}`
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

  const timelineShown = timelineShownOf(timeline, workflow, draftInvalid, selectionBlocked)
  const highlight = useMemo(() => highlightOf(currentTick, timelineShown), [currentTick, timelineShown])
  const highlightKey = highlightKeyOf(highlight)
  const highlightRef = useRef(onHighlightChange)
  highlightRef.current = onHighlightChange
  useEffect(() => {
    highlightRef.current?.(highlight)
  }, [highlightKey])
  useEffect(() => () => { highlightRef.current?.(null) }, [])

  const invalid = draftInvalid || invalidIssues.length > 0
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

        <RehearsalTopNotices
          invalid={invalid}
          invalidIssues={invalidIssues}
          blockers={blockers}
          onOpenSetting={onOpenSetting}
          catalog={catalog}
          catalogPending={catalogPending}
          catalogError={catalogError}
          refetchCatalog={refetchCatalog}
        />

        <RehearsalCatalogPanel
          catalog={catalog}
          fixtureId={fixtureId}
          scenarioId={scenarioId}
          selectFixture={selectFixture}
          selectScenario={selectScenario}
          onOpenSetting={onOpenSetting}
        />

        <RehearsalBottomNotices
          invalid={invalid}
          stale={stale}
          timeline={timeline}
          timelineShown={timelineShown}
          timelineError={timelineError}
          timelinePending={timelinePending}
          retryTimeline={retryTimeline}
        />

        <RehearsalResult
          invalid={invalid}
          selectionBlocked={selectionBlocked}
          timeline={timeline}
          workflow={workflow}
          currentTick={currentTick}
          tickIndex={tickIndex}
        />
      </aside>
    </div>
  )
}
