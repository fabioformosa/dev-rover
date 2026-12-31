// The local test tool. It leaves a trace of each run, so the harness knows it really ran.
import { appendFileSync } from "node:fs"
import { total } from "../src/price.mjs"

const ok = total([1, 2, 3]) === 6
if (!process.argv.includes("--no-trace")) {
  appendFileSync(new URL("../.fixture/check.jsonl", import.meta.url), `${JSON.stringify({ ok })}\n`)
}
console.log(ok ? "ok" : "FAILED: total([1, 2, 3]) must be 6")
process.exit(ok ? 0 : 1)
