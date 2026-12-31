import { execFile, spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** On POSIX only the process itself: a driver that starts a group must end it. */
export function killTree(pid: number): void {
  if (!alive(pid)) return
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    return
  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // It ended in between.
  }
}

/** Resident memory of one process, without its children; undefined when it cannot be read. */
async function residentBytes(pid: number): Promise<number | undefined> {
  if (process.platform === "linux") {
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "")
    const kilobytes = /^VmRSS:\s+(\d+)/m.exec(status)?.[1]
    return kilobytes === undefined ? undefined : Number(kilobytes) * 1024
  }
  const [command, args] = process.platform === "win32"
    ? ["tasklist", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"]] as const
    : ["ps", ["-o", "rss=", "-p", String(pid)]] as const
  const output = await new Promise<string>((resolve) => {
    execFile(command, [...args], { windowsHide: true }, (error, stdout) => resolve(error ? "" : stdout))
  })
  // The last CSV column of tasklist is "12.345 K", with a separator that depends on the locale.
  const value = process.platform === "win32" ? /"([^"]*)"\s*$/.exec(output)?.[1] : output
  const digits = value?.replace(/\D/g, "")
  return digits ? Number(digits) * 1024 : undefined
}

/** The highest memory of any one of the processes, sampled until stopped. A process shorter than the first sample yields null. */
export function sampleMemory(pids: () => readonly number[], intervalMs = 1_000): () => Promise<number | null> {
  let peak: number | null = null
  let stopped = false
  let wake = () => {}
  const loop = (async () => {
    while (!stopped) {
      for (const pid of pids().filter(alive)) {
        const bytes = await residentBytes(pid)
        if (bytes !== undefined) peak = Math.max(peak ?? 0, bytes)
      }
      if (stopped) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  })()
  return async () => {
    stopped = true
    wake()
    await loop
    return peak
  }
}
