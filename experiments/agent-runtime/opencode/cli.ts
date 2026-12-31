import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { release } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { parseArgs } from "node:util"
import { version } from "../drivers/opencode.ts"
import { sanitizer } from "../src/sanitize.ts"
import { scrubEnvironment, type HostKind } from "./host.ts"
import { leftovers, PROBES } from "./probes.ts"

// node opencode/cli.ts [--host embedded|server] [--probe <id>]... [--out <file>]
const { values } = parseArgs({ options: { host: { type: "string" }, probe: { type: "string", multiple: true }, out: { type: "string" } } })
if (values.host !== undefined && values.host !== "embedded" && values.host !== "server") throw new Error("--host is embedded or server")
for (const id of values.probe ?? []) if (!PROBES.some((probe) => probe.id === id)) throw new Error(`unknown probe "${id}": use one of ${PROBES.map((probe) => probe.id).join(", ")}`)
const hosts: HostKind[] = values.host ? [values.host] : ["embedded", "server"]
const clean = sanitizer()
scrubEnvironment()

const git = (...args: string[]) => spawnSync("git", args, { cwd: import.meta.dirname, encoding: "utf8", windowsHide: true }).stdout?.trim() ?? ""
// The results are what a run writes: only the code has to be the committed one.
const code = { commit: git("rev-parse", "HEAD") || "unknown", clean: git("status", "--porcelain", "--", "..", ":!../results") === "" }

// Each result has its own provenance, so a run of a few probes can update the file of a complete one.
const results: Record<string, unknown> = values.out && existsSync(values.out) ? JSON.parse(readFileSync(values.out, "utf8")) : {}
let failed = false
for (const host of hosts) {
  for (const probe of PROBES) {
    if ((values.probe && !values.probe.includes(probe.id)) || !probe.hosts.includes(host)) continue
    let observed: unknown
    leftovers.length = 0
    try {
      observed = await probe.run(host)
    } catch (error) {
      failed = true
      console.error(error)
      observed = { error: String(error) }
    }
    const result = clean.value({
      title: probe.title,
      observed,
      ...(leftovers.length > 0 ? { leftovers: [...leftovers] } : {}),
      ran: { at: new Date().toISOString(), ...code, os: `${process.platform} ${release()}`, node: process.version, opencode: version(host === "server" ? "cli" : "sdk") },
    })
    results[`${probe.id} (${host})`] = result
    console.log(`${probe.id} ${host} ${JSON.stringify({ observed: result.observed, leftovers: result.leftovers }, null, 1)}`)
    if (!values.out) continue
    mkdirSync(path.dirname(values.out), { recursive: true })
    writeFileSync(values.out, `${JSON.stringify(results, null, 2)}\n`)
  }
}
process.exit(failed ? 1 : 0)
