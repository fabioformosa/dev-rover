import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readEndpoint } from "./local.mjs"

export function request(endpoint, route, body, extra = {}) {
  return fetch(endpoint.url + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
    redirect: "error",
    ...extra,
  })
}

export async function discover(root) {
  const endpoint = readEndpoint(root)
  if (!endpoint) return null
  let response
  try { response = await request(endpoint, "/health") } catch (error) {
    // Timeouts/authentication/invalid data are not evidence of death.
    if (error.cause?.code === "ECONNREFUSED") return null
    throw new Error("discovery-unavailable")
  }
  if (!response.ok) throw new Error("discovery-authentication-failed")
  const health = await response.json()
  if (health.instance !== endpoint.instance || health.pid !== endpoint.pid) throw new Error("identity-mismatch")
  if (health.protocol !== 1) throw new Error("protocol-mismatch")
  return endpoint
}

async function reap(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once("exit", resolve))
  child.ref() // Unreferenced, it would let this process exit before the answer.
  child.kill("SIGKILL")
  await exited
}

function owns(root, child) {
  try { return readEndpoint(root)?.pid === child.pid } catch { return false }
}

async function launch(root, hook) {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "server.mjs"), root, ...(hook ? [hook] : [])], {
    detached: true, stdio: "ignore", windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve)
    child.once("error", reject)
  })
  child.unref()
  return child
}

// `hook` is a test-only launcher argument; the CLI never passes one.
export async function ensure(root, hook) {
  const previous = await discover(root)
  if (previous) return previous
  // Every contender starts the same trusted executable. The daemon owns the
  // startup lock; a dying launcher cannot strand a lock or release it too early.
  let child = await launch(root, hook)
  const deadline = Date.now() + 10000
  try {
    while (Date.now() < deadline) {
      const exited = child.exitCode !== null || child.signalCode !== null
      const current = await discover(root)
      if (current) {
        // A candidate still booting could otherwise take the lock after an
        // explicit shutdown and run on without any client.
        if (current.pid !== child.pid) await reap(child)
        return current
      }
      if (exited) {
        if (child.exitCode !== 0) throw new Error("startup-failed")
        // Exit 0 means another owner held the lock. That owner may be departing
        // rather than starting, so only this waiting client may try again.
        child = await launch(root, hook)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error("startup-deadline")
  } catch (error) {
    // Our candidate may already own the lock and serve other clients.
    if (!owns(root, child)) await reap(child)
    throw error
  }
}

async function main() {
  const [root, action = "status", json = "{}"] = process.argv.slice(2)
  const body = JSON.parse(json)
  const endpoint = await ensure(root)
  if (action === "watch") {
    const response = await request(endpoint, `/events?project=${encodeURIComponent(body.project)}&cursor=${body.cursor ?? 0}`, undefined,
      { signal: undefined })
    if (!response.ok) throw new Error((await response.json()).error)
    for await (const chunk of response.body) process.stdout.write(chunk)
    return
  }
  const route = action === "status" ? "/health" :
    action === "snapshot" ? `/snapshot?project=${encodeURIComponent(body.project)}` :
    action === "ui" ? "/ticket" : `/${action}`
  const response = await request(endpoint, route, ["status", "snapshot"].includes(action) ? undefined : body)
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  if (action === "ui") {
    // Deliberate user-only output. Evidence collectors must redact the fragment.
    console.log(JSON.stringify({ url: `${endpoint.url}/?project=${encodeURIComponent(body.project)}#ticket=${result.ticket}` }))
  } else console.log(JSON.stringify(result))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1 })
}
