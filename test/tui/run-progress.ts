import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { RunStatusRpc, type RunStatusSnapshot } from "../../src/run-status-rpc.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { startFakeLlm } from "../support/fake-llm.ts"
import { gitFixture } from "../support/git.ts"
import { cleanupStack, fixtureEnvironment, listenLocal, stopServerProcess } from "./fixture-lifecycle.ts"
import { openTerminal, until } from "./terminal.ts"

const cli = process.env.OPENCODE_TUI_BIN ?? (process.platform === "win32"
  ? execFileSync("where.exe", ["opencode.exe"], { encoding: "utf8" }).split(/\r?\n/, 1)[0]!
  : "opencode")
assert.equal(execFileSync(cli, ["--version"], { encoding: "utf8" }).trim(), "opencode v2.3.2")
const cleanup = cleanupStack()
let logs = ""
let terminal: ReturnType<typeof openTerminal> | undefined
let failed = false
try {
  await runFixture()
} catch (error) {
  failed = true
  console.error(terminal?.screen(), logs.replace(/server password \S+/g, "server password [redacted]"))
  throw error
} finally {
  try {
    await cleanup.close()
  } catch (error) {
    if (!failed) throw error
    console.error(error)
  }
}

async function setupFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "dev-rover-tui-"))
  cleanup.add("fixture directory", () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const gitEnv = fixtureEnvironment(root)
  mkdirSync(gitEnv.GIT_TEMPLATE_DIR!)
  const fx = gitFixture("run-progress", { root, env: gitEnv })
  for (const name of ["service", "portal"]) {
    fx.git(fx.root, "clone", "--bare", "--quiet", fx.origin, `${name}.git`)
    const repo = fx.clone(name)
    fx.git(repo, "remote", "set-url", "origin", path.join(fx.root, `${name}.git`))
  }
  const script = (name: string) => fileURLToPath(new URL(name, import.meta.url)).replaceAll("\\", "/")
  writeFileSync(path.join(fx.project, ".gitattributes"), "integrity.txt diff=fixture\n")
  writeFileSync(path.join(fx.project, "integrity.txt"), "baseline\n")
  fx.git(fx.project, "add", ".gitattributes", "integrity.txt")
  fx.git(fx.project, "commit", "--quiet", "-m", "Add integrity scan fixture")
  fx.git(fx.project, "push", "--quiet", "origin", "HEAD:main")
  // `--no-ext-diff` still allows a textconv driver on `git diff`, unlike `git add` or the check itself.
  fx.git(fx.project, "config", "diff.fixture.textconv", `node "${script("./fixture-textconv.mjs")}"`)

  const gate = new Map<string, { at: number; barrier: ReturnType<typeof Promise.withResolvers<number>> }>()
  const hits = new Map<string, number>()
  const barriers = http.createServer(async (request, response) => {
    const name = request.url!.slice(1)
    const hit = (hits.get(name) ?? 0) + 1
    hits.set(name, hit)
    const held = gate.get(name)
    const code = held && hit >= held.at ? await held.barrier.promise : 200
    if (held && hit >= held.at && gate.get(name) === held) gate.delete(name)
    response.writeHead(code).end()
  })
  cleanup.add("barrier service", () => new Promise<void>((resolve) => {
    for (const { barrier } of gate.values()) barrier.resolve(200)
    barriers.close(() => resolve())
    barriers.closeAllConnections()
  }))
  await listenLocal(barriers)
  const barrierUrl = `http://127.0.0.1:${(barriers.address() as AddressInfo).port}`
  const hold = (name: string, after = 0) => {
    const at = (hits.get(name) ?? 0) + after + 1
    const barrier = Promise.withResolvers<number>()
    gate.set(name, { at, barrier })
    return { reached: () => until(name, () => (hits.get(name) ?? 0) >= at), release: (code = 200) => barrier.resolve(code) }
  }
  const go = { status: "DONE", summary: "fixture done", verdict: "GO", findings: [] }
  const behavior = { rework: "", blockFixer: "" }
  const llm = await startFakeLlm((request) => {
    for (const message of request.body.messages ?? []) {
      if (typeof message.content === "string" && message.content.includes("This is a dev-rover command reply.")) {
        return { text: JSON.parse(message.content.split("\n").at(-1)!).report }
      }
    }
    const role = JSON.parse(String(request.headers["x-fixture-worker"] ?? "{}"))
    const finishAfter = role.role ? () => fetch(`${barrierUrl}/${role.task}-${role.role}-${role.turn}-model`).catch(() => undefined) : undefined
    if (role.task === behavior.rework && role.role === "coordinator" && role.turn === 1) {
      return { text: JSON.stringify({ ...go, verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "Fixture rework" }] }), finishAfter }
    }
    if (role.task === behavior.blockFixer && role.role === "check-fixer") {
      return { text: JSON.stringify({ status: "BLOCKED", summary: "Fixture cannot repair checks", blocker: "Fixture cannot repair checks" }), finishAfter }
    }
    return { text: JSON.stringify(go), finishAfter }
  })
  cleanup.add("fake model", llm.close)

  const config = path.join(fx.root, "config", "opencode")
  const workspace = fileURLToPath(new URL("../../", import.meta.url))
  for (const directory of [config, path.join(fx.project, ".dev-rover"), path.join(fx.root, "temp"), path.join(fx.root, "config", "dev-rover")]) {
    mkdirSync(directory, { recursive: true })
  }
  const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value))
  write(path.join(config, "opencode.json"), {
    snapshots: false, model: "fixture/fast",
    plugins: [pathToFileURL(workspace).href, new URL("./fixture/", import.meta.url).href],
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "fixture", effect: "allow" }],
  })
  write(path.join(fx.root, "config", "dev-rover", "config.jsonc"), { drive_mode: { eco: "fixture/fast" } })
  write(path.join(fx.project, ".dev-rover", "config.jsonc"), {
    tracker: { adapter: "script", options: { module: fileURLToPath(new URL("./fixture-tracker.ts", import.meta.url)) },
      states: Object.fromEntries(["draft", "ready", "in_progress", "in_review", "done", "blocked"].map((state) => [state, state])) },
    checks: [{ id: "fixture", run: `node "${script("./fixture-check.mjs")}"` }],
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
    ...gitEnv,
    OPENCODE_TEST_HOME: fx.root, OPENCODE_CONFIG_DIR: config,
    XDG_CONFIG_HOME: path.join(fx.root, "config"), XDG_DATA_HOME: path.join(fx.root, "data"),
    XDG_CACHE_HOME: path.join(fx.root, "cache"), XDG_STATE_HOME: path.join(fx.root, "state"),
    TEMP: path.join(fx.root, "temp"), TMP: path.join(fx.root, "temp"), TMPDIR: path.join(fx.root, "temp"),
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    ROVER_FIXTURE_BARRIERS: barrierUrl, ROVER_FIXTURE_MODEL: llm.url, TERM: "xterm-256color",
  }
  const server = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "warn"], {
    cwd: fx.project, env, detached: process.platform !== "win32",
  })
  cleanup.add("OpenCode server", () => stopServerProcess(server))
  server.stdout.on("data", (data) => { logs += data })
  server.stderr.on("data", (data) => { logs += data })
  server.on("error", (error) => { logs += String(error) })
  return { fx, env, hold, hits, behavior, tracker, planned }
}

async function runFixture() {
  const { fx, env, hold, hits, behavior, tracker, planned } = await setupFixture()
  const indicator = /Preparing DR-\d+…|Running DR-\d+…|Checks in progress|Fixing checks…|Preparing review \d+…|Review \d+ in progress|Coordinating review \d+…/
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
  const attach = () => {
    const screen = openTerminal(cli, ["--server", serverUrl.href, "--session", owner, fx.project], fx.project, env)
    cleanup.add("OpenCode terminal", screen.close)
    return screen
  }
  let screen = terminal = attach()
  const statusRpc = client.rpc(RunStatusRpc)
  const snapshot = () => statusRpc.snapshot({ sessionID: owner }, { location })
  const changes: RunStatusSnapshot[] = []
  const stopChanges = statusRpc.events.on("changed", ({ data }) => {
    if (data.sessionID === owner) changes.push(data)
  })
  cleanup.add("status event subscription", stopChanges)
  const submit = (text: string) => screen.command(`/dev-rover ${text}`)
  const switchTo = async (title: string) => {
    screen.send("\x18l")
    await screen.waitFor("Search")
    const entry = await until(`session list entry ${title}`, () => {
      const lines = screen.screen().split("\n")
      const row = lines.findIndex((line, index) => {
        const text = line.trim()
        return index > 0 && (text === title || text.replace(/^\S+ /, "") === title)
      })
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

  const rework = behavior.rework = await planned("Two review turns")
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
    const delivered = hold(`${rework}-reviewer.code-${turn}-delivered`)
    const execution = hold(`${rework}-reviewer.code-${turn}-model`)
    const scan = hold("integrity")
    await checks.reached()
    await screen.waitFor("Checks in progress")
    const beforeScan = await snapshot()
    assert.equal(beforeScan.status?.phase, "checks")
    checks.release(201)
    await scan.reached()
    await screen.waitFor("Checks in progress")
    assert.equal((await snapshot()).status?.phase, "checks")
    scan.release()
    await kickoff.reached()
    await screen.waitFor(`Preparing review ${turn}…`)
    await until("the checks-to-review status event", () => changes.some(({ revision, status }) =>
      revision > beforeScan.revision && status?.phase === "review-preparing" && status.reviewTurn === turn))
    assert.equal(changes.find(({ revision }) => revision > beforeScan.revision)?.status?.phase, "review-preparing")
    assert.doesNotMatch(screen.screen(), /Review \d+ in progress/)
    kickoff.release()
    await delivered.reached()
    assert.deepEqual((await snapshot()).status, { taskId: rework, phase: "review-preparing", reviewTurn: turn })
    assert.match(screen.screen(), new RegExp(`Preparing review ${turn}…`))
    delivered.release()
    await execution.reached()
    await screen.waitFor(`Review ${turn} in progress`)
    if (turn === 1) checks = hold("checks")
    execution.release()
  }
  await settled(`${rework} is done`)

  const coordinated = await planned("Coordinator only")
  const afterAcknowledgment = hold(`${coordinated}-lookup`, 1)
  const admitted = hold(`${coordinated}-dev-1-model`)
  const coordinator = hold(`${coordinated}-coordinator-1`)
  const coordinatorDelivered = hold(`${coordinated}-coordinator-1-delivered`)
  const coordinating = hold(`${coordinated}-coordinator-1-model`)
  await submit(`run ${coordinated} --yes --reviewers=none`)
  await afterAcknowledgment.reached()
  await screen.waitFor("is being handled in the background")
  await screen.waitFor(`Preparing ${coordinated}…`)
  await switchTo("Other fixture session")
  await screen.waitFor("Unrelated fixture session")
  await screen.waitWithout(indicator)
  afterAcknowledgment.release()
  await admitted.reached()
  assert.equal((await snapshot()).status?.phase, "running")
  await screen.waitWithout(indicator)
  assert.equal((await statusRpc.snapshot({ sessionID: other }, { location })).status, undefined)
  const { title } = await client.session.get({ sessionID: owner })
  assert.ok(title)
  await switchTo(title)
  await screen.waitFor(`Running ${coordinated}…`)
  assert.doesNotMatch(screen.screen(), /Preparing DR-\d+…/)
  admitted.release()
  await coordinator.reached()
  assert.ok(!(await client.permission.list({ sessionID: owner })).some((item) => item.action === "dev-rover.run"))
  await screen.waitFor("Preparing review 1…")
  coordinator.release()
  await coordinatorDelivered.reached()
  assert.deepEqual((await snapshot()).status, { taskId: coordinated, phase: "review-preparing", reviewTurn: 1 })
  assert.match(screen.screen(), /Preparing review 1…/)
  coordinatorDelivered.release()
  await coordinating.reached()
  await screen.waitFor("Coordinating review 1…")
  assert.doesNotMatch(screen.screen(), /Review \d+ in progress/)
  coordinating.release()
  await settled(`${coordinated} is done`)

  const blockFixer = behavior.blockFixer = await planned("Unrecoverable check")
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
}
