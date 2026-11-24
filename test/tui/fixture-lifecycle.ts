import { execFile, type ChildProcess } from "node:child_process"
import http from "node:http"
import path from "node:path"

export function fixtureEnvironment(root: string, inherited = process.env): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(inherited).filter(([key]) => !/^(GIT_|OPENCODE)/i.test(key))),
    HOME: root,
    USERPROFILE: root,
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: path.join(root, "git-template"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
  }
}

/** Close in reverse acquisition order; no failure or hang may prevent the next cleanup. */
export function cleanupStack(deadline = 8_000) {
  const steps: { name: string; dispose: () => unknown }[] = []
  return {
    add(name: string, dispose: () => unknown) {
      steps.push({ name, dispose })
    },
    async close() {
      const errors: Error[] = []
      while (steps.length > 0) {
        const { name, dispose } = steps.pop()!
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.resolve().then(dispose),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), deadline) }),
          ])
        } catch (error) {
          errors.push(new Error(`${name}: ${String(error)}`, { cause: error }))
        } finally {
          clearTimeout(timer)
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, "TUI fixture cleanup failed")
    },
  }
}

export async function listenLocal(server: http.Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
}

export async function stopServerProcess(server: ChildProcess) {
  const { pid } = server
  if (!pid || server.exitCode !== null || server.signalCode !== null) return
  const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()))
  try {
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => execFile("taskkill.exe", ["/pid", String(pid), "/t", "/f"], { timeout: 3_000 }, () => resolve()))
    } else {
      process.kill(-pid, "SIGKILL") // serve is started in a fixture-owned process group.
    }
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL")
  }
  await exited
}
