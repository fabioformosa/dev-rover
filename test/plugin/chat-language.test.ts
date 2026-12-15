import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { COMMAND_REPORT_KEY, capturePrompt, chatLanguageDirective, commandReplyInstructions, phaseContext } from "../../src/plugin/prompts.ts"
import type { KeyValue } from "../../src/plugin/store.ts"
import { tempDir } from "../support/temp.ts"

const WORK_ITEM = "## Summary\n\nSay hello.\n\n## Context\n\nA greeting.\n\n## Acceptance criteria\n\n- hello\n\n## Tasks\n\n- [ ] hello\n\n## Testability\n\n**Steps**\n1. hello"

/** A project with a minimal local-markdown tracker and one draft work item. */
function project(config: Record<string, unknown>): string {
  const dir = tempDir("dev-rover-chat-language-")
  mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md", language: "en" },
    ...config,
  }))
  mkdirSync(path.join(dir, "tasks"), { recursive: true })
  writeFileSync(path.join(dir, "tasks", "DR-1.md"), `---\nid: DR-1\ntitle: Say hello\nstatus: draft\n---\n\n${WORK_ITEM}\n`)
  return dir
}

function storage(): KeyValue & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: never) {
      values.set(key, JSON.parse(JSON.stringify(value)) as never)
    },
    async scan(options: { prefix: string }) {
      return { entries: [...values.entries()].filter(([key]) => key.startsWith(options.prefix)).map(([key, value]) => ({ key, value })) }
    },
  }
}

function harness(directory: string) {
  const disk = storage()
  const prompts: Array<{ text: string; metadata?: Record<string, unknown> }> = []
  const contexts: string[] = []
  const ctx = {
    session: {
      async get() {
        return { id: "ses_chat", title: "", location: { directory } }
      },
      async update() {},
      async context() {
        return []
      },
      async synthetic() {},
      async prompt(input: { text: string; metadata?: Record<string, unknown> }) {
        prompts.push({ text: input.text, ...(input.metadata ? { metadata: input.metadata } : {}) })
        return { id: "msg_chat" }
      },
      async generate() {
        return { text: "" }
      },
      async wait() {},
      instructions: {
        entry: {
          async put(input: { key: string; value: string }) {
            contexts.push(input.value)
          },
        },
      },
    },
    permission: { async assert() {} },
    storage: disk,
    location: { directory, project: { directory } },
    skill: { async list() { return { data: [] } } },
    model: { async list() { return { data: [] } } },
    tool: { async list() { return [] } },
  }
  const rover = new DevRover(ctx as unknown as Context)
  return { prompts, contexts, command: (text: string) => rover.command("ses_chat", text) }
}

function briefOf(context: string): unknown {
  const fence = /```json\n([\s\S]*?)\n```/.exec(context.slice(context.indexOf("## Brief")))
  assert.ok(fence, context)
  return JSON.parse(fence[1]!)
}

describe("chat language runtime wiring", () => {
  it("puts the directive in the plan phase context only when a concrete language is configured", async () => {
    const automatic = harness(project({ chat: { language: "auto" } }))
    await automatic.command("plan DR-1")
    const autoContext = automatic.contexts.at(-1)!
    assert.ok(autoContext.includes("# dev-rover — Plan"))
    assert.equal(phaseContext("plan", briefOf(autoContext), "", "auto"), phaseContext("plan", briefOf(autoContext)))
    assert.doesNotMatch(autoContext, /configured chat language/i)

    const italian = harness(project({ chat: { language: "it" } }))
    await italian.command("plan DR-1")
    const context = italian.contexts.at(-1)!
    assert.ok(context.includes(chatLanguageDirective("it")))
    assert.match(context, /"language": "en"/, "the tracker content language stays in the brief")
  })

  it("puts the directive in the explore phase context only when a concrete language is configured", async () => {
    const automatic = harness(project({ chat: { language: "auto" } }))
    await automatic.command("explore new A greeting")
    const autoContext = automatic.contexts.at(-1)!
    assert.ok(autoContext.includes("# dev-rover — Explore"))
    assert.equal(phaseContext("explore", briefOf(autoContext), "", "auto"), phaseContext("explore", briefOf(autoContext)))
    assert.doesNotMatch(autoContext, /configured chat language/i)

    const italian = harness(project({ chat: { language: "it" } }))
    await italian.command("explore new A greeting")
    const context = italian.contexts.at(-1)!
    assert.ok(context.includes(chatLanguageDirective("it")))
    assert.match(context, /"language": "en"/, "the tracker content language stays in the brief")
  })

  it("puts the directive in the bot context when a concrete language is configured, and none without a project", async () => {
    const bare = harness(tempDir("dev-rover-chat-language-bare-"))
    await bare.command("bot")
    assert.doesNotMatch(bare.contexts.at(-1)!, /configured chat language/i)

    const italian = harness(project({ chat: { language: "it" } }))
    await italian.command("bot")
    assert.ok(italian.contexts.at(-1)!.includes(chatLanguageDirective("it")))
  })

  it("puts the directive in a bare capture prompt and keeps the tracker language for the work item fields", async () => {
    const automatic = harness(project({ chat: { language: "auto" } }))
    await automatic.command("capture")
    assert.equal(automatic.prompts.at(-1)!.text, capturePrompt("en"))

    const italian = harness(project({ chat: { language: "it" }, tracker: { adapter: "local-md", language: "en" } }))
    await italian.command("capture")
    const prompt = italian.prompts.at(-1)!.text
    assert.equal(prompt, capturePrompt("en", [], "it"))
    assert.ok(prompt.includes(chatLanguageDirective("it")))
    assert.match(prompt, /tracker language: "en"/)
  })

  it("passes the merged chat language to the init summary and keeps fixed reports untouched", async () => {
    const italian = harness(project({ chat: { language: "it" } }))
    await italian.command("init")
    const initReply = italian.prompts.at(-1)!.metadata?.[COMMAND_REPORT_KEY] as { report: string; summarize: boolean; chatLanguage?: string }
    assert.equal(initReply.summarize, true)
    assert.equal(initReply.chatLanguage, "it")
    const summaryInstructions = commandReplyInstructions(initReply.report, initReply.summarize, initReply.chatLanguage)
    assert.ok(summaryInstructions.includes(chatLanguageDirective("it")))
    assert.doesNotMatch(summaryInstructions, /user's language if known/i)

    const automatic = harness(project({ chat: { language: "auto" } }))
    await automatic.command("init")
    const autoReply = automatic.prompts.at(-1)!.metadata?.[COMMAND_REPORT_KEY] as { report: string; summarize: boolean; chatLanguage?: string }
    assert.equal(autoReply.chatLanguage, "auto")
    assert.equal(commandReplyInstructions(autoReply.report, autoReply.summarize, autoReply.chatLanguage), commandReplyInstructions(autoReply.report, autoReply.summarize))
    assert.match(commandReplyInstructions(autoReply.report, autoReply.summarize, autoReply.chatLanguage), /user's language if known/i)

    await italian.command("help")
    const helpReply = italian.prompts.at(-1)!.metadata?.[COMMAND_REPORT_KEY] as { report: string; summarize: boolean; chatLanguage?: string }
    assert.equal(helpReply.summarize, false)
    assert.equal(helpReply.chatLanguage, undefined)
    assert.ok(!commandReplyInstructions(helpReply.report, false).includes(chatLanguageDirective("it")))
  })
})
