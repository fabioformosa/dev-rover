// Waits for the same command in the sibling worktree: only turns that run at the same time can meet.
// Usage: node tools/meet.mjs <sibling> <seconds>
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"

const [sibling, seconds] = process.argv.slice(2)
const here = new URL("../.fixture/here", import.meta.url)
const there = new URL(`../../${sibling}/.fixture/here`, import.meta.url)
const deadline = Date.now() + Number(seconds) * 1000
writeFileSync(here, "")
while (!existsSync(there) && Date.now() < deadline) await delay(50)
const met = existsSync(there)
if (met) writeFileSync(new URL("../.fixture/met", import.meta.url), "met")
// Time for the sibling to see this marker too.
await delay(500)
rmSync(here)
console.log(met ? "met" : "nobody came")
process.exit(met ? 0 : 1)
