import { useEffect, useId, useState } from "react"
import type { ConfigConstraints, ConfigLayerId, ConfigProperty, ConfigProvenanceEntry, WritableConfigLayer } from "../../../src/ui/contracts/index.ts"
import { SettingEditor } from "./SettingEditor.tsx"

export interface SettingRowEditor {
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

export interface SettingRowProps {
  readonly property: ConfigProperty
  readonly activeLayerIds: ReadonlySet<ConfigLayerId>
  readonly focused?: boolean
  readonly editor?: SettingRowEditor
}

function displayValue(value: unknown, present: boolean): string {
  if (!present) return "(unset)"
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "boolean" || typeof value === "number") return String(value)
  return JSON.stringify(value)
}

function valueList(values: readonly unknown[]): string {
  return values.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(", ")
}

function constraintParts(constraints: ConfigConstraints, type: string): string[] {
  const parts: string[] = [`type: ${type}`]
  if (constraints.required) parts.push("required")
  if (constraints.allowedValues && constraints.allowedValues.length > 0) parts.push(`allowed: ${valueList(constraints.allowedValues)}`)
  if (constraints.min !== undefined) parts.push(`min: ${constraints.min}`)
  if (constraints.max !== undefined) parts.push(`max: ${constraints.max}`)
  if (constraints.minLength !== undefined) parts.push(`min length: ${constraints.minLength}`)
  if (constraints.maxLength !== undefined) parts.push(`max length: ${constraints.maxLength}`)
  if (constraints.pattern !== undefined) parts.push(`pattern: ${constraints.pattern}`)
  if (constraints.uniqueItems) parts.push("unique items")
  if (constraints.itemType !== undefined) parts.push(`items: ${constraints.itemType}`)
  if (constraints.valueType === "nullable") parts.push("nullable")
  return parts
}

interface Badge {
  label: string
  className: string
}

function dynamicBadge(property: ConfigProperty): Badge | undefined {
  if (!property.dynamic) return undefined
  if (!property.adapter) return { label: "Configured entry", className: "muted" }
  if (property.adapter.known) return { label: "Adapter field", className: "muted" }
  return { label: "Custom adapter option", className: "muted" }
}

function settingBadges(
  property: ConfigProperty,
  activeEntry: ConfigProvenanceEntry | undefined,
  effectiveEntry: ConfigProvenanceEntry | undefined,
  overriddenInLayer: boolean,
  overridesLower: boolean,
): Badge[] {
  const badges: Badge[] = []
  if (activeEntry) badges.push({ label: "Set in this layer", className: "active-layer" })
  if (overriddenInLayer) badges.push({ label: `Overridden by ${effectiveEntry?.source ?? property.source}`, className: "warn" })
  if (!activeEntry && property.overridden) badges.push({ label: `Overridden by ${property.source}`, className: "warn" })
  if (overridesLower) badges.push({ label: "Overrides lower layer", className: "ok" })
  if (property.explicitlySetToDefault) badges.push({ label: "Explicitly set to default", className: "vi" })
  if (property.explicitlyConfigured) badges.push({ label: "Explicitly configured", className: "" })
  if (!property.explicitlyConfigured) badges.push({ label: "Inherited default", className: "muted" })
  if (property.explicitlyConfigured && !property.valuePresent) badges.push({ label: "Removed (null)", className: "muted" })
  if (property.redacted) badges.push({ label: "Redacted", className: "warn" })
  if (property.deprecated) badges.push({ label: "Deprecated", className: "error" })
  const dynamic = dynamicBadge(property)
  if (dynamic) badges.push(dynamic)
  return badges
}

function ConstraintDefinitionList({ property, allowed }: { readonly property: ConfigProperty; readonly allowed: readonly unknown[] | undefined }) {
  const { constraints } = property
  return (
    <dl className="setting-constraints-detail">
      <dt>Type</dt><dd>{property.type}</dd>
      {allowed && allowed.length > 0 ? <><dt>Allowed values</dt><dd>{valueList(allowed)}</dd></> : null}
      {constraints.required ? <><dt>Required</dt><dd>Yes</dd></> : null}
      {constraints.min !== undefined ? <><dt>Minimum</dt><dd>{constraints.min}</dd></> : null}
      {constraints.max !== undefined ? <><dt>Maximum</dt><dd>{constraints.max}</dd></> : null}
      {constraints.minLength !== undefined ? <><dt>Minimum length</dt><dd>{constraints.minLength}</dd></> : null}
      {constraints.maxLength !== undefined ? <><dt>Maximum length</dt><dd>{constraints.maxLength}</dd></> : null}
      {constraints.pattern !== undefined ? <><dt>Pattern</dt><dd><code>{constraints.pattern}</code></dd></> : null}
      {constraints.uniqueItems ? <><dt>Unique items</dt><dd>Yes</dd></> : null}
      {constraints.itemType !== undefined ? <><dt>Item type</dt><dd>{constraints.itemType}</dd></> : null}
    </dl>
  )
}

function ProvenanceSection({ property }: { readonly property: ConfigProperty }) {
  if (property.provenance.length === 0) {
    return (
      <div className="setting-provenance">
        <h4>Provenance</h4>
        <p>No layer sets this property explicitly; it inherits the default baseline.</p>
      </div>
    )
  }
  return (
    <div className="setting-provenance">
      <h4>Provenance</h4>
      <ol>
        {property.provenance.map((entry, index) => (
          <li key={`${entry.layer}-${entry.source}-${index}`} className={entry.isEffective ? "is-effective" : undefined}>
            <span className="prov-layer">{entry.layer}</span>
            <span className="prov-source">{entry.source}</span>
            <span className="prov-value">
              {entry.removed ? "removes the inherited value (null)" : displayValue(entry.value, true)}
            </span>
            {entry.isEffective ? <span className="badge ok">effective</span> : <span className="badge muted">overridden</span>}
          </li>
        ))}
      </ol>
    </div>
  )
}

function ItemPropertiesSection({ property }: { readonly property: ConfigProperty }) {
  if (!property.itemProperties || property.itemProperties.length === 0) return null
  return (
    <div className="setting-items">
      <h4>Item properties</h4>
      <ul>
        {property.itemProperties.map((item) => (
          <li key={item.path}>
            <b>{item.label}</b> <code>{item.path}</code> — {item.description}{" "}
            <span className="setting-item-meta">{constraintParts(item.constraints, item.type).join(" · ")}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function adapterDetail(adapter: NonNullable<ConfigProperty["adapter"]>): string {
  const kind = adapter.known ? "known adapter field" : "custom option read from configuration"
  return `${adapter.port} · ${adapter.adapter ?? "(not set)"} · ${kind}`
}

function SettingDetail({ property, allowed, detailId }: { readonly property: ConfigProperty; readonly allowed: readonly unknown[] | undefined; readonly detailId: string }) {
  const adapterLabel = property.adapter ? adapterDetail(property.adapter) : ""
  return (
    <div className="setting-detail" id={detailId}>
      <p className="setting-consequences"><b>Consequences:</b> {property.consequences}</p>
      <ConstraintDefinitionList property={property} allowed={allowed} />
      {property.examples.length > 0 ? (
        <p className="setting-examples"><b>Examples:</b> {property.examples.map((example) => <code key={example}>{example}</code>)}</p>
      ) : null}
      {property.workflow.elements.length > 0 ? (
        <p className="setting-workflow"><b>Workflow:</b> {property.workflow.elements.join(" → ")}</p>
      ) : null}
      {property.adapter ? <p className="setting-adapter"><b>Adapter:</b> {adapterLabel}</p> : null}
      {property.deprecated ? <p className="setting-deprecation"><b>Deprecated:</b> {property.deprecationNote ?? "This key is deprecated."}</p> : null}
      {property.overrideExplanation ? <p className="setting-explanation"><b>Why this value wins:</b> {property.overrideExplanation}</p> : null}
      <ProvenanceSection property={property} />
      <ItemPropertiesSection property={property} />
    </div>
  )
}

export function SettingRow({ property, activeLayerIds, focused = false, editor }: SettingRowProps) {
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  useEffect(() => {
    if (focused) setExpanded(true)
  }, [focused])
  const activeEntry = [...property.provenance].reverse().find((entry) => activeLayerIds.has(entry.layer))
  const effectiveEntry = property.provenance.find((entry) => entry.isEffective)
  const overriddenInLayer = activeEntry !== undefined && !activeEntry.isEffective
  const overridesLower = activeEntry !== undefined && activeEntry.isEffective
    && property.provenance.some((entry) => entry.layer !== activeEntry.layer && activeLayerIds.has(entry.layer) && !entry.isEffective)
  const explicitInActive = activeEntry !== undefined
  const constraints = constraintParts(property.constraints, property.type)
  const allowed = property.allowedValues ?? property.constraints.allowedValues
  const badges = settingBadges(property, activeEntry, effectiveEntry, overriddenInLayer, overridesLower)
  const rowClass = ["setting-row", explicitInActive ? "is-explicit" : "", overriddenInLayer ? "is-overridden" : "", focused ? "is-focused" : ""].filter(Boolean).join(" ")

  return (
    <article className={rowClass} id={`setting-${property.path}`} aria-label={property.label}>
      <button
        type="button"
        className="setting-summary"
        aria-expanded={expanded}
        aria-controls={detailId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="setting-chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
        <span className="setting-name">
          <b>{property.label}</b>
          <code>{property.path}</code>
          {property.description ? <small>{property.description}</small> : null}
        </span>
        <span className="setting-cell setting-value">
          <small>Effective</small>
          <span className={property.redacted ? "setting-redacted" : undefined}>{displayValue(property.value, property.valuePresent)}</span>
        </span>
        <span className="setting-cell setting-default">
          <small>Default</small>
          <span>{property.hasDefault ? displayValue(property.defaultValue, true) : "(no default)"}</span>
        </span>
        <span className="setting-cell setting-source">
          <small>Source</small>
          <span>{property.source}</span>
        </span>
        <span className="setting-cell setting-constraints">
          <small>Constraints</small>
          <span>{constraints.join(" · ")}</span>
        </span>
      </button>
      <div className="setting-badges">
        {badges.map((badge) => (
          <span key={badge.label} className={`badge ${badge.className}`.trim()}>{badge.label}</span>
        ))}
      </div>
      {editor ? <SettingEditor property={property} {...editor} /> : null}
      {expanded ? <SettingDetail property={property} allowed={allowed} detailId={detailId} /> : null}
    </article>
  )
}
