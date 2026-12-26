import { useEffect, useRef, useState } from "react"
import type {
  ConfigPreviewResponse,
  ConfigPropertyEdit,
  ConnectionTestRequest,
  ConnectionTestResult,
  IntegrationAdapter,
  IntegrationField,
  IntegrationPort,
  IntegrationPortView,
} from "../../../src/ui/contracts/index.ts"
import { errorMessage } from "../errors.ts"
import {
  REDACTED,
  adapterSwitchEdits,
  fieldValueEdits,
  isEmptyOptionValue,
  isPlainRecord,
  issuesForPath,
  parseRawOptions,
  rawOptionsEdits,
  sameJson,
  type IntegrationBadge,
  type IntegrationFieldState,
  type PortResolvedState,
} from "./connect/model.ts"

export interface ConnectCardProps {
  readonly portView: IntegrationPortView
  readonly state: PortResolvedState
  readonly badge: IntegrationBadge
  readonly issues: ConfigPreviewResponse["issues"]
  readonly draftFingerprint: string
  readonly onAppendEdits: (edits: ConfigPropertyEdit[]) => void
  readonly onCancelFieldEdits: (path: string) => void
  readonly onRemove: (path: string) => void
  readonly onTest: (request: Pick<ConnectionTestRequest, "trackerWorkItemId">) => Promise<ConnectionTestResult>
  readonly onOpenSettings?: () => void
}

const TEST_STATUS_LABEL: Record<ConnectionTestResult["status"], string> = {
  success: "Success",
  "invalid-config": "Invalid configuration",
  auth: "Authentication needed",
  "missing-mcp": "Missing MCP server",
  "missing-tools": "Missing tools",
  "missing-skill": "Missing skill",
  "origin-mismatch": "Origin mismatch",
  "unsupported-live-test": "No safe live test",
  "discovery-unavailable": "Discovery unavailable",
}

const TEST_STATUS_PILL: Record<ConnectionTestResult["status"], string> = {
  success: "ok",
  "invalid-config": "error",
  auth: "warn",
  "missing-mcp": "error",
  "missing-tools": "error",
  "missing-skill": "warn",
  "origin-mismatch": "error",
  "unsupported-live-test": "warn",
  "discovery-unavailable": "unknown",
}

function inputText(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value, null, 2)
}

function displayValue(value: unknown): string {
  if (value === undefined) return "(unset)"
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

function optionKey(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value)
}

interface ControlProps {
  readonly field: IntegrationField
  readonly fieldState: IntegrationFieldState
  readonly onSet: (value: unknown) => void
}

function TextFieldInput({ field, value, onSet }: { readonly field: IntegrationField; readonly value: unknown; readonly onSet: (value: unknown) => void }) {
  const [text, setText] = useState(() => (field.credential && value === REDACTED ? "" : inputText(value)))
  useEffect(() => {
    setText(field.credential && value === REDACTED ? "" : inputText(value))
  }, [value, field.credential])
  const redacted = field.credential && value === REDACTED
  return (
    <input
      type={field.credential ? "password" : "text"}
      aria-label={`${field.label} value`}
      value={text}
      placeholder={redacted ? REDACTED : (field.examples?.[0] ?? "")}
      onChange={(event) => {
        setText(event.target.value)
        onSet(event.target.value)
      }}
    />
  )
}

function NumberFieldInput({ field, value, onSet }: { readonly field: IntegrationField; readonly value: unknown; readonly onSet: (value: unknown) => void }) {
  const [text, setText] = useState(() => inputText(value))
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setText(inputText(value))
    setError(null)
  }, [value])
  return (
    <>
      <input
        type="number"
        aria-label={`${field.label} value`}
        value={text}
        min={field.constraints.min}
        max={field.constraints.max}
        step="any"
        onChange={(event) => {
          const next = event.target.value
          setText(next)
          if (next.trim() === "") {
            setError("Enter a number.")
            return
          }
          const parsed = Number(next)
          if (!Number.isFinite(parsed)) {
            setError("Enter a valid number.")
            return
          }
          setError(null)
          onSet(parsed)
        }}
      />
      {error ? <span className="editor-error" role="alert">{error}</span> : null}
    </>
  )
}

function expectedJsonShape(field: IntegrationField): string {
  if (field.control === "list") return "array"
  if (field.control === "map") return "object"
  return "JSON"
}

function JsonFieldInput({ field, value, onSet }: { readonly field: IntegrationField; readonly value: unknown; readonly onSet: (value: unknown) => void }) {
  const [text, setText] = useState(() => inputText(value))
  const [error, setError] = useState<string | null>(null)
  const lastEmitted = useRef<string | undefined>(undefined)
  const valueKey = JSON.stringify(value) ?? "undefined"
  useEffect(() => {
    if (lastEmitted.current === valueKey) {
      lastEmitted.current = undefined
      return
    }
    lastEmitted.current = undefined
    setText(inputText(value))
    setError(null)
  }, [valueKey])
  const expected = expectedJsonShape(field)
  return (
    <>
      <textarea
        aria-label={`${field.label} JSON value`}
        rows={3}
        value={text}
        onChange={(event) => {
          const next = event.target.value
          setText(next)
          let parsed: unknown
          try {
            parsed = JSON.parse(next)
          } catch {
            setError(`Enter valid JSON (${expected}).`)
            return
          }
          if (field.control === "list" && !Array.isArray(parsed)) {
            setError("Enter a JSON array.")
            return
          }
          if ((field.control === "map" || (field.control === "json" && field.type === "object")) && !isPlainRecord(parsed)) {
            setError("Enter a JSON object.")
            return
          }
          setError(null)
          lastEmitted.current = JSON.stringify(parsed) ?? "undefined"
          onSet(parsed)
        }}
      />
      {error ? <span className="editor-error" role="alert">{error}</span> : null}
    </>
  )
}

function FieldControl({ field, fieldState, onSet }: ControlProps) {
  const value = fieldState.value
  const options = field.constraints.allowedValues ?? []
  if (field.credential) return <TextFieldInput field={field} value={value} onSet={onSet} />
  switch (field.control) {
    case "boolean":
      return (
        <label className="editor-checkbox">
          <input
            type="checkbox"
            aria-label={`${field.label} value`}
            checked={value === true}
            onChange={(event) => onSet(event.target.checked)}
          />
          <span>{value === true ? "Enabled" : "Disabled"}</span>
        </label>
      )
    case "number":
      return <NumberFieldInput field={field} value={value} onSet={onSet} />
    case "select":
      return options.length > 0 ? (
        <select
          aria-label={`${field.label} value`}
          value={value === undefined ? "" : optionKey(value)}
          onChange={(event) => {
            const selected = options.find((option) => optionKey(option) === event.target.value)
            if (selected !== undefined) onSet(selected)
          }}
        >
          {value === undefined ? <option value="">(choose a value)</option> : null}
          {options.map((option) => (
            <option key={optionKey(option)} value={optionKey(option)}>{displayValue(option)}</option>
          ))}
        </select>
      ) : <TextFieldInput field={field} value={value} onSet={onSet} />
    case "list":
    case "map":
    case "json":
      return <JsonFieldInput field={field} value={value} onSet={onSet} />
    default:
      return <TextFieldInput field={field} value={value} onSet={onSet} />
  }
}

function FieldErrors({ errors }: { readonly errors: readonly string[] }) {
  if (errors.length === 0) return null
  return (
    <p className="editor-error connect-field-error" role="alert">
      {errors.map((message) => <span key={message}>{message}</span>)}
    </p>
  )
}

interface FieldRowProps {
  readonly fieldState: IntegrationFieldState
  readonly issues: ConfigPreviewResponse["issues"]
  readonly onSet: (value: unknown, reportError: (message: string) => void) => void
  readonly onRemove: () => void
}

function effectiveText(value: unknown): string {
  return value === REDACTED ? REDACTED : displayValue(value)
}

function defaultText(fieldState: IntegrationFieldState): string {
  if (!fieldState.hasDefault) return "(none)"
  return effectiveText(fieldState.defaultValue)
}

function fieldErrors(fieldState: IntegrationFieldState, issues: ConfigPreviewResponse["issues"]): string[] {
  const serverErrors = issuesForPath(issues, fieldState.path)
  const requiredError = fieldState.field.required && isEmptyOptionValue(fieldState.value) ? ["This option is required."] : []
  return [...new Set([...serverErrors, ...requiredError])]
}

function FieldHead({ field, fieldState }: { readonly field: IntegrationField; readonly fieldState: IntegrationFieldState }) {
  const showCommand = field.sensitive && !field.credential
  const showPending = fieldState.pending && !fieldState.pendingRemoved
  return (
    <div className="connect-field-head">
      <span className="connect-field-label">{field.label}{field.required ? <span className="connect-required" aria-label="required"> *</span> : null}</span>
      {field.credential ? <span className="badge warn">Credential</span> : null}
      {showCommand ? <span className="badge warn">Command-influencing</span> : null}
      {fieldState.pendingRemoved ? <span className="badge muted">Reset pending</span> : null}
      {showPending ? <span className="badge vi">Pending edit</span> : null}
    </div>
  )
}

function FieldProvenance({ fieldState }: { readonly fieldState: IntegrationFieldState }) {
  return (
    <>
      {fieldState.field.credential && fieldState.value === REDACTED ? (
        <p className="connect-meta connect-redacted-note">The value is redacted. Leave it untouched to preserve the existing value or reference; type a new value only to replace it.</p>
      ) : null}
      <p className="connect-meta">
        <span>Effective: <b>{effectiveText(fieldState.value)}</b></span>
        <span>Default: {defaultText(fieldState)}</span>
        <span>Source: {fieldState.source}</span>
      </p>
      {fieldState.overrideExplanation ? <p className="setting-higher-override">{fieldState.overrideExplanation}</p> : null}
    </>
  )
}

function FieldRow({ fieldState, issues, onSet, onRemove }: FieldRowProps) {
  const { field } = fieldState
  const [editError, setEditError] = useState<string | undefined>(undefined)
  const valueKey = JSON.stringify(fieldState.value) ?? "undefined"
  useEffect(() => {
    setEditError(undefined)
  }, [valueKey])
  if (!fieldState.visible) return null
  return (
    <div className="connect-field" role="group" aria-label={field.label}>
      <FieldHead field={field} fieldState={fieldState} />
      <p className="connect-help">{field.help}</p>
      <div className="connect-field-control">
        <div>
          <FieldControl
            field={field}
            fieldState={fieldState}
            onSet={(value) => {
              setEditError(undefined)
              onSet(value, setEditError)
            }}
          />
        </div>
        <button
          type="button"
          className="btn sm"
          disabled={!fieldState.projectConfigured && !fieldState.pending}
          title="Remove the explicit option from .dev-rover/config.jsonc and inherit the adapter or preset value"
          onClick={onRemove}
        >
          Reset to inherited
        </button>
      </div>
      <FieldProvenance fieldState={fieldState} />
      <FieldErrors errors={[...fieldErrors(fieldState, issues), ...(editError ? [editError] : [])]} />
    </div>
  )
}

function RawOptionsEditor({
  port, adapterName, baseOptions, invalid,
  onAppendEdits,
}: {
  readonly port: IntegrationPort
  readonly adapterName: string | undefined
  readonly baseOptions: Record<string, unknown>
  readonly invalid: ReadonlyArray<{ readonly path?: string; readonly message: string; readonly source: string }>
  readonly onAppendEdits: (edits: ConfigPropertyEdit[]) => void
}) {
  const baseJson = JSON.stringify(baseOptions, null, 2)
  const [text, setText] = useState(baseJson)
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [applied, setApplied] = useState(false)
  useEffect(() => {
    setText(baseJson)
    setDirty(false)
    setError(undefined)
    setApplied(false)
  }, [adapterName])
  useEffect(() => {
    if (!dirty) setText(baseJson)
  }, [baseJson, dirty])
  const apply = () => {
    const parsed = parseRawOptions(text)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    let refusal: string | undefined
    const edits = rawOptionsEdits(port, baseOptions, parsed.value, {
      onError: (message) => { refusal = message },
    })
    if (refusal !== undefined) {
      setError(refusal)
      setApplied(false)
      return
    }
    setError(undefined)
    if (edits.length > 0) onAppendEdits(edits)
    setDirty(false)
    setApplied(true)
  }
  const errors = invalid
  return (
    <section className="connect-raw" aria-label={`${port} raw JSON options editor`}>
      <h3>Raw JSON options</h3>
      <p className="connect-help">Always available fallback for options without a curated control. Credential values shown as {REDACTED} stay untouched unless you replace them explicitly.</p>
      <textarea
        aria-label={`${port} raw JSON options`}
        rows={5}
        value={text}
        onChange={(event) => {
          setText(event.target.value)
          setDirty(true)
          setApplied(false)
          const parsed = parseRawOptions(event.target.value)
          setError(parsed.ok ? undefined : parsed.error)
        }}
      />
      {error ? <p className="editor-error" role="alert">{error}</p> : null}
      {applied && !error ? <p className="connect-meta" role="status">Raw options applied to the draft.</p> : null}
      {errors.length > 0 ? (
        <ul className="connect-issues" role="alert">
          {errors.map((issue, index) => (
            <li key={`${issue.path ?? issue.source}-${index}`}><code>{issue.path ?? issue.source}</code>: {issue.message}</li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="btn sm" onClick={apply} disabled={!dirty}>Apply raw JSON</button>
    </section>
  )
}

function TestResultPanel({ result }: { readonly result: ConnectionTestResult }) {
  return (
    <div className={`connect-test-result is-${result.status}`} role={result.status === "success" ? "status" : "alert"} data-status={result.status}>
      <p className="connect-result-head">
        <span className={`pill ${TEST_STATUS_PILL[result.status]}`}>{TEST_STATUS_LABEL[result.status]}</span>
        <b>{result.message}</b>
      </p>
      {result.guidance ? <p className="connect-guidance">{result.guidance}</p> : null}
      {result.details && result.details.length > 0 ? (
        <ul className="connect-details">
          {result.details.map((detail, index) => <li key={`${detail}-${index}`}>{detail}</li>)}
        </ul>
      ) : null}
    </div>
  )
}

function AdapterDetail({ state }: { readonly state: PortResolvedState }) {
  if (state.adapter) {
    return (
      <div className="connect-adapter-detail">
        <p>{state.adapter.description}</p>
        <p className="connect-meta">
          <span>Source: {state.adapter.sourceLabel}</span>
          {state.adapter.base !== state.adapter.name ? <span>Base: {state.adapter.base}</span> : null}
        </p>
        {state.adapterProperty?.overrideExplanation ? <p className="setting-higher-override">{state.adapterProperty.overrideExplanation}</p> : null}
      </div>
    )
  }
  if (!state.adapterName) return null
  return <p className="fixbox">Adapter "{state.adapterName}" is not in the shared integration catalog. Choose a discovered adapter or fix its preset location.</p>
}

function AdapterSelect({
  portView, state, onSwitch, onOpenSettings,
}: {
  readonly portView: IntegrationPortView
  readonly state: PortResolvedState
  readonly onSwitch: (next: string) => void
  readonly onOpenSettings?: () => void
}) {
  const known = portView.adapters.some((adapter) => adapter.name === state.adapterName)
  const blockedSource = state.optionsOverrideSource
  return (
    <div className="connect-selector">
      <label>
        <span>Adapter / preset</span>
        <select
          aria-label={`${portView.label} adapter`}
          value={state.adapterName ?? ""}
          disabled={Boolean(blockedSource)}
          onChange={(event) => {
            if (blockedSource) return
            if (event.target.value && event.target.value !== state.adapterName) onSwitch(event.target.value)
          }}
        >
          <option value="" disabled>Select an adapter…</option>
          {portView.adapters.map((adapter) => (
            <option key={adapter.name} value={adapter.name}>{`${adapter.label} (${adapter.name}) — ${adapter.sourceLabel}`}</option>
          ))}
          {state.adapterName && !known ? <option value={state.adapterName}>{`Unknown adapter (${state.adapterName})`}</option> : null}
        </select>
      </label>
      {blockedSource ? (
        <div className="fixbox connect-switch-block" role="status">
          <p>Cannot switch adapter while this port's options are set by {blockedSource}. Edit that override first so the previous adapter's options are not carried over.</p>
          {onOpenSettings ? <button type="button" className="btn sm" onClick={onOpenSettings}>Open All settings</button> : null}
        </div>
      ) : null}
      <AdapterDetail state={state} />
    </div>
  )
}

interface TestPanelProps {
  readonly portView: IntegrationPortView
  readonly adapter: IntegrationAdapter | undefined
  readonly fingerprint: string
  readonly onTest: ConnectCardProps["onTest"]
}

function TestPanel({ portView, adapter, fingerprint, onTest }: TestPanelProps) {
  const [workItemId, setWorkItemId] = useState("")
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ConnectionTestResult | undefined>(undefined)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  useEffect(() => {
    setResult(undefined)
    setFailure(undefined)
  }, [fingerprint, adapter?.name])
  const run = async () => {
    setTesting(true)
    setResult(undefined)
    setFailure(undefined)
    try {
      const trimmed = workItemId.trim()
      let input: { trackerWorkItemId?: string } = {}
      if (trimmed.length > 0) input = { trackerWorkItemId: trimmed }
      const answer = await onTest(input)
      setResult(answer)
    } catch (error) {
      setFailure(errorMessage(error, "The connection test could not be completed."))
    } finally {
      setTesting(false)
    }
  }
  return (
    <section className="connect-test" aria-label={`${portView.label} connection test`}>
      <p className="connect-help">{adapter?.test.summary ?? "Choose an adapter to run a safe connection test."}</p>
      {adapter?.test.supportsWorkItemId ? (
        <label className="connect-workitem">
          <span>Work item ID</span>
          <input
            type="text"
            aria-label="Work item ID"
            placeholder="Existing work item ID"
            value={workItemId}
            onChange={(event) => setWorkItemId(event.target.value)}
          />
        </label>
      ) : null}
      <div className="connect-test-actions">
        <button type="button" className="btn sm" disabled={testing || !adapter} aria-busy={testing} onClick={() => { void run() }}>
          {testing ? "Testing…" : "Test connection"}
        </button>
      </div>
      {failure ? <p className="editor-error" role="alert">{failure}</p> : null}
      {result ? <TestResultPanel result={result} /> : null}
    </section>
  )
}

export function ConnectCard({ portView, state, badge, issues, draftFingerprint, onAppendEdits, onCancelFieldEdits, onRemove, onTest, onOpenSettings }: ConnectCardProps) {
  const port = portView.port
  const knownPaths = new Set(state.fields.map((entry) => entry.path))
  knownPaths.add(`${port}.adapter`)
  const otherIssues = issues.filter((issue) =>
    issue.path !== undefined
    && issue.path.startsWith(`${port}.`)
    && !issue.path.startsWith(`${port}.options`)
    && !knownPaths.has(issue.path))
  const adapterIssues = issuesForPath(issues, `${port}.adapter`)
  const visibleFields = state.fields.filter((entry) => entry.visible)
  const hiddenFields = state.fields.filter((entry) => !entry.visible)
  const hiddenText = hiddenFields.map((entry) => {
    const reason = entry.hiddenReason ?? "condition not met"
    return `${entry.field.label} (${reason})`
  }).join("; ")
  const titleId = `connect-${port}-title`
  return (
    <article className="connect-card" aria-labelledby={titleId}>
      <header className="connect-card-head">
        <div>
          <h2 id={titleId}>{portView.label}</h2>
          <p className="connect-card-description">{portView.description}</p>
        </div>
        <span className={`pill ${badge.className}`} title={badge.guidance}>{badge.label}</span>
      </header>
      {badge.guidance ? <p className="connect-badge-guidance">{badge.guidance}</p> : null}
      <AdapterSelect
        portView={portView}
        state={state}
        onSwitch={(next) => {
          if (!state.optionsOverrideSource) onAppendEdits(adapterSwitchEdits(port, next))
        }}
        {...(onOpenSettings ? { onOpenSettings } : {})}
      />
      {adapterIssues.length > 0 ? (
        <p className="editor-error" role="alert">{adapterIssues.map((message) => <span key={message}>{message}</span>)}</p>
      ) : null}
      {state.adapter && visibleFields.length > 0 ? (
        <div className="connect-fields">
          {visibleFields.map((fieldState) => (
            <FieldRow
              key={fieldState.field.key}
              fieldState={fieldState}
              issues={issues}
              onSet={(value, reportError) => {
                if (fieldState.pending && sameJson(value, fieldState.baseValue)) {
                  onCancelFieldEdits(fieldState.path)
                  return
                }
                const edits = fieldValueEdits(fieldState.path, fieldState.value, value, {
                  wholeField: !fieldState.projectBase,
                  onError: reportError,
                })
                if (edits.length > 0) onAppendEdits(edits)
              }}
              onRemove={() => onRemove(fieldState.path)}
            />
          ))}
        </div>
      ) : null}
      {hiddenFields.length > 0 ? <p className="connect-meta">{`Hidden by conditions: ${hiddenText}`}</p> : null}
      {otherIssues.length > 0 ? (
        <ul className="connect-issues" role="alert">
          {otherIssues.map((issue, index) => (
            <li key={`${issue.path}-${index}`}><code>{issue.path}</code>: {issue.message}</li>
          ))}
        </ul>
      ) : null}
      <RawOptionsEditor
        port={port}
        adapterName={state.adapterName}
        baseOptions={state.options}
        invalid={issues
          .filter((issue) => issue.path !== undefined && issue.path.startsWith(`${port}.options`)
            && !state.fields.some((entry) => issue.path === entry.path || issue.path!.startsWith(`${entry.path}.`)))
          .map((issue) => ({ path: issue.path, message: issue.message, source: issue.source }))}
        onAppendEdits={onAppendEdits}
      />
      <TestPanel portView={portView} adapter={state.adapter} fingerprint={draftFingerprint} onTest={onTest} />
    </article>
  )
}
