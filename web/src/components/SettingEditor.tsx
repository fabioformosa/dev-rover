import { useEffect, useId, useState } from "react"
import type { ConfigProperty, WritableConfigLayer } from "../../../src/ui/contracts/index.ts"

export interface SettingEditorProps {
  readonly property: ConfigProperty
  readonly target: WritableConfigLayer
  readonly targetLabel: string
  readonly value: unknown
  readonly hasPendingSet: boolean
  readonly pendingRemoved: boolean
  readonly explicitInTarget: boolean
  readonly higherOverrideExplanation?: string
  readonly onSet: (value: unknown) => void
  readonly onReset: () => void
}

function valueKey(value: unknown): string {
  if (typeof value === "string") return value
  return JSON.stringify(value) ?? String(value)
}

function displayOption(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value)
}

function inputText(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value, null, 2)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function NumberInput({ property, value, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly onChange: (value: unknown) => void }) {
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
        aria-label={`${property.label} value`}
        value={text}
        min={property.constraints.min}
        max={property.constraints.max}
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
          onChange(parsed)
        }}
      />
      {error ? <span className="editor-error" role="alert">{error}</span> : null}
    </>
  )
}

function TextInput({ property, value, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly onChange: (value: unknown) => void }) {
  const [text, setText] = useState(() => inputText(value))
  useEffect(() => {
    setText(inputText(value))
  }, [value])
  return (
    <input
      type="text"
      aria-label={`${property.label} value`}
      value={text}
      placeholder={property.examples[0]}
      onChange={(event) => {
        setText(event.target.value)
        onChange(event.target.value)
      }}
    />
  )
}

function JsonInput({ property, value, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly onChange: (value: unknown) => void }) {
  const [text, setText] = useState(() => inputText(value))
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setText(inputText(value))
    setError(null)
  }, [value])
  let expected = "JSON"
  if (property.control === "list") expected = "array"
  else if (property.control === "map" || property.control === "object") expected = "object"
  return (
    <>
      <textarea
        aria-label={`${property.label} JSON value`}
        rows={4}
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
          if (property.control === "list" && !Array.isArray(parsed)) {
            setError("Enter a JSON array.")
            return
          }
          if ((property.control === "map" || property.control === "object") && !isPlainRecord(parsed)) {
            setError("Enter a JSON object.")
            return
          }
          setError(null)
          onChange(parsed)
        }}
      />
      {error ? <span className="editor-error" role="alert">{error}</span> : null}
    </>
  )
}

function BooleanInput({ property, value, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly onChange: (value: unknown) => void }) {
  return (
    <label className="editor-checkbox">
      <input
        type="checkbox"
        aria-label={`${property.label} value`}
        checked={value === true}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{value === true ? "Enabled" : "Disabled"}</span>
    </label>
  )
}

function SelectInput({ property, value, options, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly options: readonly unknown[]; readonly onChange: (value: unknown) => void }) {
  const currentKey = value === undefined ? "" : valueKey(value)
  const known = options.some((option) => valueKey(option) === currentKey)
  return (
    <select
      aria-label={`${property.label} value`}
      value={known ? currentKey : ""}
      onChange={(event) => {
        const selected = options.find((option) => valueKey(option) === event.target.value)
        if (selected !== undefined) onChange(selected)
      }}
    >
      {!known ? <option value="">(choose a value)</option> : null}
      {options.map((option) => (
        <option key={valueKey(option)} value={valueKey(option)}>{displayOption(option)}</option>
      ))}
    </select>
  )
}

function MultiSelectInput({ property, value, options, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly options: readonly unknown[]; readonly onChange: (value: unknown) => void }) {
  const selected = Array.isArray(value) ? value : []
  const selectedKeys = new Set(selected.map(valueKey))
  const groupId = useId()
  const toggle = (option: unknown, checked: boolean) => {
    const remaining = selected.filter((item) => valueKey(item) !== valueKey(option))
    onChange(checked ? [...remaining, option] : remaining)
  }
  return (
    <div className="editor-multiselect" role="group" aria-labelledby={groupId}>
      <span id={groupId} className="editor-group-label">{`${property.label} values`}</span>
      {options.map((option) => {
        const key = valueKey(option)
        return (
          <label key={key} className="editor-checkbox">
            <input
              type="checkbox"
              aria-label={displayOption(option)}
              checked={selectedKeys.has(key)}
              onChange={(event) => toggle(option, event.target.checked)}
            />
            <span>{displayOption(option)}</span>
          </label>
        )
      })}
    </div>
  )
}

function ControlInput({ property, value, onChange }: { readonly property: ConfigProperty; readonly value: unknown; readonly onChange: (value: unknown) => void }) {
  const options = property.allowedValues ?? property.constraints.allowedValues ?? []
  switch (property.control) {
    case "boolean":
      return <BooleanInput property={property} value={value} onChange={onChange} />
    case "number":
      return <NumberInput property={property} value={value} onChange={onChange} />
    case "select":
      return options.length > 0
        ? <SelectInput property={property} value={value} options={options} onChange={onChange} />
        : <TextInput property={property} value={value} onChange={onChange} />
    case "multi-select":
      return <MultiSelectInput property={property} value={value} options={options} onChange={onChange} />
    case "list":
    case "map":
    case "object":
    case "json":
      return <JsonInput property={property} value={value} onChange={onChange} />
    case "text":
    case "duration":
    default:
      return <TextInput property={property} value={value} onChange={onChange} />
  }
}

/** Metadata-driven inline editor for one writable property; unsupported or redacted values keep reset only. */
export function SettingEditor({
  property,
  target,
  targetLabel,
  value,
  hasPendingSet,
  pendingRemoved,
  explicitInTarget,
  higherOverrideExplanation,
  onSet,
  onReset,
}: SettingEditorProps) {
  const resetAvailable = explicitInTarget || hasPendingSet
  return (
    <div className="setting-editor" aria-label={`Edit ${property.label}`}>
      {higherOverrideExplanation ? (
        <p className="setting-higher-override" role="note">{higherOverrideExplanation}</p>
      ) : null}
      {property.commandInfluencing ? (
        <p className="setting-command-warning" role="note">{`Command-influencing setting: ${property.consequences}`}</p>
      ) : null}
      <div className="setting-editor-row">
        <span className="setting-editor-target">{`Editing ${targetLabel} (${target})`}</span>
        {pendingRemoved ? <span className="badge muted">Reset pending</span> : null}
        {hasPendingSet && !pendingRemoved ? <span className="badge vi">Pending edit</span> : null}
        {property.redacted ? (
          <p className="editor-note" role="note">Redacted values cannot be edited in the browser. Reset the override or edit the file directly.</p>
        ) : (
          <ControlInput
            property={property}
            value={pendingRemoved ? undefined : value}
            onChange={onSet}
          />
        )}
        <button
          type="button"
          className="btn sm"
          disabled={!resetAvailable}
          title={resetAvailable ? "Remove the explicit property from this file and inherit lower layers or the default" : "This file does not set this property explicitly"}
          onClick={onReset}
        >
          Reset to inherited/default
        </button>
      </div>
    </div>
  )
}
