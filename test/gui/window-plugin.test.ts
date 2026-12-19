import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import Module, { createRequire } from "node:module"
import path from "node:path"
import { describe, it } from "node:test"

const root = path.resolve(import.meta.dirname, "../..")
const loadModule = createRequire(import.meta.url)
type ModuleLoader = { _load: (request: string, parent: unknown, isMain: boolean) => unknown }
const moduleLoader = Module as unknown as ModuleLoader

function createSignal() {
  const handlers: Array<(...args: unknown[]) => void> = []
  let version = 0
  return {
    Version: () => version,
    Fire(...args: unknown[]) {
      version++
      for (const handler of handlers) handler(...args)
    },
    Connect(callback: (...args: unknown[]) => void) {
      handlers.push(callback)
      return { Connected: true, Disconnect() { handlers.splice(handlers.indexOf(callback), 1) } }
    },
    Once(callback: (...args: unknown[]) => void) {
      const connection = this.Connect((...args: unknown[]) => {
        connection.Disconnect()
        callback(...args)
      })
      return connection
    },
    Wait: () => new Promise<void>(() => {}),
    get listeners() { return handlers.length },
  }
}

type Node = { kind: string; props: Record<string, unknown>; children: Node[] }

function createUi() {
  const make = (kind: string) => (props: Record<string, unknown>, children: Array<Node | string | number | null | undefined | false> = []): Node => ({
    kind,
    props: props ?? {},
    children: (children ?? []).filter((child): child is Node => typeof child === "object" && child !== null),
  })
  return {
    col: make("col"),
    row: make("row"),
    box: make("box"),
    frame: make("frame"),
    text: (content: string | number, props: Record<string, unknown> = {}): Node => ({ kind: "text", props: { ...props, content: String(content) }, children: [] }),
    button: (props: Record<string, unknown>): Node => ({ kind: "button", props: props ?? {}, children: [] }),
    badge: (props: Record<string, unknown>): Node => ({ kind: "badge", props: props ?? {}, children: [] }),
    loader: (props: Record<string, unknown> = {}): Node => ({ kind: "loader", props: props ?? {}, children: [] }),
    field: (props: Record<string, unknown>): Node => ({ kind: "field", props: props ?? {}, children: [] }),
    icon: (name: string, props: Record<string, unknown> = {}): Node => ({ kind: "icon", props: { ...props, name }, children: [] }),
    divider: (props: Record<string, unknown> = {}): Node => ({ kind: "divider", props: props ?? {}, children: [] }),
    spacer: (props: Record<string, unknown> = {}): Node => ({ kind: "spacer", props: props ?? {}, children: [] }),
    each: <T,>(items: T[], _key: unknown, _version: unknown, build: (item: T, index: number) => Node) => items.map(build),
  }
}

function createEditor(initial = "") {
  let text = initial
  const changed = createSignal()
  return {
    Text: () => text,
    SetText(next: string) {
      text = next
      changed.Fire(next)
    },
    Version: () => 0,
    Focus() {},
    Blur() {},
    SelectAll() {},
    Focused: () => false,
    Selection: () => ({ anchor: 0, focus: 0 }),
    SetSelection() {},
    SelectionUtf16: () => ({ anchor: 0, focus: 0 }),
    SetSelectionUtf16: () => false,
    Insert(next: string) { text += next },
    Undo() {},
    Redo() {},
    Changed: changed,
    Submitted: createSignal(),
    FocusChanged: createSignal(),
    KeyPressed: createSignal(),
  }
}

function createComposer(directory: string, initialText: string) {
  let text = initialText
  let active = true
  let quotable = true
  const textChanged = createSignal()
  return {
    Active: () => active,
    Quotable: () => quotable,
    Text: () => text,
    SetText(next: string) {
      text = next
      textChanged.Fire(next)
    },
    Directory: () => directory,
    TextChanged: textChanged,
    setActive(value: boolean) { active = value },
    setQuotable(value: boolean) { quotable = value },
  }
}

interface RpcCall { rpcId: string; method: string; input: unknown }

function createServer(respond: (call: { rpcId: string; method: string; input: unknown }) => Promise<unknown> | unknown) {
  const calls: RpcCall[] = []
  let requestAsyncCalls = 0
  return {
    calls,
    get requestAsyncCalls() { return requestAsyncCalls },
    async RpcAsync(rpcId: string, method: string, input: unknown) {
      calls.push({ rpcId, method, input })
      return await respond({ rpcId, method, input })
    },
    RequestAsync() {
      requestAsyncCalls++
      throw new Error("the window must not send HTTP requests")
    },
  }
}

function loadWindowPlugin(ui: ReturnType<typeof createUi>, server: ReturnType<typeof createServer>, directory = "/repo", draft = "/dev-rover plan 91") {
  let defineWindowSetup: ((ctx: unknown) => void) | undefined
  let defineWindowResult: unknown
  const plugin = {
    contract: "1.22",
    defineWindow(setup: (ctx: unknown) => void) {
      defineWindowSetup = setup
      defineWindowResult = { __opencodeBrand: "PluginHalf" }
      return defineWindowResult
    },
    defineApp() { throw new Error("dev-rover has no app half") },
  }
  const originalLoad = moduleLoader._load
  moduleLoader._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "@opencode/plugin") return plugin
    if (request === "@opencode/ui" || request === "@rune/ui") return ui
    return originalLoad.call(this, request, parent, isMain)
  }
  const guiDir = path.join(root, "gui") + path.sep
  for (const key of Object.keys(loadModule.cache)) {
    if (key.startsWith(guiDir)) delete loadModule.cache[key]
  }
  let exported: unknown
  try {
    exported = loadModule(path.join(root, "gui", "init.js"))
  } finally {
    moduleLoader._load = originalLoad
  }
  assert.equal(exported, defineWindowResult, "init.js exports the result of plugin.defineWindow")
  assert.ok(defineWindowSetup, "defineWindow received a setup function")

  const composer = createComposer(directory, draft)
  let pillSpec: { id: string; order?: number; show: () => unknown; renderMenu: (view: unknown, props: unknown) => Node } | undefined
  let refreshCount = 0
  const editors: ReturnType<typeof createEditor>[] = []
  const signals: ReturnType<typeof createSignal>[] = []
  const composerService = composer
  const ctx = {
    id: "dev-rover",
    half: "window",
    contract: "1.22",
    options: {},
    services: { Composer: composerService, Server: server },
    GetService(name: string) {
      if (name === "Composer") return composerService
      if (name === "Server") return server
      throw new Error(`unexpected service ${name}`)
    },
    CreateSignal() {
      const signal = createSignal()
      signals.push(signal)
      return signal
    },
    CreateEditor(initial?: string) {
      const editor = createEditor(initial ?? "")
      editors.push(editor)
      return editor
    },
    AddComposerPill(spec: typeof pillSpec) {
      pillSpec = spec
      return { Refresh() { refreshCount++ }, Withdraw() {} }
    },
  }
  defineWindowSetup(ctx)
  assert.ok(pillSpec)
  const memoCalls: Array<{ key: string; version: unknown }> = []
  const view = {
    dark: false,
    reducedMotion: false,
    Memo(key: string, version: unknown, build: () => Node) {
      memoCalls.push({ key, version })
      return build()
    },
    Handler(callback: unknown) { return callback },
  }
  return {
    composer,
    server,
    pill: pillSpec,
    editors,
    signals,
    view,
    memoCalls,
    editorsCreated: editors,
    refreshCount: () => refreshCount,
    renderMenu: () => pillSpec!.renderMenu(view, { sessionId: "ses_1", directory }),
  }
}

function walk(node: Node | null | undefined, out: Node[] = []): Node[] {
  if (!node) return out
  out.push(node)
  for (const child of node.children) walk(child, out)
  return out
}

function textOf(node: Node): string[] {
  return walk(node).filter((item) => item.kind === "text" || item.kind === "badge").map((item) => String(item.props.content ?? item.props.text ?? ""))
}

function allText(node: Node): string {
  return textOf(node).join("\n")
}

function findButtons(node: Node, label?: string): Node[] {
  return walk(node).filter((item) => item.kind === "button" && (label === undefined || item.props.text === label))
}

function findField(node: Node, label: string): Node | undefined {
  return walk(node).find((item) => item.kind === "field" && item.props.label === label)
}

function buttonBesideField(node: Node, label: string): Node {
  for (const item of walk(node)) {
    if (item.kind !== "row") continue
    const field = item.children.find((child) => child.kind === "field" && child.props.label === label)
    if (!field) continue
    const button = item.children.find((child) => child.kind === "button" && child.props.text === "Set")
    if (button) return button
  }
  throw new Error(`no Set button beside field ${label}`)
}

async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const RUN_VIEW = {
  shown: true,
  canEdit: true,
  command: {
    name: "run",
    usage: "/dev-rover run <TASK-ID> [flags]",
    summary: "Run a planned work item.",
    note: "Uses the configured drive mode.",
  },
  arguments: [
    {
      id: "positional-0", type: "positional", name: "<TASK-ID>", description: "The work item to run.", required: true,
      kind: "text", inDraft: true, explicit: "91", target: { type: "positional", slot: 0 },
    },
    {
      id: "flag---drive-mode", type: "flag", name: "--drive-mode", description: "Drive mode.", required: false,
      kind: "string", values: [
        { value: "eco", description: "Economical." },
        { value: "cruise", description: "Balanced." },
      ],
      inDraft: true, explicit: "eco",
      effective: { available: true, value: "cruise", source: ".dev-rover/config.jsonc" },
      target: { type: "flag", name: "--drive-mode" },
    },
    {
      id: "flag---reviewers", type: "flag", name: "--reviewers", description: "Reviewers.", required: false,
      kind: "list", format: "Comma-separated logins", inDraft: false,
      effective: { available: false, reason: "No value for this key is present in the current configuration." },
      target: { type: "flag", name: "--reviewers" },
    },
    {
      id: "flag---yes", type: "flag", name: "--yes", description: "Skip launch confirmation.", required: false,
      kind: "boolean", inDraft: false, explicit: undefined, target: { type: "flag", name: "--yes" },
    },
  ],
  releaseNote: "Release parameter names are supplied by the release logic, not by a fixed list.",
  releaseParams: [{ name: "kind", explicit: "release", effective: "snapshot" }],
}

describe("Psychoscript Desktop help pill", () => {
  it("shows the pill only in prompt mode with an active composer and a /dev-rover command", () => {
    const ui = createUi()
    const server = createServer(() => ({ ok: true, status: 200, json: { output: RUN_VIEW } }))
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91")
    assert.equal(loaded.pill.id, "dev-rover-help")
    assert.equal(loaded.pill.order, 10)
    assert.deepEqual(loaded.pill.show(), { label: "dev-rover help", icon: "help", title: "Help for /dev-rover run" })

    loaded.composer.SetText("/dev-rover")
    assert.deepEqual(loaded.pill.show(), { label: "dev-rover help", icon: "help", title: "Help for /dev-rover" })

    loaded.composer.SetText("write a README section")
    assert.equal(loaded.pill.show(), undefined)
    loaded.composer.SetText("/dev-roverish is not a command")
    assert.equal(loaded.pill.show(), undefined)

    loaded.composer.SetText("/dev-rover plan 91")
    loaded.composer.setActive(false)
    assert.equal(loaded.pill.show(), undefined, "no composer on the current screen hides the pill")
    loaded.composer.setActive(true)

    loaded.composer.setQuotable(false)
    assert.equal(loaded.pill.show(), undefined, "shell-mode drafts hide the pill")
    loaded.composer.setQuotable(true)
    assert.equal((loaded.pill.show() as { title?: string } | undefined)?.title, "Help for /dev-rover plan")

    const before = loaded.refreshCount()
    loaded.composer.SetText("/dev-rover status")
    assert.equal(loaded.refreshCount(), before + 1, "Composer.TextChanged refreshes the pill")
    assert.ok(loaded.signals.some((signal) => signal.Version() > 0), "the plugin signal fired on the text change")
  })

  it("fetches view through Server.RpcAsync with directory and draft, shows loading then renders the full content", async () => {
    const deferred = Promise.withResolvers<unknown>()
    const ui = createUi()
    const server = createServer((call) => call.method === "view" ? deferred.promise : { ok: true, status: 200, json: { output: { ok: true, text: "" } } })
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91 --drive-mode eco")

    const loading = loaded.renderMenu()
    assert.match(allText(loading), /Loading help…/)
    assert.match(allText(loading), /Help never sends the command\. You stay in control\./)
    await settle()
    assert.deepEqual(server.calls[0], { rpcId: "dev-rover.help", method: "view", input: { directory: "/repo", draft: "/dev-rover run 91 --drive-mode eco" } })
    assert.equal(loaded.memoCalls.at(-1)?.key, "dev-rover-help")

    deferred.resolve({ ok: true, status: 200, json: { output: RUN_VIEW } })
    await settle()
    const rendered = loaded.renderMenu()
    const text = allText(rendered)
    assert.match(text, /Run a planned work item\./)
    assert.match(text, /\/dev-rover run <TASK-ID> \[flags\]/)
    assert.match(text, /Uses the configured drive mode\./)
    assert.match(text, /Arguments and flags/)
    assert.match(text, /in draft: 91/)
    assert.match(text, /in draft: eco/)
    assert.match(text, /required/)
    assert.match(text, /optional/)
    assert.match(text, /Balanced\./)
    assert.match(text, /Configured: cruise \(from \.dev-rover\/config\.jsonc\)/)
    assert.match(text, /Configured: unavailable — No value for this key is present in the current configuration\./)
    assert.match(text, /Comma-separated logins/)
    assert.match(text, /Release parameters/)
    assert.match(text, /--release\.kind/)
    assert.match(text, /in draft: release/)
    assert.match(text, /Configured: snapshot/)
    assert.match(text, /Help never sends the command\. You stay in control\./)
    assert.equal(server.requestAsyncCalls, 0, "no HTTP request was attempted")
    assert.equal(server.calls.every((call) => call.rpcId === "dev-rover.help"), true)
    assert.ok(loaded.memoCalls.length >= 2)
    assert.notEqual(loaded.memoCalls.at(-1)?.version, loaded.memoCalls[0]?.version, "the memo version changed with the signal/state")
  })

  it("renders the commands list and keeps unsafe drafts readable without edit controls", async () => {
    const ui = createUi()
    const unsafeView = {
      shown: true,
      canEdit: false,
      restriction: "The draft contains an @mention. Editing could lose the mention's identity, so help will not change it.",
      commands: [
        { name: "plan", summary: "Refine a work item." },
        { name: "run", summary: "Run it." },
      ],
      arguments: [],
      releaseNote: "Release parameter names are supplied by the release logic, not by a fixed list.",
      releaseParams: [],
    }
    const server = createServer(() => ({ ok: true, status: 200, json: { output: unsafeView } }))
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91 @src/export.ts --drive-mode eco")

    const rendered = loaded.renderMenu()
    await settle()
    const tree = loaded.renderMenu()
    const text = allText(tree)
    assert.match(text, /@mention/)
    assert.match(text, /\/dev-rover plan/)
    assert.match(text, /Refine a work item\./)
    assert.equal(findButtons(tree).length, 0, "an unsafe draft offers no editing buttons")
    assert.equal(walk(tree).filter((item) => item.kind === "field").length, 0, "an unsafe draft offers no fields")
    assert.ok(rendered)
  })

  it("edits a finite flag through edit RPC and Composer.SetText with the status, never sending", async () => {
    const ui = createUi()
    const server = createServer((call) => {
      if (call.method === "view") return { ok: true, status: 200, json: { output: RUN_VIEW } }
      return { ok: true, status: 200, json: { output: { ok: true, text: "/dev-rover run 91 --drive-mode cruise" } } }
    })
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91 --drive-mode eco")
    loaded.renderMenu()
    await settle()
    const tree = loaded.renderMenu()

    const cruise = findButtons(tree, "cruise")[0]!
    assert.equal(cruise.props.variant, "neutral")
    await (cruise.props.onPress as () => Promise<void>)()
    assert.deepEqual(server.calls.at(-1), {
      rpcId: "dev-rover.help",
      method: "edit",
      input: { draft: "/dev-rover run 91 --drive-mode eco", target: { type: "flag", name: "--drive-mode" }, value: "cruise" },
    })
    assert.equal(loaded.composer.Text(), "/dev-rover run 91 --drive-mode cruise")
    const after = loaded.renderMenu()
    assert.match(allText(after), /Draft updated\. Nothing was sent\./)
    assert.equal(server.requestAsyncCalls, 0)
    assert.equal(findButtons(after, "Send").length, 0, "there is no send control")
    await settle()
    assert.deepEqual(server.calls.at(-1)?.method, "view", "the window refreshed the view for the changed draft")
    assert.equal((server.calls.at(-1)?.input as { draft: string }).draft, "/dev-rover run 91 --drive-mode cruise")
  })

  it("shows a refusal reason and leaves the draft unchanged when edit does not succeed", async () => {
    const ui = createUi()
    const server = createServer((call) => {
      if (call.method === "view") return { ok: true, status: 200, json: { output: RUN_VIEW } }
      return { ok: true, status: 200, json: { output: { ok: false, reason: "That change would make the command invalid." } } }
    })
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91 --drive-mode eco")
    loaded.renderMenu()
    await settle()
    const tree = loaded.renderMenu()
    await (findButtons(tree, "eco")[0]!.props.onPress as () => Promise<void>)()
    assert.equal(loaded.composer.Text(), "/dev-rover run 91 --drive-mode eco", "the draft is unchanged")
    assert.match(allText(loaded.renderMenu()), /That change would make the command invalid\./)
  })

  it("edits free text through ctx.CreateEditor + ui.field with its Set button", async () => {
    const ui = createUi()
    const server = createServer((call) => {
      if (call.method === "view") return { ok: true, status: 200, json: { output: RUN_VIEW } }
      return { ok: true, status: 200, json: { output: { ok: true, text: "/dev-rover run 91 --reviewers code,test" } } }
    })
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91")
    loaded.renderMenu()
    await settle()
    const tree = loaded.renderMenu()
    const field = findField(tree, "--reviewers")
    assert.ok(field, "the free-text flag has a ui.field")
    assert.equal(field.props.placeholder, "Comma-separated logins")
    const editor = field.props.editor as ReturnType<typeof createEditor>
    assert.ok(loaded.editors.includes(editor))
    editor.SetText("code,test")
    await (buttonBesideField(tree, "--reviewers").props.onPress as () => Promise<void>)()
    assert.deepEqual(server.calls.at(-1), {
      rpcId: "dev-rover.help",
      method: "edit",
      input: { draft: "/dev-rover run 91", target: { type: "flag", name: "--reviewers" }, value: "code,test" },
    })
    assert.equal(loaded.composer.Text(), "/dev-rover run 91 --reviewers code,test")
  })

  it("adds a boolean flag and edits release parameters and a new release parameter", async () => {
    const ui = createUi()
    const server = createServer((call) => {
      if (call.method === "view") return { ok: true, status: 200, json: { output: RUN_VIEW } }
      return { ok: true, status: 200, json: { output: { ok: true, text: `/edited:${(call.input as { draft: string }).draft}` } } }
    })
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91")
    loaded.renderMenu()
    await settle()
    let tree = loaded.renderMenu()

    await (findButtons(tree, "Add --yes")[0]!.props.onPress as () => Promise<void>)()
    assert.deepEqual(server.calls.at(-1), {
      rpcId: "dev-rover.help", method: "edit",
      input: { draft: "/dev-rover run 91", target: { type: "flag", name: "--yes" }, value: "" },
    })

    // The composer changed through SetText; let the view refresh for the new draft.
    await settle()
    loaded.composer.SetText("/dev-rover run 91")
    loaded.renderMenu()
    await settle()
    tree = loaded.renderMenu()

    const releaseField = findField(tree, "Value for release parameter kind")
    assert.ok(releaseField)
    ;(releaseField.props.editor as ReturnType<typeof createEditor>).SetText("release-2")
    await (buttonBesideField(tree, "Value for release parameter kind").props.onPress as () => Promise<void>)()
    assert.deepEqual(server.calls.at(-1), {
      rpcId: "dev-rover.help", method: "edit",
      input: { draft: "/dev-rover run 91", target: { type: "release", name: "kind" }, value: "release-2" },
    })

    loaded.renderMenu()
    await settle()
    tree = loaded.renderMenu()
    const nameField = findField(tree, "Release parameter name")
    const valueField = findField(tree, "Release parameter value")
    assert.ok(nameField && valueField)
    ;(nameField.props.editor as ReturnType<typeof createEditor>).SetText("channel")
    ;(valueField.props.editor as ReturnType<typeof createEditor>).SetText("beta")
    tree = loaded.renderMenu()
    const newRow = walk(tree).find((item) => item.props.key === "release-new")
    assert.ok(newRow)
    const set = findButtons(newRow, "Set")[0]!
    assert.equal(set.props.disabled, false)
    const beforeNewReleaseEdit = loaded.composer.Text()
    await (set.props.onPress as () => Promise<void>)()
    assert.deepEqual(server.calls.at(-1), {
      rpcId: "dev-rover.help", method: "edit",
      input: { draft: beforeNewReleaseEdit, target: { type: "release", name: "channel" }, value: "beta" },
    })
  })

  it("offers release-parameter rows only for run, not for plan", async () => {
    const ui = createUi()
    const planView = {
      shown: true, canEdit: true,
      command: { name: "plan", usage: "/dev-rover plan <TASK-ID>", summary: "Refine a work item." },
      arguments: [], releaseNote: "Release parameter names are supplied by the release logic, not by a fixed list.",
      releaseParams: [],
    }
    const server = createServer(() => ({ ok: true, status: 200, json: { output: planView } }))
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover plan 91")
    loaded.renderMenu()
    await settle()
    const plan = loaded.renderMenu()
    assert.doesNotMatch(allText(plan), /Release parameters/)
    assert.equal(walk(plan).some((item) => item.props.key === "release-new"), false)
  })

  it("shows an error state when the view RPC fails, and refuses edits when the composer is shell mode", async () => {
    const ui = createUi()
    const server = createServer(() => ({ ok: false, status: 500, text: "the server failed" }))
    const loaded = loadWindowPlugin(ui, server, "/repo", "/dev-rover run 91")
    loaded.renderMenu()
    await settle()
    const tree = loaded.renderMenu()
    assert.match(allText(tree), /Could not load help: the server failed/)
    assert.match(allText(tree), /Help never sends the command\. You stay in control\./)

    const server2 = createServer((call) => call.method === "view"
      ? { ok: true, status: 200, json: { output: RUN_VIEW } }
      : { ok: true, status: 200, json: { output: { ok: true, text: "/changed" } } })
    const loaded2 = loadWindowPlugin(ui, server2, "/repo", "/dev-rover run 91")
    loaded2.renderMenu()
    await settle()
    const render = loaded2.renderMenu()
    loaded2.composer.setQuotable(false)
    const beforeDraft = loaded2.composer.Text()
    await (findButtons(render, "cruise")[0]!.props.onPress as () => Promise<void>)()
    assert.equal(loaded2.composer.Text(), beforeDraft)
    assert.equal(server2.calls.filter((call) => call.method === "edit").length, 0, "shell mode refuses before calling edit")
    assert.match(allText(loaded2.renderMenu()), /prompt-mode drafts only/)
  })

  it("unwraps the output envelope of the RPC body for view and edit, refusing a raw result without it", async () => {
    const ui = createUi()
    const rawView = createServer((call) => call.method === "view"
      ? { ok: true, status: 200, json: RUN_VIEW }
      : { ok: true, status: 200, json: { ok: true, text: "/changed" } })
    const loadedRaw = loadWindowPlugin(ui, rawView, "/repo", "/dev-rover run 91")
    loadedRaw.renderMenu()
    await settle()
    const rawTree = loadedRaw.renderMenu()
    assert.match(allText(rawTree), /Could not load help/)
    assert.equal(findButtons(rawTree).length, 0, "a raw view body offers no editing controls")

    const rawEdit = createServer((call) => call.method === "view"
      ? { ok: true, status: 200, json: { output: RUN_VIEW } }
      : { ok: true, status: 200, json: { ok: true, text: "/changed" } })
    const loadedEdit = loadWindowPlugin(ui, rawEdit, "/repo", "/dev-rover run 91")
    loadedEdit.renderMenu()
    await settle()
    const before = loadedEdit.composer.Text()
    await (findButtons(loadedEdit.renderMenu(), "cruise")[0]!.props.onPress as () => Promise<void>)()
    assert.equal(loadedEdit.composer.Text(), before, "a raw edit body leaves the draft unchanged")
    assert.match(allText(loadedEdit.renderMenu()), /the help RPC returned an invalid result/)
  })

  it("contains no send action or external network API in any window module", () => {
    const guiDir = path.join(root, "gui")
    for (const file of readdirSync(guiDir).filter((name) => name.endsWith(".js"))) {
      const source = readFileSync(path.join(guiDir, file), "utf8")
      assert.doesNotMatch(source, /\bfetch\s*\(/, `${file} must not call fetch`)
      assert.doesNotMatch(source, /\bXMLHttpRequest\b/, `${file} must not use XMLHttpRequest`)
      assert.doesNotMatch(source, /\bWebSocket\b/, `${file} must not use WebSocket`)
      assert.doesNotMatch(source, /\bRequestAsync\b/, `${file} must not call RequestAsync`)
      assert.doesNotMatch(source, /GetService\(\s*["']Http["']\s*\)|services\.Http\b/, `${file} must not use the Http service`)
    }
    const init = readFileSync(path.join(guiDir, "init.js"), "utf8")
    assert.match(init, /plugin\.defineWindow\(/)
    assert.match(init, /ctx\.AddComposerPill\(/)
    assert.match(init, /Server\.RpcAsync|createHelpWindow/)
    assert.doesNotMatch(init, /\.submit\b|Composer\.Send\b/i)
  })
})
