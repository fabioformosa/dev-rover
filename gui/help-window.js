/**
 * The window half of the dev-rover help pill. It renders the server's `HelpView` with Psychoscript
 * `ui.*` nodes and keeps the same behaviour as the old Solid panel: prompt-mode visibility only,
 * loading/error states for the RPC view, editing through `Composer.SetText` without ever sending,
 * read-only unsafe drafts, run-only release parameters, and only the local `dev-rover.help` RPC
 * through `Server.RpcAsync`. No external network or send action exists here.
 */

const { helpPillView } = require("./command.js")

const RPC_ID = "dev-rover.help"
const FOOTER = "Help never sends the command. You stay in control."
const STATUS_UPDATED = "Draft updated. Nothing was sent."
const SHELL_REFUSAL = "Help edits prompt-mode drafts only; the composer is running a shell command."

function messageOf(error) {
  if (error && typeof error.message === "string" && error.message) return error.message
  return String(error)
}

function responseReason(response) {
  if (!response) return "no response from the server"
  if (typeof response.error === "string" && response.error) return response.error
  const json = response.json
  if (json && typeof json === "object") {
    if (typeof json.error === "string" && json.error) return json.error
    if (json.error && typeof json.error.message === "string" && json.error.message) return json.error.message
    if (typeof json.message === "string" && json.message) return json.message
  }
  if (typeof response.text === "string" && response.text.trim()) return response.text.trim()
  if (response.status) return `the server answered ${response.status}`
  return "the help RPC failed"
}

function outputOf(response) {
  if (!response || !response.ok) return undefined
  const body = response.json
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined
  const output = body.output
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined
  return output
}

function scheduleTask(callback) {
  if (typeof task !== "undefined" && task && typeof task.spawn === "function") return task.spawn(callback)
  queueMicrotask(callback)
  return { cancel() {} }
}

function createHelpWindow({ ctx, ui, Composer, Server, signal }) {
  let current
  let requestID = 0
  let statusText = ""
  const editors = new Map()

  const fire = () => {
    if (signal && typeof signal.Fire === "function") signal.Fire()
  }

  function setStatus(text) {
    statusText = text
    fire()
  }

  function editorFor(key, initial) {
    let editor = editors.get(key)
    if (!editor) {
      editor = ctx.CreateEditor(initial ?? "")
      if (editor && editor.Changed && typeof editor.Changed.Connect === "function") {
        editor.Changed.Connect(() => fire())
      }
      editors.set(key, editor)
    }
    return editor
  }

  function fetchView(directory, draft, key) {
    const id = ++requestID
    current = { key, status: "loading" }
    scheduleTask(async () => {
      try {
        const response = await Server.RpcAsync(RPC_ID, "view", { directory, draft })
        if (id !== requestID) return
        const view = outputOf(response)
        if (view) {
          current = { key, status: "ready", view }
        } else {
          current = { key, status: "error", reason: responseReason(response) }
        }
      } catch (error) {
        if (id !== requestID) return
        current = { key, status: "error", reason: messageOf(error) }
      }
      fire()
    })
  }

  function ensureView(directory, draft) {
    const key = `${directory}\u0000${draft}`
    if (current && current.key === key) return
    fetchView(directory, draft, key)
  }

  async function applyEdit(target, value) {
    if (!Composer.Quotable()) {
      setStatus(SHELL_REFUSAL)
      return
    }
    let response
    try {
      response = await Server.RpcAsync(RPC_ID, "edit", { draft: Composer.Text(), target, value })
    } catch (error) {
      setStatus(`The draft was not changed: ${messageOf(error)}`)
      return
    }
    if (!response || !response.ok) {
      setStatus(`The draft was not changed: ${responseReason(response)}`)
      return
    }
    const result = outputOf(response)
    if (!result || typeof result.ok !== "boolean") {
      setStatus("The draft was not changed: the help RPC returned an invalid result.")
      return
    }
    if (!result.ok) {
      setStatus(typeof result.reason === "string" && result.reason ? result.reason : "The draft was not changed.")
      return
    }
    if (typeof result.text !== "string") {
      setStatus("The draft was not changed: the help RPC returned no draft text.")
      return
    }
    Composer.SetText(result.text)
    setStatus(STATUS_UPDATED)
  }

  function effectiveLine(effective) {
    if (effective.available) {
      return ui.text(`Configured: ${effective.value} (from ${effective.source})`, { color: "text-weak" })
    }
    return ui.text(`Configured: unavailable — ${effective.reason}`, { color: "text-weak" })
  }

  function valueEditor(argument) {
    const nodes = []
    const finiteFlag = argument.type === "flag" && argument.kind !== "list" && argument.values !== undefined
    if (argument.kind === "boolean") {
      const inDraft = argument.inDraft === true
      nodes.push(ui.button({
        text: inDraft ? "Already in the draft" : `Add ${argument.name}`,
        size: "small",
        variant: inDraft ? "ghost-muted" : "neutral",
        disabled: inDraft,
        onPress: () => applyEdit(argument.target, ""),
      }))
      return nodes
    }
    if (finiteFlag && argument.values) {
      nodes.push(ui.col({ gap: 4 }, argument.values.map((value) => ui.row({ gap: 4, key: `value-${value.value}` }, [
        ui.button({
          text: value.value,
          size: "small",
          variant: argument.explicit === value.value ? "contrast" : "neutral",
          onPress: () => applyEdit(argument.target, value.value),
        }),
        ui.text(value.description, { color: "text-weak" }),
      ]))))
      return nodes
    }
    if (argument.values) {
      nodes.push(ui.row({ gap: 4 }, argument.values.map((value) => ui.button({
        key: `value-${value.value}`,
        text: value.value,
        size: "small",
        variant: argument.explicit === value.value ? "contrast" : "neutral",
        onPress: () => applyEdit(argument.target, value.value),
      }))))
    }
    const editor = editorFor(`argument:${argument.id}`, argument.explicit ?? "")
    nodes.push(ui.row({ gap: 4 }, [
      ui.field({
        editor,
        label: argument.name,
        placeholder: argument.format ?? "Value",
        onSubmit: () => applyEdit(argument.target, editor.Text()),
      }),
      ui.button({ text: "Set", size: "small", onPress: () => applyEdit(argument.target, editor.Text()) }),
    ]))
    return nodes
  }

  function argumentRow(argument, canEdit) {
    const heading = [
      ui.text(argument.name, { weight: "semibold" }),
      ui.badge({ text: argument.required ? "required" : "optional" }),
    ]
    if (argument.explicit !== undefined) {
      heading.push(ui.badge({ text: `in draft: ${argument.explicit}` }))
    } else if (argument.inDraft) {
      heading.push(ui.badge({ text: "in draft" }))
    }
    const children = [
      ui.row({ gap: 6 }, heading),
      ui.text(argument.description, { color: "text-weak" }),
    ]
    if (argument.format) children.push(ui.text(argument.format, { color: "text-weak" }))
    if (argument.effective) children.push(effectiveLine(argument.effective))
    if (argument.kind !== "release" && canEdit) children.push(...valueEditor(argument))
    return ui.col({ gap: 4, key: `argument-${argument.id}` }, children)
  }

  function releaseRow(param, canEdit) {
    const children = [
      ui.row({ gap: 6 }, [
        ui.text(`--release.${param.name}`, { weight: "semibold" }),
        ...(param.explicit !== undefined ? [ui.badge({ text: `in draft: ${param.explicit}` })] : []),
      ]),
      ui.text(
        param.effective !== undefined
          ? `Configured: ${param.effective}`
          : `Configured: unavailable — ${param.unavailableReason ?? ""}`,
        { color: "text-weak" },
      ),
    ]
    if (canEdit) {
      const editor = editorFor(`release:${param.name}`, param.explicit ?? "")
      const apply = () => applyEdit({ type: "release", name: param.name }, editor.Text())
      children.push(ui.row({ gap: 4 }, [
        ui.field({
          editor,
          label: `Value for release parameter ${param.name}`,
          placeholder: param.effective ?? "Value",
          onSubmit: apply,
        }),
        ui.button({ text: "Set", size: "small", onPress: apply }),
      ]))
    }
    return ui.col({ gap: 4, key: `release-${param.name}` }, children)
  }

  function newReleaseRow() {
    const nameEditor = editorFor("release-new:name", "")
    const valueEditorForNew = editorFor("release-new:value", "")
    const apply = () => applyEdit({ type: "release", name: nameEditor.Text().trim() }, valueEditorForNew.Text())
    return ui.col({ gap: 4, key: "release-new" }, [
      ui.row({ gap: 6 }, [ui.text("--release.<name>", { weight: "semibold" })]),
      ui.row({ gap: 4 }, [
        ui.field({ editor: nameEditor, label: "Release parameter name", placeholder: "kind" }),
        ui.field({ editor: valueEditorForNew, label: "Release parameter value", placeholder: "snapshot" }),
        ui.button({ text: "Set", size: "small", disabled: nameEditor.Text().trim() === "", onPress: apply }),
      ]),
    ])
  }

  function renderPanel() {
    const children = []
    if (!current || current.status === "loading") {
      children.push(ui.row({ gap: 6 }, [ui.loader({ size: 16 }), ui.text("Loading help…")]))
    } else if (current.status === "error") {
      children.push(ui.text(`Could not load help: ${current.reason}`, { role: "alert" }))
    } else {
      const view = current.view
      if (view.command) {
        children.push(ui.text(view.command.summary))
        children.push(ui.text(view.command.usage, { mono: true }))
        if (view.command.note) children.push(ui.text(view.command.note, { color: "text-weak" }))
      }
      if (view.restriction) {
        children.push(ui.text(view.restriction, { role: "alert" }))
      }
      if (Array.isArray(view.arguments) && view.arguments.length > 0) {
        children.push(ui.col({ gap: 6, role: "region", label: "Arguments and flags", key: "arguments" }, [
          ui.text("Arguments and flags", { role: "heading", weight: "semibold" }),
          ...view.arguments.map((argument) => argumentRow(argument, view.canEdit)),
        ]))
      }
      if (Array.isArray(view.commands) && view.commands.length > 0) {
        children.push(ui.col({ gap: 4, role: "region", label: "Commands", key: "commands" }, [
          ui.text("Commands", { role: "heading", weight: "semibold" }),
          ...view.commands.map((command) => ui.row({ gap: 6, key: `command-${command.name}` }, [
            ui.text(`/dev-rover ${command.name}`),
            ui.text(command.summary, { color: "text-weak" }),
          ])),
        ]))
      }
      if ((Array.isArray(view.releaseParams) && view.releaseParams.length > 0) || (view.command && view.command.name === "run")) {
        const releaseChildren = [
          ui.text("Release parameters", { role: "heading", weight: "semibold" }),
          ui.text(view.releaseNote, { color: "text-weak" }),
          ...view.releaseParams.map((param) => releaseRow(param, view.canEdit)),
        ]
        if (view.canEdit) releaseChildren.push(newReleaseRow())
        children.push(ui.col({ gap: 6, role: "region", label: "Release parameters", key: "release-params" }, releaseChildren))
      }
    }
    children.push(ui.text(statusText, { role: "status", key: "status" }))
    children.push(ui.text(FOOTER, { color: "text-weak", key: "footer" }))
    return ui.col({ gap: 8, key: "dev-rover-help" }, children)
  }

  return {
    show: () => helpPillView(Composer),
    textChanged: () => fire(),
    applyEdit,
    renderMenu(view, props) {
      const directory = props && typeof props.directory === "string" ? props.directory : Composer.Directory()
      const draft = Composer.Text()
      ensureView(directory, draft)
      const version = [
        signal ? signal.Version() : 0,
        current ? current.key : "",
        current ? current.status : "",
        statusText,
      ].join("|")
      return view.Memo("dev-rover-help", version, () => renderPanel())
    },
  }
}

module.exports = {
  createHelpWindow,
  FOOTER,
  RPC_ID,
  SHELL_REFUSAL,
  STATUS_UPDATED,
}
