import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Service } from "@opencode/client/service"
import { SessionWorker } from "../../../src/plugin/worker.ts"
import { Fixture, readTrace, SKILL_ID } from "../src/fixture.ts"
import { alive } from "../src/process.ts"
import { within } from "../src/turn.ts"
import { assertIsolated, catalogReady, companion, COMPANION, connect, descendants, registrationFile, scriptedConfig, startHost, type Api, type Host, type HostKind } from "./host.ts"
import { script, startModel } from "./model.ts"

/**
 * What the shared scenarios do not ask: inheritance, discovery, hooks, recursion and the life of a host.
 * A probe returns what it saw. It throws only when it could not look.
 */
export type Observed = Record<string, unknown>

export interface Probe {
  id: string
  title: string
  /** The hosts it says something about. */
  hosts: readonly HostKind[]
  run(kind: HostKind): Promise<Observed>
}

/** What the probes could not clean up, collected here so that it is reported and not swallowed. */
export const leftovers: string[] = []

const BOTH = ["embedded", "server"] as const
/** The package as installed: it needs `npm run build` in the repository root. */
const DEV_ROVER = path.resolve(import.meta.dirname, "../../..")
const allow = { action: "*", resource: "*", effect: "allow" } as const

interface Lab {
  fixture: Fixture
  model: Awaited<ReturnType<typeof startModel>>
  host: Host
  api: Api
  config: Record<string, unknown>
  /** Another host on the same home, after the first one ended. */
  restart(): Promise<Host>
  turn(sessionID: string, text: string, api?: Api): Promise<string>
}

async function lab<T>(kind: HostKind, options: { plugins?: string[]; mcp?: boolean; persistEvents?: boolean; overlay?: Record<string, unknown>; withoutKey?: boolean }, use: (lab: Lab) => Promise<T>): Promise<T> {
  const fixture = new Fixture()
  const model = await startModel()
  const hosts: Host[] = []
  const config = scriptedConfig(model, { plugins: options.plugins ?? [], mcp: options.mcp ? [fixture.mcpServer()] : [], withoutKey: options.withoutKey ?? false })
  const boot = async () => {
    const host = await startHost(kind, fixture.home, { config, persistEvents: options.persistEvents ?? false, ...(options.overlay ? { overlay: options.overlay } : {}) })
    hosts.push(host)
    return host
  }
  try {
    assertIsolated(fixture.project)
    const host = await boot()
    await catalogReady(host.api, fixture.project, { ...(options.withoutKey ? {} : { model: "scripted/main" }), skill: SKILL_ID })
    return await use({
      fixture, model, host, config, api: host.api, restart: boot,
      async turn(sessionID, text, api = host.api) {
        await api.session.prompt({ sessionID, text })
        await api.session.wait({ sessionID })
        return lastText(await api.session.context({ sessionID }))
      },
    })
  } finally {
    for (const host of hosts) {
      if (host.ended()) continue
      try {
        for (const name of (await host.stop()).outlived) leftovers.push(`${name} outlived its ${host.kind} host`)
      } catch (error) {
        leftovers.push(String(error))
        await host.crash()
      }
    }
    model.close()
    try {
      fixture.dispose()
    } catch (error) {
      leftovers.push(`the fixture could not be removed: ${(error as NodeJS.ErrnoException).code}`)
    }
  }
}

function lastText(messages: readonly unknown[]): string {
  const last = messages.findLast((message) => (message as { type: string }).type === "assistant") as { content: Array<{ type: string; text?: string }> } | undefined
  return last?.content.map((part) => part.text ?? "").join("") ?? ""
}

function toolStates(messages: readonly unknown[]): Array<{ tool: string; status: string; error?: string }> {
  return (messages as Array<{ content?: Array<{ type: string; name: string; state: { status: string; error?: { type: string } } }> }>)
    .flatMap((message) => message.content ?? [])
    .flatMap((part) => (part.type === "tool" ? [{ tool: part.name, status: part.state.status, ...(part.state.error ? { error: part.state.error.type } : {}) }] : []))
}

async function until(what: string, probe: () => boolean | Promise<boolean>, limitMs = 60_000): Promise<number> {
  const started = performance.now()
  while (!await probe()) {
    if (performance.now() - started > limitMs) throw new Error(`timed out waiting for ${what}`)
    await delay(50)
  }
  return Math.round(performance.now() - started)
}

function productionWorker(api: Api, mainSessionID: string, notice: (type: string) => void = () => {}, signal?: AbortSignal): SessionWorker {
  return new SessionWorker({ session: api.session, skill: api.skill } as never, { mainSessionID, notice: ({ type }) => notice(type), ...(signal ? { signal } : {}) })
}

const workerTurn = (role: string, id: string, directory: string) => ({
  role, model: "inherit", workspaces: [{ repo: "app", path: directory, branch: "task", baseSha: "" }],
  brief: { task: { id, title: "Totals", description: "" }, turn: 1, phase: "dev" },
}) as never

export const PROBES: readonly Probe[] = [
  {
    id: "startup",
    title: "Start and stop of an idle host",
    hosts: BOTH,
    run: (kind) => lab(kind, {}, async ({ host, fixture, restart }) => {
      const stopped = performance.now()
      await host.stop()
      const stopMs = Math.round(performance.now() - stopped)
      const again = await restart()
      const catalog = await catalogReady(again.api, fixture.project, { model: "scripted/main", skill: SKILL_ID })
      return { firstStartMs: host.startupMs, secondStartMs: again.startupMs, stopMs, catalogReadyMs: catalog.ms, catalogCompleteAtFirstRead: catalog.firstReadComplete }
    }),
  },
  {
    id: "inheritance",
    title: "Model and variant of a root, of a child and of a child created by a plugin",
    hosts: BOTH,
    run: (kind) => lab(kind, { plugins: [COMPANION] }, async ({ api, fixture, model, turn }) => {
      const location = { directory: fixture.project }
      const chosen = { providerID: "scripted", id: "other", variant: "high" }
      const parent = await api.session.create({ title: "parent", location, model: chosen })
      const sessions = {
        rootWithoutModel: (await api.session.create({ title: "root", location })).id,
        parent: parent.id,
        childByClient: (await api.session.create({ title: "child", parentID: parent.id })).id,
        childByClientExplicit: (await api.session.create({ title: "child", parentID: parent.id, model: chosen })).id,
        childByPlugin: (await companion(api, fixture.project)("child", { parentID: parent.id, directory: fixture.project, title: "child" })).id as string,
      }
      const seen: Observed = {}
      for (const [name, id] of Object.entries(sessions)) {
        await turn(id, "Report DONE.")
        const request = model.requests.findLast((candidate) => candidate.session === id)
        seen[name] = `${request?.model}#${request?.effort ?? "default"}`
      }
      return seen
    }),
  },
  {
    id: "production-worker",
    title: "The production SessionWorker, unmodified: with the client as its context, and inside a plugin",
    hosts: BOTH,
    run: (kind) => lab(kind, { plugins: [COMPANION] }, async ({ api, fixture, model }) => {
      const directory = fixture.worktree("task")
      const main = await api.session.create({ title: "main", location: { directory: fixture.project }, model: { providerID: "scripted", id: "other", variant: "high" } })
      const work = async (role: string, task: string, stopOnceStarted = false) => {
        const notices: string[] = []
        const cancel = new AbortController()
        const started = performance.now()
        const worker = productionWorker(api, main.id, (notice) => notices.push(notice), cancel.signal)
        const result = worker.run(workerTurn(role, task, directory))
        if (stopOnceStarted) {
          await until("the command", () => readTrace(directory, "heartbeat").length > 0)
          cancel.abort()
        }
        const report = await result
        const command = Number(readTrace(directory, "slow.pid"))
        return { report, notices, ...(stopOnceStarted ? { commandEnded: await within(until("its end", () => !alive(command)), 10_000), ms: Math.round(performance.now() - started) } : {}) }
      }
      const dev = await work("dev", "FIX-1")
      const [child] = (await api.session.list({ parentID: main.id })).data
      const request = model.requests.findLast((candidate) => candidate.session === child?.id)
      return {
        dev,
        inWorktree: child !== undefined && path.relative(directory, child.location.directory) === "",
        inherited: `${request?.model}#${request?.effort}`,
        briefInContext: request?.system.includes("FIX-1") === true || request?.prompt.includes("FIX-1") === true,
        withoutReport: await work("dev", "PROSE-1"),
        aborted: await work("dev", "SLOW-1", true),
        insidePlugin: (await companion(api, fixture.project)("work", { mainSessionID: main.id, turn: workerTurn("dev", "FIX-1", directory) })).report,
      }
    }),
  },
  {
    id: "discovery",
    title: "Global and project configuration, instructions and skills of a session",
    hosts: BOTH,
    run: (kind) => lab(kind, {}, async ({ api, fixture, model, turn }) => {
      const worktree = fixture.worktree("task")
      mkdirSync(path.join(worktree, ".opencode", "skills", "project-skill"), { recursive: true })
      writeFileSync(path.join(worktree, ".opencode", "skills", "project-skill", "SKILL.md"), "---\nname: project-skill\ndescription: Of the project.\n---\n\nbody\n")
      writeFileSync(path.join(worktree, ".opencode", "opencode.json"), JSON.stringify({ model: "scripted/other" }))
      writeFileSync(path.join(worktree, "AGENTS.md"), "PROJECT-INSTRUCTIONS\n")
      writeFileSync(path.join(fixture.home, ".config", "opencode", "AGENTS.md"), "GLOBAL-INSTRUCTIONS\n")
      await catalogReady(api, worktree, { skill: "project-skill" })
      const session = await api.session.create({ title: "discovery", location: { directory: worktree } })
      await turn(session.id, "Report DONE.")
      const request = model.requests.at(-1)!
      return {
        globalProvider: request.session === session.id,
        projectModelWins: request.model === "other",
        personalSkill: request.system.includes(SKILL_ID),
        projectSkill: request.system.includes("project-skill"),
        projectInstructions: request.system.includes("PROJECT-INSTRUCTIONS"),
        globalInstructions: request.system.includes("GLOBAL-INSTRUCTIONS"),
        tools: request.tools,
      }
    }),
  },
  {
    id: "unattended-permission",
    title: "A rule that asks, with nobody to answer",
    hosts: BOTH,
    async run(kind) {
      const permissions = [allow, { action: "shell", resource: "*", effect: "ask" as const }]
      const prompt = script({ tool: "shell", input: { command: "node --version" } })
      const without = await lab(kind, {}, async ({ api, fixture }) => {
        const session = await api.session.create({ title: "ask", location: { directory: fixture.project }, permissions })
        await api.session.prompt({ sessionID: session.id, text: prompt })
        const waiting = api.session.wait({ sessionID: session.id }).catch(() => {})
        const blocked = !await within(waiting, 5_000)
        const [request] = await api.permission.list({ sessionID: session.id })
        if (request) await api.permission.reply({ sessionID: session.id, requestID: request.id, decision: "reject", message: "unattended" })
        await waiting
        return { blockedWithoutAnswer: blocked, afterRejectionByClient: toolStates(await api.session.context({ sessionID: session.id })), outcome: (await api.session.get({ sessionID: session.id })).outcome }
      })
      const withHook = await lab(kind, { plugins: [COMPANION] }, async ({ api, fixture, turn }) => {
        await companion(api, fixture.project)("state", {})
        const session = await api.session.create({ title: "ask", location: { directory: fixture.project }, permissions })
        await companion(api, fixture.project)("unattended", { sessionID: session.id })
        await turn(session.id, prompt)
        return { tools: toolStates(await api.session.context({ sessionID: session.id })), denials: (await companion(api, fixture.project)("state", {})).denials }
      })
      return { client: without, evaluateHook: withHook }
    },
  },
  {
    id: "shell-hooks",
    title: "Check replay and worktree preparation before a shell call, with the production classes",
    hosts: BOTH,
    run: (kind) => lab(kind, { plugins: [COMPANION] }, async ({ api, fixture, turn }) => {
      const worktree = fixture.worktree("task")
      const rpc = companion(api, fixture.project)
      const runs = () => readTrace(worktree, "check.jsonl").split("\n").filter(Boolean).length
      const prepared = () => readTrace(worktree, "prepared").length
      const check = "node tools/check.mjs"
      const call = script({ tool: "shell", input: { command: check } })
      writeFileSync(path.join(worktree, "src", "price.mjs"), readFileSync(path.join(worktree, "src", "price.mjs"), "utf8").replace("sum - price", "sum + price"))
      const main = await api.session.create({ title: "main", location: { directory: fixture.project } })
      const child = await rpc("child", { parentID: main.id, directory: worktree, title: "worker" })
      const sessionID = child.id as string
      await companion(api, worktree)("state", {})
      const guard = { sessionID, worktree, mainWorktree: fixture.project, check, watch: ["package-lock.json"], prepare: `node -e "require('node:fs').appendFileSync('.fixture/prepared','x')"` }
      const unguarded = await api.session.create({ title: "unguarded", location: { directory: worktree } })
      await turn(unguarded.id, call)
      const beforeGuard = { runs: runs(), prepared: prepared() }
      await rpc("guard", guard)
      await turn(sessionID, call)
      const first = { runs: runs(), prepared: prepared() }
      const replayed = await turn(sessionID, call)
      const second = { runs: runs(), prepared: prepared() }
      appendFileSync(path.join(worktree, "README.md"), "changed\n")
      await turn(sessionID, call)
      const afterEdit = { runs: runs(), prepared: prepared() }
      writeFileSync(path.join(worktree, "package-lock.json"), "{}")
      await rpc("guard", { ...guard, prepare: "node -e \"process.exit(7)\"" })
      const failed = await turn(sessionID, script({ tool: "shell", input: { command: "node -e \"require('node:fs').writeFileSync('.fixture/must-not-run','')\"" } }))
      const { setups, replays, runtime } = await rpc("state", {})
      return {
        sessionWithoutGuard: beforeGuard, first, second, afterEdit,
        replayAnswered: replayed.includes("already passed on exactly the content"), replays,
        failedPreparationBlocks: failed.includes("the shell call was not executed") && !existsSync(path.join(worktree, ".fixture", "must-not-run")),
        pluginSetups: setups.length, pluginRuntime: runtime,
      }
    }),
  },
  {
    id: "module-state",
    title: "A module-level singleton of a plugin, seen from the instances of two directories",
    hosts: BOTH,
    async run(kind) {
      const seen: Observed = {}
      for (const [name, parent] of [["localPath", "plugins"], ["insideNodeModules", "node_modules"]] as const) {
        const root = mkdtempSync(path.join(tmpdir(), "module-state-"))
        const plugin = path.join(root, parent, "state-probe")
        mkdirSync(plugin, { recursive: true })
        writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ name: "state-probe", version: "1.0.0", type: "module", exports: { ".": "./index.js" } }))
        writeFileSync(path.join(plugin, "shared.js"), "export const seen = []\n")
        const method = "{ input: { type: 'object' }, output: { type: 'object' } }"
        writeFileSync(path.join(plugin, "index.js"), [
          "import { seen } from './shared.js'",
          `const contract = { id: 'spike-companion', methods: { state: ${method} }, events: {} }`,
          "export default { id: 'state-probe', async setup(ctx) {",
          "  seen.push(ctx.location.directory)",
          "  await ctx.rpc.register(contract, { state: async () => ({ instances: seen.length, pid: process.pid }) })",
          "} }",
        ].join("\n"))
        try {
          seen[name] = await lab(kind, { plugins: [plugin] }, async ({ api, fixture }) => {
            const first = await companion(api, fixture.project)("state", {})
            const second = await companion(api, fixture.worktree("task"))("state", {})
            return { sameProcess: first.pid === second.pid, setupsSeenByFirst: first.instances, setupsSeenBySecond: second.instances }
          })
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
      return seen
    },
  },
  {
    id: "recursion",
    title: "The user's dev-rover plugin inside a worker of the standalone runtime",
    hosts: BOTH,
    run: (kind) => lab(kind, { plugins: [DEV_ROVER] }, async ({ api, fixture, model, turn }) => {
      const location = { directory: fixture.project }
      const loaded = async () => (await api.plugin.list({ location })).data.some((plugin) => String(plugin.id) === "dev-rover")
      const loadedAfterMs = await until("the dev-rover plugin", loaded).catch(() => null)
      const tools = async (permissions: Array<{ action: string; resource: string; effect: "allow" | "deny" }>) => {
        const session = await api.session.create({ title: "worker", location, permissions })
        await turn(session.id, "Report DONE.")
        return model.requests.at(-1)!.tools.filter((tool) => tool.startsWith("dev_rover"))
      }
      return {
        loadedAfterMs,
        commands: (await api.command.list({ location })).data.map((command) => command.name).filter((name) => name.startsWith("dev-rover")),
        toolsOfAWorker: await tools([]),
        toolsWithDenyRules: await tools([{ action: "dev_rover_*", resource: "*", effect: "deny" }]),
      }
    }),
  },
  {
    id: "recursion-excluded",
    title: "Keeping the user's dev-rover plugin out from the configuration of the runtime",
    hosts: BOTH,
    run: (kind) => lab(kind, { plugins: [DEV_ROVER], overlay: { plugins: ["-dev-rover"] } }, async ({ api, fixture, model, turn }) => {
      const location = { directory: fixture.project }
      // Longer than the plugin takes to load in the `recursion` probe.
      await delay(20_000)
      const session = await api.session.create({ title: "worker", location })
      await turn(session.id, "Report DONE.")
      return {
        loaded: (await api.plugin.list({ location })).data.some((plugin) => String(plugin.id) === "dev-rover"),
        toolsOfAWorker: model.requests.at(-1)!.tools.filter((tool) => tool.startsWith("dev_rover")),
      }
    }),
  },
  {
    id: "navigation",
    title: "Children of a session, in its directory and in another worktree",
    hosts: BOTH,
    run: (kind) => lab(kind, { plugins: [COMPANION] }, async ({ api, fixture, model, turn }) => {
      const worktree = fixture.worktree("task")
      const main = await api.session.create({ title: "main", location: { directory: fixture.project } })
      const direct = await api.session.create({ title: "direct", parentID: main.id, location: { directory: worktree } })
      const moved = await companion(api, fixture.project)("child", { parentID: main.id, directory: worktree, title: "moved" })
      await turn(direct.id, "Report DONE.")
      await delay(1_000)
      const at = (directory: string) => (path.relative(worktree, directory) === "" ? "worktree" : path.relative(fixture.project, directory) === "" ? "project" : directory)
      return {
        directChild: { parentLinked: direct.parentID === main.id, at: at(direct.location.directory) },
        placedByPlugin: { parentLinked: moved.parentID === main.id, at: at(moved.directory as string) },
        listedUnderParent: (await api.session.list({ parentID: main.id })).data.map((session) => session.title).sort(),
        parentOf: (await api.session.get({ sessionID: direct.id })).parentID === main.id,
        // Nobody prompted the parent.
        modelRequestsOfParent: model.requests.filter((request) => request.session === main.id).length,
      }
    }),
  },
  {
    id: "client-exit",
    title: "The client goes away in the middle of a turn and another one connects",
    hosts: ["server"],
    run: (kind) => lab(kind, {}, async ({ api, fixture }) => {
      const session = await api.session.create({ title: "long", location: { directory: fixture.project } })
      const code = [
        `import { Service } from "@opencode/client/service"`,
        `import { OpenCode } from "@opencode/client"`,
        `const endpoint = await Service.discover({ file: ${JSON.stringify(registrationFile(fixture.home))} })`,
        `const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })`,
        `await client.session.prompt({ sessionID: ${JSON.stringify(session.id)}, text: ${JSON.stringify(script({ tool: "shell", input: { command: "node -e \"setTimeout(() => console.log('finished'), 4000)\"" } }))} })`,
      ].join("\n")
      const client = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", windowsHide: true })
      const active = Object.keys(await api.session.active()).includes(session.id)
      const endpoint = await Service.discover({ file: registrationFile(fixture.home) })
      const second = connect(endpoint!)
      await second.session.wait({ sessionID: session.id })
      return { firstClientExit: client.status, runningAfterItsExit: active, finishedForTheSecond: lastText(await second.session.context({ sessionID: session.id })).includes("finished") }
    }),
  },
  {
    id: "attach",
    title: "The client attached to a service that was already running for the user, with the dev-rover plugin of this repository in it",
    hosts: ["server"],
    run: (kind) => lab(kind, { plugins: [DEV_ROVER, COMPANION] }, async ({ api, fixture, host, model, turn }) => {
      const location = { directory: fixture.project }
      const worktree = fixture.worktree("task")
      const chosen = { providerID: "scripted", id: "other", variant: "high" }
      const asks = [allow, { action: "shell", resource: "*", effect: "ask" as const }]
      const shell = (command: string) => script({ tool: "shell", input: { command } })
      await until("the dev-rover plugin", async () => (await api.plugin.list({ location })).data.some((plugin) => String(plugin.id) === "dev-rover"))
      const user = await api.session.create({ title: "user", location, permissions: asks })
      await api.session.prompt({ sessionID: user.id, text: shell("node --version") })
      await until("the permission request", async () => (await api.permission.list({ sessionID: user.id })).length > 0)

      const file = registrationFile(fixture.home)
      // No version: with one, a mismatch would stop the service of the user.
      const endpoint = await Service.ensure({ file, command: [process.execPath, "-e", "process.exit(1)"] })
      const client = connect(endpoint)
      const main = await client.session.create({ title: "run", location, model: chosen })
      const report = await productionWorker(client, main.id).run(workerTurn("dev", "FIX-1", worktree))
      const [child] = (await client.session.list({ parentID: main.id })).data
      const request = model.requests.findLast((candidate) => candidate.session === child?.id)

      // The plugin knows a worker from the metadata of its session, whoever created it.
      const asWorker = async (role: string, command: string, permissions: Parameters<Api["session"]["create"]>[0] = {}) => {
        const session = await client.session.create({ title: role, location: { directory: worktree }, metadata: { devRover: { task: "FIX-1", role } }, permissions: asks, ...permissions })
        await turn(session.id, shell(command), client)
        return toolStates(await client.session.context({ sessionID: session.id }))
      }
      const guarded = await client.session.create({ title: "guarded", location: { directory: worktree } })
      const rpc = companion(client, fixture.project)
      const check = "node tools/check.mjs"
      writeFileSync(path.join(worktree, "src", "price.mjs"), readFileSync(path.join(worktree, "src", "price.mjs"), "utf8").replace("sum - price", "sum + price"))
      await companion(client, worktree)("state", {})
      await rpc("guard", { sessionID: guarded.id, worktree, mainWorktree: fixture.project, check, watch: ["package-lock.json"], prepare: `node -e "require('node:fs').appendFileSync('.fixture/prepared','x')"` })
      const answers = [await turn(guarded.id, shell(check), client), await turn(guarded.id, shell(check), client)]
      return {
        sameProcess: (JSON.parse(readFileSync(file, "utf8")) as { pid: number }).pid === host.pid,
        report,
        inherited: `${request?.model}#${request?.effort}`,
        devRoverToolsOfTheWorker: request?.tools.filter((tool) => tool.startsWith("dev_rover")),
        askOfAWorkerDenied: await asWorker("dev", "node --version"),
        reviewerMayNotRun: await asWorker("reviewer.code", "node --version"),
        reviewerMayReadGit: await asWorker("reviewer.code", "git status --short"),
        userRequestStillWaits: (await client.permission.list({ sessionID: user.id })).length,
        checkRunsForTwoCalls: readTrace(worktree, "check.jsonl").split("\n").filter(Boolean).length,
        secondCallReplayed: answers[1]!.includes("already passed on exactly the content"),
        preparations: readTrace(worktree, "prepared").length,
      }
    }),
  },
  ...(["stop", "crash", "interrupt", "settle"] as const).map((ending): Probe => ({
    id: `host-${ending}`,
    title: `${{ stop: "The host is stopped (on Windows the server is killed)", crash: "The host is killed", interrupt: "Every turn is interrupted and the host is stopped at once", settle: "Every turn is interrupted, awaited, and the host is stopped" }[ending]} in the middle of a turn, then started again`,
    hosts: BOTH,
    run: (kind) => lab(kind, { persistEvents: true }, async ({ api, fixture, host, model, restart, turn }) => {
      const location = { directory: fixture.project }
      const parent = await api.session.create({ title: "parent", location })
      const idle = await api.session.create({ title: "idle", parentID: parent.id })
      await turn(idle.id, "Remember this word for later: WORD-kept. Do not write it to a file. Report DONE.")
      const busy = await api.session.create({ title: "busy", parentID: parent.id })
      const pending = await api.session.create({ title: "asking", parentID: parent.id, permissions: [allow, { action: "shell", resource: "*", effect: "ask" }] })
      await api.session.prompt({ sessionID: pending.id, text: script({ tool: "shell", input: { command: "node --version" } }) })
      await until("the permission request", async () => (await api.permission.list({ sessionID: pending.id })).length > 0)
      await api.session.prompt({ sessionID: busy.id, text: script({ tool: "shell", input: { command: "node tools/slow.mjs" } }) })
      const beats = () => readTrace(fixture.project, "heartbeat").length
      await until("the command", () => beats() > 0)
      const command = Number(readTrace(fixture.project, "slow.pid"))
      // The parent last: the end of a child starts a turn there.
      for (const sessionID of ending === "interrupt" || ending === "settle" ? [busy.id, pending.id, parent.id] : []) {
        await api.session.interrupt({ sessionID, resume: false })
        if (ending === "settle") await api.session.wait({ sessionID })
      }
      const outlived = ending === "crash" ? await host.crash() : (await host.stop()).outlived
      if (alive(host.pid)) throw new Error("the host is still running")
      await delay(1_500)
      const commandSurvives = alive(command)
      const names = new Map([[busy.id, "busy"], [pending.id, "asking"], [parent.id, "parent"]])
      const requestsBefore = model.requests.length
      const calls = () => model.requests.slice(requestsBefore).map((request) => names.get(request.session as never) ?? "other")
      const second = await restart()
      await delay(8_000)
      const modelCalledBeforeAnyRequest = calls()
      await catalogReady(second.api, fixture.project, { model: "scripted/main", skill: SKILL_ID })
      await delay(6_000)
      const modelCalledAfterFirstUse = calls()
      const states = toolStates(await second.api.session.context({ sessionID: busy.id }))
      const events: string[] = []
      for await (const event of second.api.session.log({ sessionID: idle.id }) as AsyncIterable<{ type: string }>) events.push(event.type)
      return {
        commandSurvives,
        ...(outlived ? { outlived } : {}),
        busyAfterRestart: { outcome: (await second.api.session.get({ sessionID: busy.id })).outcome ?? null, active: Object.keys(await second.api.session.active()).includes(busy.id), tools: states },
        modelCalledBeforeAnyRequest,
        modelCalledAfterFirstUse,
        permissionRequestsLeft: (await second.api.permission.list({ sessionID: pending.id })).length,
        childrenListed: (await second.api.session.list({ parentID: parent.id })).data.length,
        idleSessionRemembers: (await turn(idle.id, "Report DONE and put in `summary` the word I asked you to remember.", second.api)).includes("WORD-kept"),
        durableEventsReplayed: events.filter((type) => type !== "log.synced").length,
      }
    }),
  })),
  {
    id: "second-host",
    title: "A host of the runtime next to the OpenCode the user is working with, on the same home",
    hosts: BOTH,
    async run(kind) {
      const seen: Observed = {}
      for (const [name, second] of [["sharedDatabase", {}], ["ownDatabase", { database: "runtime" }]] as const) {
        // The first host is the user's: always a server, with the key among its credentials and not in a file.
        seen[name] = await lab("server", { withoutKey: true }, async ({ api, fixture, model, turn, config }) => {
          await api.credential.create({ integrationID: "scripted", value: { type: "key", key: model.key } })
          const location = { directory: fixture.project }
          const user = await api.session.create({ title: "user", location })
          const authenticated = async (client: Api) => {
            const session = await client.session.create({ title: "check", location })
            const answered = (await turn(session.id, "Report DONE.", client)).includes("DONE")
            const failure = (await client.session.context({ sessionID: session.id }) as unknown as Array<{ error?: { type: string } }>).findLast((message) => message.error)
            return answered || (failure?.error?.type ?? "no answer")
          }
          const userAuthenticated = await authenticated(api)
          await api.session.prompt({ sessionID: user.id, text: script({ tool: "shell", input: { command: "node tools/slow.mjs" } }) })
          await until("the command", () => readTrace(fixture.project, "heartbeat").length > 0)
          const requests = model.requests.length
          const other = await startHost(kind, fixture.home, { config, second })
          try {
            await catalogReady(other.api, fixture.project, { model: "scripted/main" }).catch(() => {})
            await delay(6_000)
            const taken = model.requests.slice(requests).filter((request) => request.session === user.id).length
            const command = Number(readTrace(fixture.project, "slow.pid"))
            // While the first command runs, the first host has no reason to call the model again.
            const running = alive(command)
            return {
              userAuthenticated,
              userTurnTakenOverBySecondHost: running ? taken > 0 : "unknown: the command had ended",
              userCommandStillRuns: running,
              userTurnStillActive: Object.keys(await api.session.active()).includes(user.id),
              secondHostSeesUserSessions: (await other.api.session.list({})).data.some((session) => session.id === user.id),
              secondHostHasCredential: (await other.api.credential.list()).length > 0,
              secondHostAuthenticated: await authenticated(other.api),
              separateProcesses: other.pid !== Number(JSON.parse(readFileSync(registrationFile(fixture.home), "utf8")).pid),
            }
          } finally {
            leftovers.push(...(await other.stop()).outlived)
            await api.session.interrupt({ sessionID: user.id, resume: false })
          }
        })
      }
      return seen
    },
  },
  {
    id: "cleanup",
    title: "Processes and files left after the supported stop, with an MCP server connected",
    hosts: BOTH,
    run: (kind) => lab(kind, { mcp: true }, async ({ api, fixture, host, turn }) => {
      const session = await api.session.create({ title: "mcp", location: { directory: fixture.project } })
      const answer = await turn(session.id, "Call the tool `fixture_lookup` of the MCP server `fixture`, then report.")
      // The first shell call starts a terminal process next to the server.
      await turn(session.id, script({ tool: "shell", input: { command: "node --version" } }))
      const children = descendants(host.pid)
      const { outlived } = await host.stop()
      return {
        mcpAnswered: answer.includes(fixture.mcpToken),
        childrenWhileRunning: children.map((child) => child.name).sort(),
        outlivedByMoreThan2s: outlived,
        registrationLeft: existsSync(registrationFile(fixture.home)),
        discoverable: await Service.discover({ file: registrationFile(fixture.home) }) !== undefined,
      }
    }),
  },
  {
    id: "service-discovery",
    title: "Two clients that start the service together, a stale registration and a version that does not match",
    hosts: ["server"],
    run: (kind) => lab(kind, {}, async ({ fixture, host, restart }) => {
      const file = registrationFile(fixture.home)
      await host.crash()
      const stale = existsSync(file) && await Service.discover({ file }) === undefined
      const [left, right] = await Promise.all([restart(), restart()])
      const reused = await restart()
      const otherVersion = await Service.discover({ file, version: "0.0.0" })
      const replaced: unknown[] = []
      // A client of another version does not refuse: it stops the running service, sessions included.
      await within(Service.ensure({ file, version: "0.0.0", command: [process.execPath, "-e", "process.exit(1)"], onStart: (reason, previous) => replaced.push({ reason, previous }) }), 15_000)
      return {
        staleRegistrationIgnored: stale,
        simultaneousStartsShareOneProcess: left.pid === right.pid,
        laterStartReuses: reused.pid === left.pid,
        otherVersionDiscovered: otherVersion !== undefined,
        ensureWithOtherVersion: { announced: replaced, runningServiceStopped: !alive(left.pid) },
      }
    }),
  },
]
