import { ComposerPill, Plugin, Style, type ComposerPillProps, type Context, type MountedSession, type SessionScreen, type Ui } from "@opencode/plugin/gui"
import { createMemo, createSignal, For, Show, type JSX } from "solid-js"
import css from "./gui/help.css?inline"
import { applyHelpTarget, helpPillView, type HelpEditTarget } from "./gui/editor.ts"
import { resolveEffectiveConfig } from "./gui/effective.ts"
import { buildHelpView, type HelpArgumentView, type ReleaseParamView } from "./gui/help-view.ts"

/**
 * The Desktop composer contribution: a pill that appears only while the draft holds a
 * `/dev-rover` command, and a popover with that command's help. It reads local configuration
 * and the composer's own text; it never sends anything to a service and never sends the draft.
 */
export default Plugin.define({
  setup(ctx) {
    ctx.add(Style, css)
    ctx.add(ComposerPill, {
      id: "dev-rover-help",
      order: 10,
      show(input: ComposerPillProps) {
        return helpPillView(input.screen)
      },
      menu(input) {
        return <HelpPanel ctx={ctx} screen={input.screen} session={input.session} />
      },
    })
  },
})

interface HelpPanelProps {
  ctx: Context
  screen: SessionScreen
  session: MountedSession
}

function HelpPanel(props: Readonly<HelpPanelProps>): JSX.Element {
  const ui: Ui = props.ctx.ui
  // Reading the configuration is local: no draft or configuration is sent anywhere.
  const projectDir = props.session.listedProject?.worktree ?? props.session.directory
  const effective = resolveEffectiveConfig({
    projectDir,
    repoDir: props.session.directory,
  })
  const view = createMemo(() => buildHelpView(props.screen.composer.text(), effective))
  const [status, setStatus] = createSignal<string>()

  const apply = (target: HelpEditTarget, value: string) => {
    const result = applyHelpTarget(props.screen.composer, target, value)
    setStatus(result.ok ? "Draft updated. Nothing was sent." : result.reason)
  }

  return (
    <div class="dev-rover-help">
      <Show when={view().command}>
        {(command) => (
          <>
            <p class="dev-rover-help__summary">{command().summary}</p>
            <p class="dev-rover-help__usage">{command().usage}</p>
            <Show when={command().note}>
              <p class="dev-rover-help__note">{command().note}</p>
            </Show>
          </>
        )}
      </Show>

      <Show when={view().restriction}>
        {(restriction) => <p class="dev-rover-help__warning">{restriction()}</p>}
      </Show>

      <Show when={view().arguments.length > 0}>
        <section class="dev-rover-help__section" aria-label="Arguments and flags">
          <h3 class="dev-rover-help__section-title">Arguments and flags</h3>
          <For each={view().arguments}>
            {(argument) => (
              <ArgumentRow
                ui={ui}
                argument={argument}
                canEdit={view().canEdit}
                apply={apply}
              />
            )}
          </For>
        </section>
      </Show>

      <Show when={view().commands?.length}>
        <section class="dev-rover-help__section" aria-label="Commands">
          <h3 class="dev-rover-help__section-title">Commands</h3>
          <ul class="dev-rover-help__commands">
            <For each={view().commands}>
              {(command) => (
                <li class="dev-rover-help__command">
                  <span class="dev-rover-help__name">/dev-rover {command.name}</span>
                  <span class="dev-rover-help__description">{command.summary}</span>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>

      <Show when={view().releaseParams.length > 0 || view().command?.name === "run"}>
        <section class="dev-rover-help__section" aria-label="Release parameters">
          <h3 class="dev-rover-help__section-title">Release parameters</h3>
          <p class="dev-rover-help__meta">{view().releaseNote}</p>
          <For each={view().releaseParams}>
            {(param) => <ReleaseRow ui={ui} param={param} canEdit={view().canEdit} apply={apply} />}
          </For>
          <Show when={view().canEdit}>
            <NewReleaseRow ui={ui} apply={apply} />
          </Show>
        </section>
      </Show>

      <p class="dev-rover-help__status" role="status" aria-live="polite">
        {status()}
      </p>
      <p class="dev-rover-help__footer">Help never sends the command. You stay in control.</p>
    </div>
  )
}

interface ArgumentRowProps {
  ui: Ui
  argument: HelpArgumentView
  canEdit: boolean
  apply: (target: HelpEditTarget, value: string) => void
}

function ArgumentRow(props: Readonly<ArgumentRowProps>): JSX.Element {
  const ui = props.ui
  return (
    <div class="dev-rover-help__argument">
      <div class="dev-rover-help__heading">
        <span class="dev-rover-help__name">{props.argument.name}</span>
        <span class="dev-rover-help__badge">{props.argument.required ? "required" : "optional"}</span>
        <Show when={props.argument.explicit !== undefined} fallback={<Show when={props.argument.inDraft}><span class="dev-rover-help__badge">in draft</span></Show>}>
          <span class="dev-rover-help__badge">in draft: {props.argument.explicit}</span>
        </Show>
      </div>
      <p class="dev-rover-help__description">{props.argument.description}</p>
      <Show when={props.argument.format}>
        {(format) => <p class="dev-rover-help__meta">{format()}</p>}
      </Show>
      <Show when={props.argument.effective}>{(effective) => effectiveLine(effective())}</Show>
      <Show when={props.argument.kind !== "release" && props.canEdit}>
        <ValueEditor ui={ui} argument={props.argument} apply={props.apply} />
      </Show>
    </div>
  )
}

function effectiveLine(effective: { available: true; value: string; source: string } | { available: false; reason: string }): JSX.Element {
  if (effective.available) {
    return (
      <p class="dev-rover-help__meta">
        Configured: <strong>{effective.value}</strong> (from {effective.source})
      </p>
    )
  }
  return (
    <p class="dev-rover-help__meta">
      <span class="dev-rover-help__missing">Configured: unavailable — {effective.reason}</span>
    </p>
  )
}

interface ValueEditorProps {
  ui: Ui
  argument: HelpArgumentView
  apply: (target: HelpEditTarget, value: string) => void
}

function ValueEditor(props: Readonly<ValueEditorProps>): JSX.Element {
  // A single-value flag with a finite set is edited through those values only: no free text.
  const finiteFlag = () => props.argument.type === "flag" && props.argument.kind !== "list" && props.argument.values !== undefined
  return (
    <>
      <Show when={props.argument.kind === "boolean"}>
        <div class="dev-rover-help__values">
          <props.ui.Button
            size="small"
            variant={props.argument.inDraft ? "ghost-muted" : "neutral"}
            disabled={props.argument.inDraft}
            onClick={() => props.apply(props.argument.target, "")}
          >
            {props.argument.inDraft ? "Already in the draft" : `Add ${props.argument.name}`}
          </props.ui.Button>
        </div>
      </Show>
      <Show when={finiteFlag() && props.argument.values}>
        {(values) => (
          <div class="dev-rover-help__values">
            <For each={values()}>
              {(value) => (
                <div class="dev-rover-help__value">
                  <props.ui.Button
                    size="small"
                    variant={props.argument.explicit === value.value ? "contrast" : "neutral"}
                    onClick={() => props.apply(props.argument.target, value.value)}
                  >
                    {value.value}
                  </props.ui.Button>
                  <span class="dev-rover-help__value-description">{value.description}</span>
                </div>
              )}
            </For>
          </div>
        )}
      </Show>
      <Show when={!finiteFlag() && props.argument.kind !== "boolean" && props.argument.values}>
        {(values) => (
          <div class="dev-rover-help__values">
            <For each={values()}>
              {(value) => (
                <props.ui.Button
                  size="small"
                  variant={props.argument.explicit === value.value ? "contrast" : "neutral"}
                  onClick={() => props.apply(props.argument.target, value.value)}
                >
                  {value.value}
                </props.ui.Button>
              )}
            </For>
          </div>
        )}
      </Show>
      <Show when={!finiteFlag() && props.argument.kind !== "boolean"}>
        <FreeValue
          ui={props.ui}
          label={props.argument.name}
          initial={props.argument.explicit ?? ""}
          placeholder={props.argument.format ?? "Value"}
          onApply={(value) => props.apply(props.argument.target, value)}
        />
      </Show>
    </>
  )
}

interface FreeValueProps {
  ui: Ui
  label: string
  initial: string
  placeholder: string
  onApply: (value: string) => void
}

function FreeValue(props: Readonly<FreeValueProps>): JSX.Element {
  const [value, setValue] = createSignal(props.initial)
  return (
    <div class="dev-rover-help__edit">
      <props.ui.TextInput label={props.label} value={value()} placeholder={props.placeholder} onInput={setValue} />
      <props.ui.Button size="small" onClick={() => props.onApply(value())}>
        Set
      </props.ui.Button>
    </div>
  )
}

interface ReleaseRowProps {
  ui: Ui
  param: ReleaseParamView
  canEdit: boolean
  apply: (target: HelpEditTarget, value: string) => void
}

function ReleaseRow(props: Readonly<ReleaseRowProps>): JSX.Element {
  return (
    <div class="dev-rover-help__argument">
      <div class="dev-rover-help__heading">
        <span class="dev-rover-help__name">--release.{props.param.name}</span>
        <Show when={props.param.explicit !== undefined}>
          <span class="dev-rover-help__badge">in draft: {props.param.explicit}</span>
        </Show>
      </div>
      <p class="dev-rover-help__meta">
        <Show
          when={props.param.effective !== undefined}
          fallback={<span class="dev-rover-help__missing">Configured: unavailable — {props.param.unavailableReason}</span>}
        >
          Configured: <strong>{props.param.effective}</strong>
        </Show>
      </p>
      <Show when={props.canEdit}>
        <FreeValue
          ui={props.ui}
          label={`Value for release parameter ${props.param.name}`}
          initial={props.param.explicit ?? ""}
          placeholder={props.param.effective ?? "Value"}
          onApply={(value) => props.apply({ type: "release", name: props.param.name }, value)}
        />
      </Show>
    </div>
  )
}

interface NewReleaseRowProps {
  ui: Ui
  apply: (target: HelpEditTarget, value: string) => void
}

function NewReleaseRow(props: Readonly<NewReleaseRowProps>): JSX.Element {
  const [name, setName] = createSignal("")
  const [value, setValue] = createSignal("")
  return (
    <div class="dev-rover-help__argument">
      <div class="dev-rover-help__heading">
        <span class="dev-rover-help__name">--release.&lt;name&gt;</span>
      </div>
      <div class="dev-rover-help__edit">
        <props.ui.TextInput label="Release parameter name" value={name()} placeholder="kind" onInput={setName} />
        <props.ui.TextInput label="Release parameter value" value={value()} placeholder="snapshot" onInput={setValue} />
        <props.ui.Button size="small" disabled={name().trim() === ""} onClick={() => props.apply({ type: "release", name: name().trim() }, value())}>
          Set
        </props.ui.Button>
      </div>
    </div>
  )
}
