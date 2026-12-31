import { mkdirSync } from "node:fs"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { WORKTREE_HOOK_FAILURE_TOOL, WorktreeHooks } from "../../../../src/adapters/worktree-hook.ts"
import { GreenLedger } from "../../../../src/engine/ledger.ts"
import { CheckReplay, REPLAY_TOOL } from "../../../../src/plugin/check-replay.ts"
import { placeChild } from "../../../../src/plugin/child-session.ts"
import { SessionWorker } from "../../../../src/plugin/worker.ts"

/**
 * The part of dev-rover that has to live inside the OpenCode host: native children, the hooks around
 * the shell and the refusal of prompts nobody can answer. It uses the production classes. A process
 * outside the host reaches it by RPC; the network client has no way to register a hook itself.
 */

const ANY = { type: "object", additionalProperties: true } as const
const method = { input: ANY, output: ANY } as const
export const Companion = Rpc.define({
  id: "spike-companion",
  methods: { child: method, prompt: method, interrupt: method, work: method, unattended: method, guard: method, state: method },
  events: {},
})

export interface Guard {
  sessionID: string
  worktree: string
  mainWorktree: string
  /** The one declared check, as a repository configuration would name it. */
  check: string
  /** The worktree hook, and the files that make its result stale. */
  prepare: string
  watch: string[]
}

interface ProcessState {
  replay: CheckReplay
  hooks?: WorktreeHooks
  setups: string[]
  replays: string[]
  denials: string[]
  /** The sessions nobody watches. Every other one belongs to the user, who can answer. */
  unattended: Set<string>
}

// On the process and not in the module: OpenCode evaluates a local plugin again for every directory,
// so the instance that sees a worker's call is not the one that registered it (probe `module-state`).
const KEY = Symbol.for("dev-rover.spike-136")
const state = ((globalThis as Record<symbol, unknown>)[KEY] ??= { replay: new CheckReplay(), setups: [], replays: [], denials: [], unattended: new Set() }) as ProcessState
const { replay, setups, replays, denials, unattended } = state
export default Plugin.define({
  id: "spike-companion",
  async setup(ctx) {
    setups.push(ctx.location.directory)
    await ctx.rpc.register(Companion, {
      async child(input) {
        const { parentID, directory, ...options } = input as { parentID: string; directory: string }
        const child = await placeChild(ctx.session, parentID, directory, "spike worker", options)
        return { id: child.id, parentID: child.parentID, directory: child.location.directory, ...(child.model ? { model: child.model } : {}) }
      },
      async prompt(input) {
        await ctx.session.prompt(input as { sessionID: string; text: string })
        return {}
      },
      async interrupt(input) {
        await ctx.session.interrupt({ ...input as { sessionID: string }, resume: false })
        return {}
      },
      /** The production worker where it lives today. */
      async work(input) {
        const { mainSessionID, turn } = input as { mainSessionID: string; turn: never }
        return { report: await new SessionWorker(ctx, { mainSessionID }).run(turn) as never }
      },
      async unattended(input) {
        unattended.add((input as { sessionID: string }).sessionID)
        return {}
      },
      async guard(input) {
        const { sessionID, worktree, mainWorktree, check, prepare, watch } = input as unknown as Guard
        const logDir = path.join(path.dirname(mainWorktree), "hook-logs")
        mkdirSync(logDir, { recursive: true })
        state.hooks ??= new WorktreeHooks({ logDir })
        const branch = path.basename(worktree)
        state.hooks.watch(sessionID, { directory: worktree, worktrees: [{ config: { run: prepare, watch } as never, context: { worktree, mainWorktree, repo: "app", baseSha: "", branch, mainBranch: "main" } }] })
        const ledger = new GreenLedger({}, () => "", () => [{ id: "check", run: check } as never])
        replay.watch(sessionID, { ledger, workspaces: [{ repo: "app", path: worktree, branch, baseSha: "" }], directory: worktree, onReplay: (command) => replays.push(command) })
        return {}
      },
      state: async () => ({ setups, replays, denials, pid: process.pid, runtime: process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}` }),
    })
    await ctx.tool.transform((editor) => {
      for (const [name, key] of [[REPLAY_TOOL, "answer"], [WORKTREE_HOOK_FAILURE_TOOL, "message"]] as const) {
        editor.add({
          name,
          description: "Internal. Never call it.",
          input: ANY,
          options: { codemode: false },
          execute: async (input) => ({ content: String((input as Record<string, unknown>)[key]) }),
        })
      }
    })
    await ctx.tool.hook("execute.before", async (event) => {
      await state.hooks?.beforeShell(event)
      await replay.before(event)
    })
    await ctx.tool.hook("execute.after", (event) => replay.after(event as never))
    await ctx.permission.hook("evaluate", async (event) => {
      if (event.effect !== "ask" || !unattended.has(event.sessionID)) return
      denials.push(event.action)
      event.effect = "deny"
      event.message = "nobody can approve this in an unattended session"
    })
  },
})
