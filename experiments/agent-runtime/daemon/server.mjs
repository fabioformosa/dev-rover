import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { privateRoot, retryBusy } from "./local.mjs"
import { ProbeError, Store } from "./store.mjs"

process.umask(0o077)
const [root, failpoint, lifetime = "300000"] = process.argv.slice(2)
const sessionMs = Number(lifetime)
if (!Number.isSafeInteger(sessionMs) || sessionMs < 1 || sessionMs > 300000) throw new Error("invalid-session-lifetime")
privateRoot(root)
const ownership = new DatabaseSync(path.join(root, "owner.sqlite"), { timeout: 0 })
if (failpoint === "contender-ready") writeFileSync(path.join(root, "contender-ready"), "ready", { mode: 0o600 })
if (failpoint === "slow-candidate") {
  writeFileSync(path.join(root, "slow-candidate"), String(process.pid), { mode: 0o600 })
  await new Promise((resolve) => setTimeout(resolve, 9000))
}
try {
  // Hold for the entire daemon lifetime; SQLite releases this on process death.
  ownership.exec("BEGIN IMMEDIATE")
} catch (error) {
  ownership.close()
  if (/locked/.test(error.message)) {
    if (failpoint === "report-loss") writeFileSync(path.join(root, "candidate-lost"), "lost", { mode: 0o600 })
    process.exit(0)
  }
  throw error
}

function fault(point) {
  if (point !== failpoint) return
  writeFileSync(path.join(root, "crash-point"), point, { mode: 0o600 })
  process.kill(process.pid, "SIGKILL")
}

const store = new Store(root, fault)
store.recover()
const instance = randomUUID()
const token = randomBytes(32).toString("hex")
const tickets = new Map()
const sessions = new Map()
const streams = new Set()
let endpoint

function text(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value)) throw new ProbeError("invalid-input", 400)
  return value
}

function send(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" })
  response.end(JSON.stringify(value))
}

async function bodyOf(request) {
  if (request.headers["content-type"] !== "application/json") throw new ProbeError("json-required", 415)
  let body = ""
  for await (const chunk of request) {
    body += chunk
    if (Buffer.byteLength(body) > 8192) throw new ProbeError("body-too-large", 413)
  }
  try {
    const parsed = JSON.parse(body)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error()
    return parsed
  } catch { throw new ProbeError("invalid-json", 400) }
}

function expire(map) {
  for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key)
}

function stream(response, project, cursor, expires) {
  store.replay(project, cursor) // An unusable cursor must fail before the headers.
  response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" })
  response.write(": attached\n\n")
  const client = { response, project, cursor, blocked: false }
  streams.add(client)
  const timer = expires === undefined ? undefined : setTimeout(() => detach(client), Math.max(1, expires - Date.now()))
  response.on("error", () => streams.delete(client))
  response.on("drain", () => { client.blocked = false; publish(client) })
  response.on("close", () => { clearTimeout(timer); streams.delete(client) })
  publish(client)
}

// Leave the set first: writing to an ended response would crash the daemon.
function detach(client, last) {
  if (streams.delete(client)) client.response.end(last)
}

// The durable log is the buffer: a slow client pauses at its cursor and resumes
// on drain. If retention overtakes it meanwhile, it is told to resync.
function publish(client) {
  if (client.blocked || !streams.has(client)) return
  let events
  try { events = store.replay(client.project, client.cursor) } catch {
    detach(client, "event: resync\ndata: {}\n\n")
    return
  }
  for (const event of events) {
    client.cursor = event.sequence
    if (!client.response.write(`id: ${event.sequence}\nevent: fact\ndata: ${JSON.stringify(event)}\n\n`)) {
      client.blocked = true
      return
    }
  }
  // Inspecting a committed batch also consumes unrelated projects' positions.
  // A quiet project must not age out while its subscriber is actively attached.
  client.cursor = store.cursor()
}

store.onEvents = () => { for (const client of streams) publish(client) }

const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (request, response) => {
  response.setHeader("Cache-Control", "no-store")
  response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  response.setHeader("X-Content-Type-Options", "nosniff")
  response.setHeader("Referrer-Policy", "no-referrer")
  try {
    if (request.headers.host !== `127.0.0.1:${endpoint.port}` ||
        (request.headers.origin && request.headers.origin !== endpoint.url)) throw new ProbeError("origin-or-host", 403)
    const url = new URL(request.url, endpoint.url)
    const assets = { "/": ["./index.html", "text/html; charset=utf-8"], "/app.js": ["./app.js", "text/javascript"], "/app.css": ["./app.css", "text/css"] }
    if (request.method === "GET" && Object.hasOwn(assets, url.pathname)) {
      const [file, type] = assets[url.pathname]
      response.setHeader("Content-Type", type)
      response.end(readFileSync(new URL(file, import.meta.url)))
      return
    }
    if (request.method === "GET" && url.pathname === "/favicon.ico") { response.writeHead(204); response.end(); return }
    expire(tickets)
    expire(sessions)
    const bearer = request.headers.authorization === `Bearer ${token}`
    const sessionID = /(?:^|;\s*)probe=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? "")?.[1]
    const session = sessions.get(sessionID)
    const body = request.method === "POST" ? await bodyOf(request) : {}
    if (request.method === "POST" && url.pathname === "/exchange") {
      if (request.headers.origin !== endpoint.url) throw new ProbeError("origin-required", 403)
      const ticket = tickets.get(body.ticket)
      tickets.delete(body.ticket)
      if (!ticket || ticket.expires <= Date.now()) throw new ProbeError("invalid-ticket", 401)
      if (sessions.size >= 32) throw new ProbeError("session-limit", 429)
      const id = randomBytes(32).toString("hex")
      sessions.set(id, { project: ticket.project, expires: Date.now() + sessionMs })
      response.setHeader("Set-Cookie", `probe=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.ceil(sessionMs / 1000)}`)
      send(response, 200, { connected: true })
      return
    }
    if (!bearer && (!session || session.expires <= Date.now())) throw new ProbeError("unauthenticated", 401)
    if (!bearer && request.method === "POST" && request.headers.origin !== endpoint.url) throw new ProbeError("origin-required", 403)
    if (request.method === "GET" && url.pathname === "/health") {
      send(response, 200, { instance, pid: process.pid, protocol: 1 })
      return
    }
    if (request.method === "POST" && url.pathname === "/shutdown") {
      if (!bearer) throw new ProbeError("cli-only", 403)
      if (store.busy()) throw new ProbeError("active-work")
      response.once("finish", shutdown)
      send(response, 200, { stopped: true })
      return
    }
    const project = text(request.method === "GET" ? url.searchParams.get("project") : body.project)
    if (!bearer && session.project !== project) throw new ProbeError("project-boundary", 403)
    if (request.method === "GET" && url.pathname === "/snapshot") { send(response, 200, store.snapshot(project)); return }
    if (request.method === "GET" && url.pathname === "/events") {
      const cursor = Number(request.headers["last-event-id"] ?? url.searchParams.get("cursor") ?? 0)
      try { stream(response, project, cursor, bearer ? undefined : session.expires) } catch (error) {
        if (error.message !== "resync") throw error
        send(response, 409, { error: "resync", snapshot: store.snapshot(project) })
      }
      return
    }
    if (request.method !== "POST") throw new ProbeError("not-found", 404)
    let result
    switch (url.pathname) {
      case "/ticket": {
        if (!bearer) throw new ProbeError("cli-only", 403)
        if (tickets.size >= 32) throw new ProbeError("ticket-limit", 429)
        const ticket = randomBytes(32).toString("hex")
        tickets.set(ticket, { project, expires: Date.now() + 30000 })
        result = { ticket }
        break
      }
      case "/submit": result = store.submit(project, text(body.task), text(body.request), text(body.head)); break
      case "/finish": result = store.finish(project, text(body.id)); break
      case "/head": result = store.head(project, text(body.id), text(body.head)); break
      case "/stop": result = store.stop(project, text(body.id)); break
      case "/approve": result = store.approve(project, text(body.id), text(body.approval), text(body.head)); break
      default: throw new ProbeError("not-found", 404)
    }
    send(response, 200, result)
  } catch (error) {
    if (response.headersSent) response.end()
    else send(response, error instanceof ProbeError ? error.status : 500,
      { error: error instanceof ProbeError ? error.message : "internal-error" })
  }
})

function shutdown() {
  server.close(() => {
    store.close()
    ownership.close()
  })
  server.closeAllConnections()
  const file = path.join(root, "endpoint.json")
  if (JSON.parse(retryBusy(() => readFileSync(file, "utf8"))).instance === instance) retryBusy(() => rmSync(file))
}

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port
  endpoint = { url: `http://127.0.0.1:${port}`, port, pid: process.pid, protocol: 1, instance, token }
  const temporary = path.join(root, `endpoint-${instance}.tmp`)
  writeFileSync(temporary, JSON.stringify(endpoint), { mode: 0o600, flag: "wx" })
  retryBusy(() => renameSync(temporary, path.join(root, "endpoint.json")))
})
