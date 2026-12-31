import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"

// Windows refuses to open or replace a file while another process has it open
// for the opposite purpose. The overlap is brief, so wait it out, bounded.
export function retryBusy(action) {
  const deadline = Date.now() + 3000
  for (;;) {
    try { return action() } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || Date.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
}

export function privateRoot(root) {
  if (!root || !path.isAbsolute(root)) throw new Error("absolute-state-root-required")
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const file of [root, ...readdirSync(root).map((name) => path.join(root, name))]) {
    let stat
    try { stat = retryBusy(() => lstatSync(file)) } catch (error) {
      // SQLite removes transient journals while another client discovers it.
      if (file !== root && error.code === "ENOENT") continue
      throw error
    }
    if (stat.isSymbolicLink()) throw new Error("symlink-state-refused")
    if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid())) {
      throw new Error("private-state-required")
    }
  }
}

export function readEndpoint(root) {
  privateRoot(root)
  let endpoint
  try { endpoint = JSON.parse(retryBusy(() => readFileSync(path.join(root, "endpoint.json"), "utf8"))) } catch (error) {
    if (error.code === "ENOENT") return null
    throw new Error("invalid-discovery")
  }
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 ||
      endpoint.url !== `http://127.0.0.1:${endpoint.port}` ||
      !Number.isSafeInteger(endpoint.pid) || endpoint.pid <= 0 ||
      typeof endpoint.instance !== "string" || !endpoint.instance ||
      !/^[a-f0-9]{64}$/.test(endpoint.token)) throw new Error("invalid-discovery")
  if (endpoint.protocol !== 1) throw new Error("protocol-mismatch")
  return endpoint
}
