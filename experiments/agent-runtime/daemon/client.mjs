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

export async function ensure(root) {
  const previous = await discover(root)
  if (previous) return previous
  // Every contender starts the same trusted executable. The daemon owns the
  // startup lock; a dying launcher cannot strand a lock or release it too early.
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "server.mjs"), root], {
    detached: true, stdio: "ignore", windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve)
    child.once("error", reject)
  })
  child.unref()
  const deadline = Date.now() + 5000
  try {
    while (Date.now() < deadline) {
      const current = await discover(root)
      if (current) return current
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error("startup-deadline")
  } catch (error) {
    child.kill()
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
