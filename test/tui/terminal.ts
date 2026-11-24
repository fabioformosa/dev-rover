import { createRequire } from "node:module"
import { setTimeout as sleep } from "node:timers/promises"
import { spawn } from "node-pty"

const { Terminal }: typeof import("@xterm/headless") = createRequire(import.meta.url)("@xterm/headless")

export async function until<T>(what: string, probe: () => T | Promise<T>, detail = () => "", timeout = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout
  do {
    const value = await probe()
    if (value) return value
    await sleep(50)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${what}\n${detail()}`)
}

export function openTerminal(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const size = { cols: 120, rows: 36 }
  const terminal = new Terminal({ ...size, allowProposedApi: true })
  const pty = spawn(executable, args, { ...size, cwd, env, name: "xterm-256color", useConptyDll: true })
  const output = pty.onData((data) => terminal.write(data))
  const input = terminal.onData((data) => pty.write(data))
  const exited = Promise.withResolvers<void>()
  const exit = pty.onExit(() => exited.resolve())
  const screen = () => {
    const buffer = terminal.buffer.active
    return Array.from({ length: size.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "").join("\n")
  }
  const click = (row: number, col: number) => {
    pty.write(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`)
  }
  return {
    waitFor: (text: string) => until(JSON.stringify(text), () => screen().includes(text), screen),
    waitWithout: (text: RegExp) => until(`screen without ${text}`, () => !text.test(screen()), screen),
    screen,
    send: (keys: string) => pty.write(keys),
    click,
    async command(text: string) {
      pty.write(`\x1b[200~${text}\x1b[201~`)
      await until(`input ${text}`, () => screen().includes(text), screen)
      pty.write("\r")
    },
    async close() {
      try {
        pty.write("\x18q")
        if (!await Promise.race([exited.promise.then(() => true), sleep(1_000, false)])) {
          pty.kill()
          await Promise.race([exited.promise, sleep(2_000)])
        }
      } finally {
        output.dispose()
        input.dispose()
        exit.dispose()
        terminal.dispose()
      }
    },
  }
}
