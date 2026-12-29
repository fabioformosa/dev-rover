import type { ReactNode } from "react"
import type {
  ConfigDoctorReport,
  ConfigPartialSaveResponse,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigResponse,
  ConfigSetEdit,
  ConfigValidationIssue,
  RepositoriesResponse,
  Repository,
  RepositoryProblem,
  RepositorySetting,
  WritableConfigLayer,
} from "../../../src/ui/contracts/index.ts"
import { ApiError, type FetchLike } from "../api.ts"
import { draftHasPendingChanges, useConfigDraftStore } from "../draftStore.ts"
import { errorMessage } from "../errors.ts"
import {
  checksFromDraft,
  editorValues,
  formatValue,
  lowerSourceAfterReset,
  type DraftEdit,
} from "../repositoryDraft.ts"
import { useRepositoriesController, type RepositoriesController } from "../useRepositoriesController.ts"
import { ConfigReviewModal } from "./ConfigReviewModal.tsx"
import { RepositoryChecks } from "./RepositoryChecks.tsx"
import { SettingEditor } from "./SettingEditor.tsx"

export interface RepositoriesViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
}

const DISCOVERY_FIELD_PATHS = [
  "repos.discovery.roots",
  "repos.discovery.depth",
  "repos.discovery.skip",
  "repos.discovery.exclude",
  "repos.discovery.descend_into_repos",
  "repos.discovery.aliases",
] as const

const LAYER_RANK: Record<string, number> = { user: 0, project: 1, local: 2, detected: 3, hub: 4, repo: 5 }

function higherOverrideExplanation(property: ConfigProperty, target: WritableConfigLayer): string | undefined {
  const effective = property.provenance.find((entry) => entry.isEffective)
  if (!effective) return undefined
  const effectiveRank = LAYER_RANK[effective.layer] ?? -1
  const targetRank = LAYER_RANK[target] ?? -1
  if (effective.layer === target || effectiveRank <= targetRank) return undefined
  return `Effective value comes from ${effective.source} (${effective.layer}), a higher-priority layer; saving ${target} may not change the effective value.`
}

function issueKey(issue: { readonly source?: string; readonly path?: string; readonly message: string }): string {
  return `${issue.source ?? ""}|${issue.path ?? ""}|${issue.message}`
}

function uniqueIssues(issues: readonly ConfigValidationIssue[]): ConfigValidationIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = issueKey(issue)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function issuesForPath(issues: readonly ConfigValidationIssue[], path: string): ConfigValidationIssue[] {
  return issues.filter((issue) => issue.path === path || issue.path?.startsWith(`${path}.`))
}

function FieldIssues({ issues }: { readonly issues: readonly ConfigValidationIssue[] }) {
  if (issues.length === 0) return null
  return (
    <ul className="repo-field-issues" role="alert">
      {issues.map((issue, index) => (
        <li key={`${issue.path ?? ""}-${index}`}>{issue.message}</li>
      ))}
    </ul>
  )
}

function ProvenanceLine({ property }: { readonly property: ConfigProperty }) {
  if (property.provenance.length === 0) return null
  return (
    <p className="repo-provenance-line">
      <span>Provenance:</span>{" "}
      {property.provenance.map((entry, index) => (
        <span key={`${entry.layer}-${entry.source}-${index}`} className={`badge${entry.isEffective ? " ok" : " muted"}`}>
          {`${entry.layer}: ${entry.removed ? "removed" : formatValue(entry.value)} (${entry.source})${entry.isEffective ? " · effective" : ""}`}
        </span>
      ))}
    </p>
  )
}

function SettingControl({
  property,
  target,
  targetLabel,
  edits,
  appendEdit,
  issues,
  note,
  fallbackEffective,
  onReset,
  extraActions,
}: {
  readonly property: ConfigProperty
  readonly target: WritableConfigLayer
  readonly targetLabel: string
  readonly edits: readonly DraftEdit[]
  readonly appendEdit: (edit: DraftEdit) => void
  readonly issues: readonly ConfigValidationIssue[]
  readonly note?: string
  readonly fallbackEffective?: string
  readonly onReset?: () => void
  readonly extraActions?: ReactNode
}) {
  const state = editorValues(property, target, edits)
  const higher = higherOverrideExplanation(property, target)
  const showRemaining = state.explicitInTarget || state.pendingRemoved
  return (
    <article className="repo-field" id={`repo-setting-${property.path}`} tabIndex={-1} aria-label={property.label}>
      <div className="repo-field-head">
        <div>
          <b>{property.label}</b> <code>{property.path}</code>
          <p className="repo-field-description">{property.description}</p>
        </div>
        <div className="repo-field-meta">
          <span className="badge">{`Source: ${property.source}`}</span>
          <span className={`badge${property.explicitlyConfigured ? " vi" : " muted"}`}>
            {property.explicitlyConfigured ? "Explicitly configured" : "Default/inherited"}
          </span>
        </div>
      </div>
      {note ? <p className="repo-note" role="note">{note}</p> : null}
      <p className="repo-effective-line">
        Effective value: <code>{formatValue(property.value, property.valuePresent)}</code> from <code>{property.source}</code>
        {fallbackEffective ? ` · ${fallbackEffective}` : ""}
      </p>
      <SettingEditor
        property={property}
        target={target}
        targetLabel={targetLabel}
        value={state.value}
        hasPendingSet={state.hasPendingSet}
        pendingRemoved={state.pendingRemoved}
        explicitInTarget={state.explicitInTarget}
        {...(higher ? { higherOverrideExplanation: higher } : {})}
        onSet={(value) => appendEdit({ kind: "set", layer: target, path: property.path, value: value as ConfigSetEdit["value"] })}
        onReset={onReset ?? (() => appendEdit({ kind: "remove", layer: target, path: property.path }))}
      />
      {extraActions}
      {showRemaining ? <p className="repo-reset-note" role="note">{lowerSourceAfterReset(property, target)}</p> : null}
      <ProvenanceLine property={property} />
      <FieldIssues issues={issues} />
    </article>
  )
}

function DraftToolbar({
  draft,
  previewPending,
  affectedCount,
  current,
  canReview,
  onDiscard,
  onReview,
}: {
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly previewPending: boolean
  readonly affectedCount: number
  readonly current: boolean
  readonly canReview: boolean
  readonly onDiscard: () => void
  readonly onReview: () => void
}) {
  const editLabel = draft.edits.length === 1 ? "1 pending edit" : `${draft.edits.length} pending edits`
  const fileLabel = affectedCount === 1 ? "1 affected file" : `${affectedCount} affected files`
  return (
    <div className="settings-draftbar" role="toolbar" aria-label="Repository configuration draft">
      <button type="button" className="btn sm" onClick={draft.undo} disabled={draft.edits.length === 0}>Undo</button>
      <button type="button" className="btn sm" onClick={draft.redo} disabled={draft.redoStack.length === 0}>Redo</button>
      <button type="button" className="btn sm" onClick={onDiscard} disabled={!draftHasPendingChanges(draft)}>Discard</button>
      <span className="settings-count" role="status">{editLabel}</span>
      {previewPending ? <span className="settings-count" role="status">Updating preview…</span> : null}
      {current ? <span className="settings-count">{fileLabel}</span> : null}
      <span className="spacer" />
      <button type="button" className="btn pri" disabled={!canReview} onClick={onReview}>Review and save</button>
    </div>
  )
}

function ValidationNotice({ issues }: { readonly issues: readonly ConfigValidationIssue[] }) {
  if (issues.length === 0) return null
  return (
    <div className="settings-validation" role="alert">
      <b>Validation failed: save is blocked</b>
      <ul>
        {issues.map((issue, index) => (
          <li key={`${issue.source}-${issue.path ?? ""}-${index}`}>
            <code>{issue.path ?? issue.source}</code>: {issue.message}
          </li>
        ))}
      </ul>
    </div>
  )
}

function SensitiveNotice({ changes }: { readonly changes: ConfigPreviewResponse["sensitiveChanges"] }) {
  if (changes.length === 0) return null
  return (
    <div className="settings-sensitive" role="note">
      <b>Command-influencing changes</b>
      <ul>
        {changes.map((change, index) => (
          <li key={`${change.layer}-${change.path}-${change.operation}-${index}`}>{change.warning}</li>
        ))}
      </ul>
    </div>
  )
}

function ConflictNotice({ conflict, reloading, onReload }: {
  readonly conflict: NonNullable<ReturnType<typeof useConfigDraftStore.getState>["conflict"]>
  readonly reloading: boolean
  readonly onReload: () => void
}) {
  return (
    <div className="settings-conflict" role="alert">
      <b>Configuration changed on disk</b>
      <p>{conflict.message}</p>
      <ul>
        {conflict.files.map((file) => <li key={file}><code>{file}</code></li>)}
      </ul>
      <button type="button" className="btn" onClick={onReload} disabled={reloading}>
        {reloading ? "Reloading…" : "Reload latest files"}
      </button>
    </div>
  )
}

function PartialNotice({ partial, reloading, onReload }: {
  readonly partial: ConfigPartialSaveResponse | undefined
  readonly reloading: boolean
  readonly onReload: () => void
}) {
  if (!partial) return null
  return (
    <div className="settings-partial" role="alert">
      <b>Partial save: some files were not written</b>
      <p>{partial.guidance}</p>
      <ul>
        {partial.files.map((file) => (
          <li key={file.layer}>
            <code>{file.source}</code>: <b>{file.status}</b>
            {file.error ? ` — ${file.error}` : ""}
            {` (revision ${file.revision ?? "missing"})`}
          </li>
        ))}
      </ul>
      <button type="button" className="btn" onClick={onReload} disabled={reloading}>
        {reloading ? "Reloading…" : "Reload and review"}
      </button>
    </div>
  )
}

function DoctorNotice({ report }: { readonly report: ConfigDoctorReport | null }) {
  if (!report) return null
  return (
    <section className="settings-doctor" aria-label="Doctor findings" role="status">
      <h2>Doctor findings after the last save</h2>
      {report.findings.length === 0 ? (
        <p>No problems found by doctor.</p>
      ) : (
        <ul>
          {report.findings.map((finding, index) => (
            <li key={`${finding.area}-${index}`} className={`doctor-finding is-${finding.severity}`}>
              <b>{finding.severity === "error" ? "Error" : "Warning"} · {finding.area}</b>: {finding.action}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const PROBLEM_SETTING_PATHS = [
  "vcs.main_branch",
  "vcs.merge.mode",
  "vcs.push_branch",
  "directions_group",
  "forge.adapter",
  "forge.options",
  "ci.options",
  "release.adapter",
  "release.options",
  "release.params",
]

function problemAnchor(problem: RepositoryProblem): string | undefined {
  const key = problem.settingKey
  if (!key) return undefined
  if (key === "checks" || key.startsWith("checks.") || key.startsWith("checks[")) return "#repo-setting-checks"
  if (key === "worktree" || key.startsWith("worktree.")) {
    const field = ["worktree.run", "worktree.watch", "worktree.timeout"].includes(key) ? key : "worktree.run"
    return `#repo-setting-${field}`
  }
  if (key === "vcs.merge" || key.startsWith("vcs.merge.")) return "#repo-setting-vcs.merge.mode"
  if (PROBLEM_SETTING_PATHS.includes(key)) return `#repo-setting-${key}`
  return undefined
}

function layerBadgeText(problem: RepositoryProblem, editable: boolean): string {
  const kind = editable ? "Editable" : "Read-only"
  const fallback = editable ? "repository" : "inherited"
  const layer = problem.layer ?? fallback
  const owner = problem.owningFile ? ` (${problem.owningFile})` : ""
  return `${kind} ${layer} layer${owner}`
}

function ProblemMeta({ problem }: { readonly problem: RepositoryProblem }) {
  const href = problem.editable ? problemAnchor(problem) : undefined
  if (href && problem.settingKey) {
    return (
      <a className="repo-problem-link" href={href} onClick={(event) => {
        event.preventDefault()
        const target = document.getElementById(href.slice(1))
        target?.scrollIntoView?.({ block: "center" })
        target?.focus?.()
      }}>{`Go to ${problem.settingKey}`}</a>
    )
  }
  return <span className="badge warn">{layerBadgeText(problem, problem.editable)}</span>
}

function RepositoryProblemItem({ problem }: { readonly problem: RepositoryProblem }) {
  let title: ReactNode = "Repository configuration"
  if (problem.path) title = <code>{problem.path}</code>
  return (
    <li>
      <div>
        <b>{title}</b> — {problem.message}
        <div className="repo-problem-meta">
          <span className="badge muted">{`Source: ${problem.source}`}</span>
          <ProblemMeta problem={problem} />
        </div>
      </div>
    </li>
  )
}

function RepositoryProblems({ problems }: { readonly problems: readonly RepositoryProblem[] }) {
  if (problems.length === 0) return null
  return (
    <section className="repo-problems" aria-label="Repository configuration problems" role="region">
      <h3>Configuration problems</h3>
      <ul>
        {problems.map((problem, index) => (
          <RepositoryProblemItem key={`${problem.source}-${problem.path ?? ""}-${index}`} problem={problem} />
        ))}
      </ul>
    </section>
  )
}

function cardKindBadge(repository: Repository): { className: string; label: string } {
  if (repository.kind === "root") return { className: "badge vi", label: "root" }
  return { className: "badge muted", label: "child" }
}

function cardSummary(repository: Repository): string {
  const hook = repository.worktree.effective.run ? repository.worktree.source : "none"
  let problems = ""
  if (repository.problems.length > 0) problems = ` · Problems: ${repository.problems.length}`
  return `Checks: ${repository.checks.length} · Hook: ${hook}${problems}`
}

function RepositoryCard({
  repository,
  selected,
  onSelect,
}: {
  readonly repository: Repository
  readonly selected: boolean
  readonly onSelect: () => void
}) {
  const kind = cardKindBadge(repository)
  const cardClass = selected ? "repo-card is-selected" : "repo-card"
  return (
    <li>
      <button
        type="button"
        className={cardClass}
        aria-pressed={selected}
        aria-label={`Select repository ${repository.name}`}
        onClick={onSelect}
      >
        <span className="repo-card-title">
          <b>{repository.name}</b>
          <span className={kind.className}>{kind.label}</span>
          {!repository.valid ? <span className="badge error">problem</span> : null}
        </span>
        <span className="repo-card-path"><code>{repository.path}</code></span>
        {repository.origin ? <span className="repo-card-origin">{repository.origin}</span> : null}
        <span className="repo-card-meta">
          {`Target: ${repository.targetBranch.effective} (detected ${repository.targetBranch.detected})`}
        </span>
        <span className="repo-card-meta">{cardSummary(repository)}</span>
      </button>
    </li>
  )
}

function DiscoverySection({
  response,
  edits,
  appendEdit,
  issues,
}: {
  readonly response: RepositoriesResponse
  readonly edits: readonly DraftEdit[]
  readonly appendEdit: (edit: DraftEdit) => void
  readonly issues: readonly ConfigValidationIssue[]
}) {
  const properties = new Map(response.discovery.properties.map((property) => [property.path, property]))
  const values = response.discovery.values
  return (
    <section className="repo-section" aria-labelledby="repo-discovery-heading">
      <div className="repo-section-head">
        <h2 id="repo-discovery-heading">Discovery</h2>
        <span className="badge">{`Owning file: ${response.discovery.owningFile}`}</span>
      </div>
      <p className="repo-note" role="note">
        Discovery settings live in <code>.dev-rover/config.jsonc</code>. Editing them refreshes the candidate repository list from in-memory files; user and local layers stay read-only provenance.
      </p>
      <div className="repo-summary-grid" aria-label="Effective discovery summary">
        <span><small>Roots</small><code>{values.roots.join(", ") || "."}</code></span>
        <span><small>Depth</small><code>{String(values.depth)}</code></span>
        <span><small>Skip</small><code>{values.skip.length > 0 ? values.skip.join(", ") : "(defaults)"}</code></span>
        <span><small>Exclude</small><code>{values.exclude.length > 0 ? values.exclude.join(", ") : "(none)"}</code></span>
        <span><small>Descend into repos</small><code>{values.descend_into_repos ? "true" : "false"}</code></span>
        <span><small>Aliases</small><code>{Object.keys(values.aliases).length > 0 ? JSON.stringify(values.aliases) : "(none)"}</code></span>
      </div>
      {!response.discovery.editable ? (
        <p className="settings-readonly" role="note">Discovery editing requires a configured project .dev-rover/config.jsonc.</p>
      ) : (
        <div className="repo-fields" aria-label="Discovery settings">
          {DISCOVERY_FIELD_PATHS.map((path) => {
            const property = properties.get(path)
            if (!property) return null
            return (
              <SettingControl
                key={path}
                property={property}
                target="project"
                targetLabel=".dev-rover/config.jsonc"
                edits={edits}
                appendEdit={appendEdit}
                issues={issuesForPath(issues, path)}
              />
            )
          })}
        </div>
      )}
    </section>
  )
}

interface RepositoryEditorProps {
  readonly targetLayer: WritableConfigLayer
  readonly targetLabel: string
  readonly edits: readonly DraftEdit[]
  readonly appendEdit: (edit: DraftEdit) => void
  readonly issues: readonly ConfigValidationIssue[]
}

const OTHER_OVERRIDE_PATHS = new Set([
  "vcs.push_branch",
  "directions_group",
  "forge.adapter",
  "forge.options",
  "ci.options",
  "release.adapter",
  "release.options",
  "release.params",
])

function repositoryKindLabel(repository: Repository): string {
  if (repository.kind === "root") return "Root repository"
  return "Child repository"
}

function layeredSourceLabel(setting: RepositorySetting): string {
  const owner = setting.owningFile ? ` (${setting.owningFile})` : ""
  return `Layered source: ${setting.source}${owner}`
}

function editTargetNote(repository: Repository, editingHub: boolean): string {
  const hub = repository.files.hub ?? ".dev-rover/repos/<repository>.jsonc"
  if (editingHub) return `Hub override mode: repository-scoped changes write ${hub} only. The repository file ${repository.files.repo} stays the default target.`
  if (repository.kind === "root") return `Editing ${repository.files.repo}. The root repository has no hub override layer.`
  return `Editing ${repository.files.repo}. This repository has no hub override layer.`
}

function RepositoryFactsSection(props: {
  readonly repository: Repository
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly editingHub: boolean
}) {
  const { repository } = props
  return (
    <section className="repo-section" aria-labelledby="repo-selected-heading">
      <div className="repo-section-head">
        <h2 id="repo-selected-heading">{repository.name}</h2>
        <span className="badge vi">{repositoryKindLabel(repository)}</span>
      </div>
      <dl className="repo-facts">
        <dt>Name</dt><dd>{repository.name}</dd>
        <dt>Aliases/names</dt><dd>{repository.names.join(", ")}</dd>
        <dt>Origin</dt><dd>{repository.origin ?? "(no origin remote)"}</dd>
        <dt>Project-relative path</dt><dd><code>{repository.path}</code></dd>
        <dt>Kind</dt><dd>{repository.kind}</dd>
        <dt>Owning files</dt>
        <dd>
          <code>{repository.files.project}</code>
          {repository.files.hub ? <> · <code>{repository.files.hub}</code></> : null}
          {" · "}<code>{repository.files.repo}</code>
        </dd>
      </dl>
      <RepositoryProblems problems={repository.problems} />
      <RepositoryEditModeSwitch repository={repository} draft={props.draft} editingHub={props.editingHub} />
    </section>
  )
}

function RepositoryEditModeSwitch(props: {
  readonly repository: Repository
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly editingHub: boolean
}) {
  const { repository, draft, editingHub } = props
  const hubEditable = repository.kind === "child" && repository.hasHubLayer
  if (!hubEditable) {
    let suffix = "This repository has no hub override layer."
    if (repository.kind === "root") suffix = "The root repository has no hub override layer."
    return <p className="repo-note" role="note">{`Editing ${repository.files.repo}. ${suffix}`}</p>
  }
  const repoClass = editingHub ? "btn sm" : "btn sm pri"
  const hubClass = editingHub ? "btn sm pri" : "btn sm"
  return (
    <div className="repo-editmode" role="group" aria-label="Repository edit target">
      <button type="button" className={repoClass} aria-pressed={!editingHub} onClick={() => draft.setEditTarget("repo")}>Edit repository file</button>
      <button type="button" className={hubClass} aria-pressed={editingHub} onClick={() => draft.setEditTarget("hub")}>Edit hub override</button>
      <p className="repo-note" role="note">{editTargetNote(repository, editingHub)}</p>
    </div>
  )
}

function targetBranchOwnerText(repository: Repository): string {
  if (repository.targetBranch.owningFile) return ` · owning file ${repository.targetBranch.owningFile}`
  return " · detected locally without network git calls"
}

function TargetBranchSection(props: {
  readonly repository: Repository
  readonly property: ConfigProperty | undefined
  readonly editor: RepositoryEditorProps
}) {
  const { repository, property, editor } = props
  return (
    <section className="repo-section" id="repo-setting-vcs.main_branch" tabIndex={-1} aria-labelledby="repo-target-heading">
      <div className="repo-section-head">
        <h2 id="repo-target-heading">Target branch</h2>
        <span className="badge">{`Detected: ${repository.targetBranch.detected} (${repository.targetBranch.detectedFrom})`}</span>
      </div>
      <p className="repo-effective-line">
        Effective target branch: <code>{repository.targetBranch.effective}</code> from <code>{repository.targetBranch.source}</code>
        {targetBranchOwnerText(repository)}
      </p>
      {property ? (
        <SettingControl
          property={property}
          target={editor.targetLayer}
          targetLabel={editor.targetLabel}
          edits={editor.edits}
          appendEdit={editor.appendEdit}
          issues={issuesForPath(editor.issues, "vcs.main_branch")}
        />
      ) : null}
    </section>
  )
}

function MergeModeSection(props: {
  readonly property: ConfigProperty | undefined
  readonly editor: RepositoryEditorProps
}) {
  const { property, editor } = props
  return (
    <section className="repo-section" id="repo-setting-vcs.merge.mode" tabIndex={-1} aria-labelledby="repo-merge-heading">
      <div className="repo-section-head">
        <h2 id="repo-merge-heading">Merge mode override</h2>
        <span className="badge">{`Effective: ${formatValue(property?.value, property?.valuePresent ?? false)}`}</span>
      </div>
      <p className="repo-note" role="note">
        A repository or hub layer can only tighten the project merge rules, for example pull-request cannot be loosened to local-merge or local-push. Candidate validation checks this before save.
      </p>
      {property ? (
        <SettingControl
          property={property}
          target={editor.targetLayer}
          targetLabel={editor.targetLabel}
          edits={editor.edits}
          appendEdit={editor.appendEdit}
          issues={issuesForPath(editor.issues, "vcs.merge.mode")}
        />
      ) : null}
    </section>
  )
}

function worktreeHookOwnerText(repository: Repository): string {
  if (repository.worktree.owningFile) return ` · owning file ${repository.worktree.owningFile}`
  return " · default/none"
}

function resetWorktreeField(path: string, propByPath: ReadonlyMap<string, ConfigProperty>, editor: RepositoryEditorProps): void {
  if (path === "worktree.run") {
    const hasSiblings = ["worktree.watch", "worktree.timeout"].some((sibling) => {
      const property = propByPath.get(sibling)
      if (!property) return false
      return editorValues(property, editor.targetLayer, editor.edits).explicitInTarget
    })
    if (!hasSiblings) {
      editor.appendEdit({ kind: "remove", layer: editor.targetLayer, path: "worktree" })
      return
    }
  }
  editor.appendEdit({ kind: "remove", layer: editor.targetLayer, path })
}

function WorktreeField(props: {
  readonly path: string
  readonly property: ConfigProperty
  readonly setting: RepositorySetting
  readonly editor: RepositoryEditorProps
  readonly propByPath: ReadonlyMap<string, ConfigProperty>
}) {
  const { path, property, setting, editor, propByPath } = props
  return (
    <SettingControl
      property={property}
      target={editor.targetLayer}
      targetLabel={editor.targetLabel}
      edits={editor.edits}
      appendEdit={editor.appendEdit}
      issues={issuesForPath(editor.issues, path)}
      fallbackEffective={layeredSourceLabel(setting)}
      onReset={() => resetWorktreeField(path, propByPath, editor)}
    />
  )
}

function WorktreeSection(props: {
  readonly repository: Repository
  readonly propByPath: ReadonlyMap<string, ConfigProperty>
  readonly editor: RepositoryEditorProps
}) {
  const { repository, propByPath, editor } = props
  const fields = [
    { path: "worktree.run", property: propByPath.get("worktree.run"), setting: repository.worktree.run },
    { path: "worktree.watch", property: propByPath.get("worktree.watch"), setting: repository.worktree.watch },
    { path: "worktree.timeout", property: propByPath.get("worktree.timeout"), setting: repository.worktree.timeout },
  ]
  return (
    <section className="repo-section" id="repo-setting-worktree" aria-labelledby="repo-hook-heading">
      <div className="repo-section-head">
        <h2 id="repo-hook-heading">Worktree hook</h2>
        <span className="badge">{`Source: ${repository.worktree.source}`}</span>
      </div>
      <p className="repo-note" role="note">
        One command serves both prepare and cleanup hook events: dev-rover runs the hook with the event and hook context as JSON on stdin, before and after dev, check-fixer and ci-fixer sessions. Previews never execute hooks.
      </p>
      <p className="repo-effective-line">
        Effective hook: <code>{formatValue(repository.worktree.effective.run)}</code>
        {` · watch: ${JSON.stringify(repository.worktree.effective.watch)} · timeout: ${formatValue(repository.worktree.effective.timeout)}`}
        {worktreeHookOwnerText(repository)}
      </p>
      {fields.map((field) => {
        if (!field.property) return null
        return <WorktreeField key={field.path} path={field.path} property={field.property} setting={field.setting} editor={editor} propByPath={propByPath} />
      })}
    </section>
  )
}

function OverridesSection(props: {
  readonly settings: readonly RepositorySetting[]
  readonly propByPath: ReadonlyMap<string, ConfigProperty>
  readonly editor: RepositoryEditorProps
}) {
  const { settings, propByPath, editor } = props
  return (
    <section className="repo-section" aria-labelledby="repo-overrides-heading">
      <div className="repo-section-head">
        <h2 id="repo-overrides-heading">Repository and hub overrides</h2>
        <span className="settings-count">{`${settings.length} settings`}</span>
      </div>
      <p className="repo-note" role="note">
        Repository-schema overrides beyond target branch, checks and the worktree hook. Adapter connection forms stay in Connect; only repository-scoped overrides appear here.
      </p>
      <div className="repo-fields">
        {settings.map((setting) => {
          const property = propByPath.get(setting.path)
          if (!property) return null
          return (
            <SettingControl
              key={setting.path}
              property={property}
              target={editor.targetLayer}
              targetLabel={editor.targetLabel}
              edits={editor.edits}
              appendEdit={editor.appendEdit}
              issues={issuesForPath(editor.issues, setting.path)}
            />
          )
        })}
      </div>
    </section>
  )
}

function otherOverridesOf(repository: Repository, props: readonly ConfigProperty[]): RepositorySetting[] {
  const settings = repository.settings.filter((setting) => setting.path !== "vcs.main_branch" && setting.path !== "vcs.merge.mode")
  const knownPaths = new Set(settings.map((setting) => setting.path))
  for (const property of props) {
    if (knownPaths.has(property.path)) continue
    if (!OTHER_OVERRIDE_PATHS.has(property.path)) continue
    settings.push(settingFromProperty(property))
    knownPaths.add(property.path)
  }
  return settings
}

function SelectedRepositorySection({
  repository,
  readRepository,
  configData,
  preview,
  edits,
  appendEdit,
  draft,
  targetLayer,
  targetLabel,
  issues,
}: {
  readonly repository: Repository
  readonly readRepository: Repository
  readonly configData: ConfigResponse
  readonly preview: ConfigPreviewResponse | undefined
  readonly edits: readonly DraftEdit[]
  readonly appendEdit: (edit: DraftEdit) => void
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly targetLayer: WritableConfigLayer
  readonly targetLabel: string
  readonly issues: readonly ConfigValidationIssue[]
}) {
  const props = preview?.valid ? preview.properties : configData.properties
  const propByPath = new Map(props.map((property) => [property.path, property]))
  const checks = checksFromDraft(readRepository, edits, targetLayer === "hub" ? "hub" : "repo")
  const hubEditable = repository.kind === "child" && repository.hasHubLayer
  const editingHub = hubEditable && draft.editTarget === "hub" && targetLayer === "hub"
  const editor: RepositoryEditorProps = { targetLayer, targetLabel, edits, appendEdit, issues }
  const otherSettings = otherOverridesOf(repository, props)
  return (
    <div className="repo-detail">
      <RepositoryFactsSection repository={repository} draft={draft} editingHub={editingHub} />
      <TargetBranchSection repository={repository} property={propByPath.get("vcs.main_branch")} editor={editor} />
      <MergeModeSection property={propByPath.get("vcs.merge.mode")} editor={editor} />
      <WorktreeSection repository={repository} propByPath={propByPath} editor={editor} />
      <OverridesSection settings={otherSettings} propByPath={propByPath} editor={editor} />
      <RepositoryChecks
        effective={checks.effective}
        explicitTarget={checks.explicitTarget}
        cleared={checks.cleared}
        checksMode={checks.mode}
        targetLayer={targetLayer}
        targetLabel={targetLabel}
        issues={issues}
        appendEdit={appendEdit}
      />
    </div>
  )
}

function settingFromProperty(property: ConfigProperty): RepositorySetting {
  const effective = property.provenance.find((entry) => entry.isEffective)
  return {
    path: property.path,
    value: property.value,
    valuePresent: property.valuePresent,
    source: property.source,
    layer: effective?.layer ?? null,
    owningFile: property.source === "default" || property.source.startsWith("detected") ? null : property.source,
    explicitlyConfigured: property.explicitlyConfigured,
    provenance: property.provenance,
  }
}

function RepositoriesLoading() {
  return (
    <section className="view repos-view" aria-labelledby="view-title">
      <div className="status-card" role="status">Loading repositories…</div>
    </section>
  )
}

function RepositoriesError({ error, onRetry }: { readonly error: unknown; readonly onRetry: () => void }) {
  const details = error instanceof ApiError ? error.details : []
  return (
    <section className="view repos-view" aria-labelledby="view-title">
      <div className="error-card" role="alert">
        <h2>Repositories could not be loaded</h2>
        <p>{errorMessage(error, "The local server could not read the repository configuration.")}</p>
        {details.length > 0 ? (
          <ul className="settings-error-details">
            {details.map((detail, index) => (
              <li key={`${detail.path}-${index}`}><code>{detail.path}</code>: {detail.message}</li>
            ))}
          </ul>
        ) : null}
        <button type="button" className="btn" onClick={onRetry}>Retry</button>
      </div>
    </section>
  )
}

function RepositoriesGate({ controller, unavailableMessage }: { readonly controller: RepositoriesController; readonly unavailableMessage?: string }) {
  if (!controller.activeProjectId) {
    return (
      <section className="view repos-view" aria-labelledby="view-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to inspect its repositories."}
        </div>
      </section>
    )
  }
  if (controller.repositoriesError && !controller.readData) {
    return <RepositoriesError error={controller.repositoriesError} onRetry={() => { void controller.repositoriesQuery.refetch() }} />
  }
  if (controller.repositoriesLoading || !controller.readData) return <RepositoriesLoading />
  if (controller.configLoading) return <RepositoriesLoading />
  return <RepositoriesContent controller={controller} />
}

function RepositoriesNotices({ controller }: { readonly controller: RepositoriesController }) {
  const { draft, readData, displayed, previewError, allIssues, sensitiveChanges, partial, reloading, doctorReport } = controller
  const unconfigured = readData?.status === "unconfigured"
  const conflict = draft.conflict
  const showConflict = conflict !== undefined && !draft.reviewOpen
  return (
    <>
      {unconfigured ? (
        <div className="settings-banner" role="status">
          <b>Project not configured</b>
          <p>{readData?.guidance}</p>
        </div>
      ) : null}
      <DraftToolbar
        draft={draft}
        previewPending={controller.previewPending}
        affectedCount={controller.affectedFiles.length}
        current={Boolean(controller.previewCurrent)}
        canReview={controller.canReview}
        onDiscard={controller.discardDraft}
        onReview={controller.openReview}
      />
      {previewError ? <p className="err-line" role="alert">{previewError}</p> : null}
      <ValidationNotice issues={allIssues} />
      <SensitiveNotice changes={sensitiveChanges} />
      {draft.reapplyNotice ? <div className="settings-reapply" role="status">Latest files loaded. Review the updated diff and explicitly confirm saving again.</div> : null}
      {showConflict && conflict ? <ConflictNotice conflict={conflict} reloading={reloading} onReload={controller.reloadLatest} /> : null}
      <PartialNotice partial={partial} reloading={reloading} onReload={controller.reloadLatest} />
      <DoctorNotice report={doctorReport} />
      <WarningsNotice warnings={displayed?.warnings ?? []} />
    </>
  )
}

function WarningsNotice({ warnings }: { readonly warnings: readonly string[] }) {
  if (warnings.length === 0) return null
  return (
    <div className="settings-warnings" role="status">
      <b>Warnings</b>
      <ul>
        {warnings.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}
      </ul>
    </div>
  )
}

function RepositoriesSidebar({ controller }: { readonly controller: RepositoriesController }) {
  const { displayed, selectedRepository } = controller
  if (!displayed) return null
  const isHub = displayed.project.kind === "hub"
  const kindLabel = isHub ? "Hub project" : "Single repository"
  const projectNote = isHub
    ? "Every discovered child checkout plus the root project repository. Select one to inspect its effective settings."
    : "Single-repository project: one root repository and no hub override layer."
  return (
    <aside className="repos-sidebar" aria-label="Repositories">
      <div className="repo-section-head">
        <h2>Repositories</h2>
        <span className="badge">{kindLabel}</span>
      </div>
      <p className="repo-note" role="note">{projectNote}</p>
      <ul className="repo-list" aria-label="Discovered repositories">
        {displayed.repositories.map((repository) => (
          <RepositoryCard
            key={repository.id}
            repository={repository}
            selected={selectedRepository?.id === repository.id}
            onSelect={() => controller.selectRepository(repository.id)}
          />
        ))}
      </ul>
    </aside>
  )
}

function OffendingSettingArticle({ problem }: { readonly problem: RepositoryProblem }) {
  const href = problem.editable ? problemAnchor(problem) : undefined
  if (!href) return null
  const label = problem.settingKey ?? problem.path ?? "repository"
  return (
    <article id={href.slice(1)} tabIndex={-1} className="repo-field" aria-label={`Offending setting ${label}`}>
      <b><code>{problem.settingKey ?? problem.path}</code></b>
      <p className="repo-field-description">{problem.message}</p>
      <span className="badge muted">{`Source: ${problem.source}`}</span>
    </article>
  )
}

function BrokenRepositorySection({ controller, repository }: { readonly controller: RepositoriesController; readonly repository: Repository }) {
  const kindLabel = repository.kind === "root" ? "Root repository" : "Child repository"
  if (repository.valid) {
    return (
      <section className="repo-section" aria-labelledby="repo-config-error-heading">
        <div className="repo-section-head">
          <h2 id="repo-config-error-heading">{repository.name}</h2>
          <span className="badge vi">{kindLabel}</span>
        </div>
        <RepositoriesError error={controller.configError} onRetry={() => { void controller.configQuery.refetch() }} />
      </section>
    )
  }
  return (
    <section className="repo-section" aria-labelledby="repo-config-error-heading">
      <div className="repo-section-head">
        <h2 id="repo-config-error-heading">{repository.name}</h2>
        <span className="badge vi">{kindLabel}</span>
      </div>
      <p className="repo-note" role="note">
        This repository has configuration problems. Fix them in its configuration file; other repositories remain inspectable.
      </p>
      <RepositoryProblems problems={repository.problems} />
      <div className="repo-fields" aria-label="Offending settings">
        {repository.problems.map((problem, index) => <OffendingSettingArticle key={`${problem.source}-${problem.path ?? ""}-${index}`} problem={problem} />)}
      </div>
    </section>
  )
}

function UnconfiguredRepositorySection({ repository }: { readonly repository: Repository }) {
  const kindLabel = repository.kind === "root" ? "Root repository" : "Child repository"
  const checks = repository.detectedChecks.map((item) => item.id).join(", ") || "(none)"
  return (
    <section className="repo-section" aria-labelledby="repo-unconfigured-heading">
      <div className="repo-section-head">
        <h2 id="repo-unconfigured-heading">{repository.name}</h2>
        <span className="badge vi">{kindLabel}</span>
      </div>
      <p className="repo-note" role="note">
        Repository-scoped editing requires a configured project .dev-rover/config.jsonc. Create the initial configuration in All settings first.
      </p>
      <dl className="repo-facts">
        <dt>Origin</dt><dd>{repository.origin ?? "(no origin remote)"}</dd>
        <dt>Path</dt><dd><code>{repository.path}</code></dd>
        <dt>Detected target branch</dt><dd>{repository.targetBranch.detected}</dd>
        <dt>Detected checks</dt><dd>{checks}</dd>
      </dl>
      <RepositoryProblems problems={repository.problems} />
    </section>
  )
}

function RepositoryDetailPanel({ controller }: { readonly controller: RepositoriesController }) {
  const { selectedRepository, readRepository, displayed, configData } = controller
  if (!selectedRepository || !displayed) {
    return (
      <section className="repo-section">
        <p className="empty-filter" role="status">Select a repository to inspect its settings.</p>
      </section>
    )
  }
  if (displayed.status === "unconfigured") return <UnconfiguredRepositorySection repository={selectedRepository} />
  if (!configData) return <BrokenRepositorySection controller={controller} repository={selectedRepository} />
  if (!readRepository) return null
  return (
    <SelectedRepositorySection
      key={`${selectedRepository.id}-${controller.targetLayer}`}
      repository={selectedRepository}
      readRepository={readRepository}
      configData={configData}
      preview={controller.previewCurrent}
      edits={controller.draft.edits}
      appendEdit={controller.appendEdit}
      draft={controller.draft}
      targetLayer={controller.targetLayer}
      targetLabel={controller.targetLabel}
      issues={controller.allIssues}
    />
  )
}

function RepositoriesReviewModal({ controller }: { readonly controller: RepositoriesController }) {
  if (!controller.draft.reviewOpen) return null
  return (
    <ConfigReviewModal
      preview={controller.previewCurrent}
      previewCurrent={Boolean(controller.previewCurrent)}
      confirmed={controller.draft.confirmed}
      saving={controller.saveMutation.isPending}
      conflict={controller.draft.conflict}
      saveError={controller.saveError}
      onClose={controller.closeReview}
      onConfirmChange={controller.setConfirmed}
      onSave={controller.saveDraft}
      onReload={controller.reloadLatest}
    />
  )
}

function RepositoriesContent({ controller }: { readonly controller: RepositoriesController }) {
  const displayed = controller.displayed
  if (!displayed) return <RepositoriesLoading />
  return (
    <section className="view repos-view" aria-labelledby="view-title">
      <RepositoriesNotices controller={controller} />
      <div className="repos-layout">
        <RepositoriesSidebar controller={controller} />
        <div className="repos-main">
          <DiscoverySection
            response={displayed}
            edits={controller.draft.edits}
            appendEdit={controller.appendEdit}
            issues={controller.allIssues}
          />
          <RepositoryDetailPanel controller={controller} />
        </div>
      </div>
      <RepositoriesReviewModal controller={controller} />
    </section>
  )
}

/** Repositories: discovery, merged checks, target branch, hook and repository/hub overrides on the shared draft flow. */
export function RepositoriesView({ fetchImpl, activeProjectId, unavailableMessage }: RepositoriesViewProps) {
  const controller = useRepositoriesController(activeProjectId, fetchImpl)
  return <RepositoriesGate controller={controller} unavailableMessage={unavailableMessage} />
}
