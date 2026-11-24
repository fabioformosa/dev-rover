import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { RunStatusRpc } from "../../src/run-status-rpc.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { startFakeLlm } from "../support/fake-llm.ts"
import { git, gitFixture } from "../support/git.ts"
import { openTerminal, until } from "./terminal.ts"

const cli = process.env.OPENCODE_TUI_BIN ?? (process.platform === "win32"
  ? execFileSync("where.exe", ["opencode.exe"], { encoding: "utf8" }).split(/\r?\n/, 1)[0]!
  : "opencode")
assert.equal(execFileSync(cli, ["--version"], { encoding: "utf8" }).trim(), "opencode v2.3.2")
const fx = gitFixture("run-progress")
for (const name of ["service", "portal"]) {
  git(fx.root, "clone", "--bare", "--quiet", fx.origin, `${name}.git`)
  const repo = fx.clone(name)
  git(repo, "remote", "set-url", "origin", path.join(fx.root, `${name}.git`))
}
const gate = new Map<string, ReturnType<typeof Promise.withResolvers<number>>>()
const hits = new Map<string, number>()
const barriers = http.createServer(async (request, response) => {
  const name = request.url!.slice(1)
  hits.set(name, (hits.get(name) ?? 0) + 1)
  const held = gate.get(name)
  const code = await held?.promise ?? 200
  if (gate.get(name) === held) gate.delete(name)
  response.writeHead(code).end()
})
await new Promise<void>((resolve) => barriers.listen(0, "127.0.0.1", resolve))
const barrierUrl = `http://127.0.0.1:${(barriers.address() as AddressInfo).port}`
const hold = (name: string) => {
  const count = hits.get(name) ?? 0
  const barrier = Promise.withResolvers<number>()
  gate.set(name, barrier)
  return { reached: () => until(name, () => (hits.get(name) ?? 0) > count), release: (code = 200) => barrier.resolve(code) }
}
const go = { status: "DONE", summary: "fixture done", verdict: "GO", findings: [] }
let rework = ""
let blockFixer = ""
const llm = await startFakeLlm(async (request) => {
  for (const message of request.body.messages ?? []) {
    if (typeof message.content === "string" && message.content.includes("This is a dev-rover command reply.")) {
      return { text: JSON.parse(message.content.split("\n").at(-1)!).report }
    }
  }
  const role = JSON.parse(String(request.headers["x-fixture-worker"] ?? "{}"))
  if (role.role) await fetch(`${barrierUrl}/${role.task}-${role.role}-${role.turn}-model`)
  if (role.task === rework && role.role === "coordinator" && role.turn === 1) {
    return { text: JSON.stringify({ ...go, verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "Fixture rework" }] }) }
  }
  if (role.task === blockFixer && role.role === "check-fixer") {
    return { text: JSON.stringify({ status: "BLOCKED", summary: "Fixture cannot repair checks", blocker: "Fixture cannot repair checks" }) }
  }
  return { text: JSON.stringify(go) }
})

const config = path.join(fx.root, "config", "opencode")
const workspace = fileURLToPath(new URL("../../", import.meta.url))
for (const directory of [config, path.join(fx.project, ".dev-rover"), path.join(fx.root, "temp"), path.join(fx.root, "config", "dev-rover")]) {
  mkdirSync(directory, { recursive: true })
}
const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value))
const openCodeConfig = {
  snapshots: false, model: "fixture/fast",
  plugins: [pathToFileURL(workspace).href, new URL("./fixture/", import.meta.url).href],
  policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "fixture", effect: "allow" }],
}
write(path.join(config, "opencode.json"), openCodeConfig)
write(path.join(fx.root, "config", "dev-rover", "config.jsonc"), { drive_mode: { eco: "fixture/fast" } })
write(path.join(fx.project, ".dev-rover", "config.jsonc"), {
  tracker: { adapter: "script", options: { module: fileURLToPath(new URL("./fixture-tracker.ts", import.meta.url)) },
    states: Object.fromEntries(["draft", "ready", "in_progress", "in_review", "done", "blocked"].map((state) => [state, state])) },
  checks: [{ id: "fixture", run: `node -e "fetch('${barrierUrl}/checks').then(r=>process.exit(r.ok?0:1))"` }],
  vcs: { main_branch: "main" },
  policy: { reviewers: ["code"], human_review_point: "never" },
  repos: { catalog: { app: { path: "." }, service: { path: "../service" }, portal: { path: "../portal" } } },
})
const templates = loadTemplates({ "*": "builtin:work-item" }, { projectDir: fx.project, requireAcceptanceCriteria: true })
const tracker = new LocalMdTracker({ dir: path.join(fx.project, "tasks"), prefix: "DR", templates })
const planned = async (title: string, options: { parent?: string; route?: string } = {}) => {
  const description = "## Summary\n\nFixture.\n\n## Acceptance criteria\n\n- Fixture passes."
  const { id } = await tracker.create({ title, parent: options.parent, description: options.route ? `${description}\n\n## Route\n\n${options.route}` : description })
  await tracker.transition(id, "ready")
  await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
  return id
}
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OPENCODE/.test(key))),
  HOME: fx.root, USERPROFILE: fx.root, OPENCODE_TEST_HOME: fx.root, OPENCODE_CONFIG_DIR: config,
  XDG_CONFIG_HOME: path.join(fx.root, "config"), XDG_DATA_HOME: path.join(fx.root, "data"),
  XDG_CACHE_HOME: path.join(fx.root, "cache"), XDG_STATE_HOME: path.join(fx.root, "state"),
  TEMP: path.join(fx.root, "temp"), TMP: path.join(fx.root, "temp"), TMPDIR: path.join(fx.root, "temp"),
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  ROVER_FIXTURE_BARRIERS: barrierUrl, ROVER_FIXTURE_MODEL: llm.url, TERM: "xterm-256color",
  GIT_CONFIG_GLOBAL: path.join(fx.root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
}
const server = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "warn"], { cwd: fx.project, env })
let logs = ""
server.stdout.on("data", (data) => { logs += data })
server.stderr.on("data", (data) => { logs += data })
server.on("error", (error) => { logs += String(error) })
let terminal: ReturnType<typeof openTerminal> | undefined
const indicator = /Preparing DR-\d+…|Running DR-\d+…|Checks in progress|Fixing checks…|Preparing review \d+…|Review \d+ in progress|Coordinating review \d+…/
try {
  const baseUrl = await until("the isolated OpenCode server", () => logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], () => logs)
  const password = await until("the isolated server password", () => logs.match(/server password (\S+)/)?.[1])
  const client = OpenCode.make({ baseUrl, headers: Service.headers({ url: baseUrl, auth: { type: "basic", username: "opencode", password } }) })
  const location = { directory: fx.project }
  const plugins = await until("dev-rover plugin activation", async () => {
    const result = await client.plugin.list({ location })
    return result.data.some((plugin) => plugin.id === "dev-rover" && plugin.features.tui) ? result : undefined
  }, () => logs.replace(/server password \S+/g, "server password [redacted]"))
  assert.ok((await client.model.list({ location })).data.some((model) => model.providerID === "fixture"),
    JSON.stringify(plugins.data.filter(({ source }) => source.type !== "builtin")))
  assert.ok((await client.command.list({ location })).data.some((command) => command.name === "dev-rover"))
  const create = async (title: string) => (await client.session.create({ title, location, model: { providerID: "fixture", id: "fast" } })).id
  const owner = await create("Run indicator owner")
  const other = await create("Other fixture session")
  await client.session.prompt({ sessionID: other, text: "Unrelated fixture session" })
  const serverUrl = new URL(baseUrl)
  serverUrl.username = "opencode"
  serverUrl.password = password
  const attach = () => openTerminal(cli, ["--server", serverUrl.href, "--session", owner, fx.project], fx.project, env)
  let screen = terminal = attach()
  const snapshot = () => client.rpc(RunStatusRpc).snapshot({ sessionID: owner }, { location })
  const submit = (text: string) => screen.command(`/dev-rover ${text}`)
  const switchTo = async (title: string) => {
    screen.send("\x18l")
    await screen.waitFor("Search")
    const entry = await until(`session list entry ${title}`, () => {
      const lines = screen.screen().split("\n")
      const row = lines.findIndex((line, index) => index > 0 && line.trim().replace(/^● /, "") === title)
      return row < 0 ? undefined : { row, col: lines[row]!.indexOf(title) }
    }, screen.screen)
    screen.click(entry.row, entry.col)
    await screen.waitWithout(/Sessions for run-progress/)
  }
  const approval = async (task: string, decision: "once" | "reject") => {
    const request = await until(`launch permission for ${task}`, async () => (await client.permission.list({ sessionID: owner }))
      .find((item) => item.action === "dev-rover.run" && item.resources.includes(task)))
    await until("the native approval prompt", () => /allow once/i.test(screen.screen()), screen.screen)
    await screen.waitWithout(indicator)
    await client.permission.reply({ sessionID: owner, requestID: request.id, decision })
  }
  const settled = async (result: string) => {
    await until(result, async () => (await client.session.inbox.list({ sessionID: owner })).some((item) =>
      item.type === "synthetic" && item.payload.text.includes(result)) || (await client.session.context({ sessionID: owner }))
      .some((message) => ("text" in message && message.text.includes(result))
        || (message.type === "assistant" && message.content.some((part) => part.type === "text" && part.text.includes(result)))))
    await screen.waitWithout(indicator)
    assert.equal((await snapshot()).status, undefined)
  }

  await screen.waitFor("Run indicator owner")
  const refused = await planned("Refused fixture")
  const lookup = hold(`${refused}-lookup`)
  await submit(`run ${refused}`)
  await lookup.reached()
  await screen.waitFor(`Preparing ${refused}…`)
  await switchTo("Other fixture session")
  await screen.waitFor("Unrelated fixture session")
  await screen.waitWithout(indicator)
  assert.equal((await client.rpc(RunStatusRpc).snapshot({ sessionID: other }, { location })).status, undefined)
  await switchTo("Run indicator owner")
  await screen.waitFor(`Preparing ${refused}…`)
  lookup.release()
  await approval(refused, "reject")
  await settled("the launch was not confirmed")
  // The 2.3.2 TUI can leave the composer unfocused when a permission is rejected via the API.
  await screen.close()
  screen = terminal = attach()
  await screen.waitFor("the launch was not confirmed")

  const missing = hold("DR-999-lookup")
  await submit("run DR-999 --yes")
  await missing.reached()
  await screen.waitFor("Preparing DR-999…")
  missing.release()
  await settled("work item DR-999")
  await screen.waitFor("no work item DR-999")

  rework = await planned("Two review turns")
  const red = hold("checks")
  const fixer = hold(`${rework}-check-fixer-1`)
  await submit(`run ${rework}`)
  await approval(rework, "once")
  await red.reached()
  await screen.waitFor("Checks in progress")
  red.release(500)
  await fixer.reached()
  await screen.waitFor("Fixing checks…")
  let checks = hold("checks")
  fixer.release()
  for (const turn of [1, 2]) {
    const kickoff = hold(`${rework}-reviewer.code-${turn}`)
    const execution = hold(`${rework}-reviewer.code-${turn}-model`)
    await checks.reached()
    await screen.waitFor("Checks in progress")
    checks.release()
    await kickoff.reached()
    await screen.waitFor(`Preparing review ${turn}…`)
    assert.doesNotMatch(screen.screen(), /Review \d+ in progress/)
    kickoff.release()
    await execution.reached()
    await screen.waitFor(`Review ${turn} in progress`)
    if (turn === 1) checks = hold("checks")
    execution.release()
  }
  await settled(`${rework} is done`)

  const coordinated = await planned("Coordinator only")
  const coordinator = hold(`${coordinated}-coordinator-1`)
  const coordinating = hold(`${coordinated}-coordinator-1-model`)
  await submit(`run ${coordinated} --yes --reviewers=none`)
  await coordinator.reached()
  assert.ok(!(await client.permission.list({ sessionID: owner })).some((item) => item.action === "dev-rover.run"))
  await screen.waitFor("Preparing review 1…")
  coordinator.release()
  await coordinating.reached()
  await screen.waitFor("Coordinating review 1…")
  assert.doesNotMatch(screen.screen(), /Review \d+ in progress/)
  coordinating.release()
  await settled(`${coordinated} is done`)

  blockFixer = await planned("Unrecoverable check")
  const fails = hold("checks")
  await submit(`run ${blockFixer} --yes`)
  await fails.reached()
  await screen.waitFor("Checks in progress")
  fails.release(500)
  await settled("check-fixer is blocked")

  const interrupted = await planned("Stopped before review")
  const stoppedKickoff = hold(`${interrupted}-reviewer.code-1`)
  await submit(`run ${interrupted} --yes`)
  await stoppedKickoff.reached()
  await screen.waitFor("Preparing review 1…")
  await submit(`stop ${interrupted}`)
  await screen.waitWithout(indicator)
  stoppedKickoff.release()
  await settled(`${interrupted} stopped`)

  const { id: container } = await tracker.create({ type: "epic", title: "Fixture container", description: "## Summary\n\nFixture." })
  await planned("First fixture child", { parent: container })
  await planned("Second fixture child", { parent: container })
  const containerLookup = hold(`${container}-lookup`)
  const contained = hold("checks")
  await submit(`run ${container} --yes --parallel-work-items=2`)
  await containerLookup.reached()
  await screen.waitFor(`Preparing ${container}…`)
  containerLookup.release()
  await contained.reached()
  await screen.waitFor(`Running ${container}…`)
  assert.doesNotMatch(screen.screen(), /Checks in progress|Preparing review|Review \d+ in progress/)
  contained.release()
  await settled("2 of 2 work items done")

  const routed = await planned("Overlapping legs", { route: "1. app: first leg\n2. service (after 1): second leg\n3. portal (after 1): third leg" })
  const firstLeg = hold(`${routed}-coordinator-1-model`)
  await submit(`run ${routed} --yes --legs=nonstop --parallel-legs=2 --reviewers=none`)
  await firstLeg.reached()
  const overlapping = hold(`${routed}-coordinator-1-model`)
  const coordinatorRuns = hits.get(`${routed}-coordinator-1-model`)!
  firstLeg.release()
  await overlapping.reached()
  await until("both overlapping legs in coordination", () => (hits.get(`${routed}-coordinator-1-model`) ?? 0) === coordinatorRuns + 2)
  await screen.waitFor(`Running ${routed}…`)
  assert.doesNotMatch(screen.screen(), /Checks in progress|Preparing review|Coordinating review/)
  overlapping.release()
  await settled(`${routed} is done`)

  assert.doesNotMatch(JSON.stringify(await client.session.context({ sessionID: owner })), indicator)
  console.log("Run status verified in the OpenCode 2.3.2 TUI.")
} catch (error) {
  console.error(terminal?.screen(), logs.replace(/server password \S+/g, "server password [redacted]"))
  throw error
} finally {
  for (const barrier of gate.values()) barrier.resolve(200)
  await terminal?.close()
  const closed = new Promise<void>((resolve) => {
    if (server.exitCode !== null || server.signalCode !== null || !server.pid) return resolve()
    server.once("exit", () => resolve())
    server.kill()
  })
  barriers.closeAllConnections()
  await Promise.all([closed, new Promise<void>((resolve) => barriers.close(() => resolve())), llm.close()])
  rmSync(fx.root, { recursive: true, force: true, maxRetries: 5 })
}
