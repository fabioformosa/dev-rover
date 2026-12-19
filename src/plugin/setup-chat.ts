import { formatBlock, MONO } from "./format.ts"
import { actionsBlock, optionIcon, type Action } from "./presentation.ts"
import type { SetupQuestion } from "./setup.ts"

interface PendingQuestion {
  question: SetupQuestion
  respond(answer: string | undefined): void
}

/** The setup wizard's questions, one field at a time in chat. */
export class SetupChat {
  private pending: PendingQuestion | undefined
  private readonly post: (report: string) => Promise<void>
  private readonly signal: AbortSignal

  constructor(post: (report: string) => Promise<void>, signal: AbortSignal) {
    this.post = post
    this.signal = signal
  }

  async ask(questions: SetupQuestion[]): Promise<string[][] | undefined> {
    const answers: string[][] = []
    for (const question of questions) {
      if (this.signal.aborted) return undefined
      const { promise, resolve } = Promise.withResolvers<string | undefined>()
      const cancel = () => resolve(undefined)
      this.pending = { question, respond: resolve }
      this.signal.addEventListener("abort", cancel, { once: true })
      let answer: string | undefined
      try {
        await this.post(formatQuestion(question))
        answer = await promise
      } finally {
        this.signal.removeEventListener("abort", cancel)
        this.pending = undefined
      }
      if (answer === undefined) return undefined
      answers.push([answer])
    }
    return answers
  }

  answer(value: string): boolean {
    const current = this.pending
    if (!current) return false
    const choice = /^#(\d+)$/.exec(value)
    if (choice) {
      const option = current.question.options[Number(choice[1]) - 1]
      if (!option) return false
      value = option.label
    }
    this.pending = undefined
    current.respond(value)
    return true
  }

  async repeat(): Promise<boolean> {
    if (!this.pending) return false
    await this.post(formatQuestion(this.pending.question))
    return true
  }
}

/** The numbered option rows of a setup question, one per line. */
export function setupOptionRows(options: SetupQuestion["options"]): string {
  return options.map(({ label, description }, index) => `${index + 1}. ${optionIcon(label)} **${label}** — ${description}`).join("\n")
}

/** The actions a setup question ends with: a number, a free value, and cancel. */
export function setupActions({ options, example }: Pick<SetupQuestion, "options" | "example">): Action[] {
  const exampleText = example ? ` (for example ${example})` : ""
  const value: Action = {
    kind: "value",
    label: "Type a value",
    detail: `\`/dev-rover setup answer <value>\` for a free-text question${exampleText}`,
  }
  const cancel: Action = { kind: "cancel", label: "Cancel", detail: "`/dev-rover setup cancel` exits without saving" }
  if (options.length === 0) return [value, cancel]
  return [
    { kind: "answer", label: "Answer with a number", detail: "`/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)" },
    value,
    cancel,
  ]
}

/** One setup question in chat: the header, the body, the numbered options and the closing block. */
export function formatQuestion(question: SetupQuestion): string {
  const { header, options } = question
  const text = question.question.replaceAll("Use “Type your own answer”", "Enter your own value")
  const body = [
    text,
    ...(options.length ? [setupOptionRows(options)] : []),
    actionsBlock(setupActions(question)),
  ].join("\n\n")
  return formatBlock(MONO.question, "setup", header === "dev-rover setup" ? "Choose a section" : header, body)
}
