// A command that runs for a minute. Its heartbeat shows whether a cancellation really stopped it.
import { appendFileSync, writeFileSync } from "node:fs"

const trace = (name) => new URL(`../.fixture/${name}`, import.meta.url)
writeFileSync(trace("slow.pid"), String(process.pid))
const beat = () => appendFileSync(trace("heartbeat"), ".")
beat()
setInterval(beat, 100)
setTimeout(() => {
  writeFileSync(trace("slow.done"), "done")
  process.exit(0)
}, 60_000)
