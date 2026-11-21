import type { SetupQuestion } from "./setup.ts"

interface PendingQuestion {
  question: SetupQuestion
  respond(answer: string | undefined): void
}

/** Chat fallback for clients that don't surface the wizard's native forms. One field at a time. */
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

function formatQuestion({ header, question, options }: SetupQuestion): string {
  const text = question.replaceAll("Use “Type your own answer”", "Enter your own value")
  return [
    `**dev-rover setup · ${header === "dev-rover setup" ? "Choose a section" : header}**`,
    text,
    ...(options.length ? [options.map(({ label, description }, index) => `- **#${index + 1} · ${label}** — ${description}`).join("\n")] : []),
    `Reply in this session with \`/dev-rover setup answer ${options.length ? "#1" : "<value>"}\`${options.length ? " (use the number of your choice, or type a value for free-text questions)" : ""}. To exit without saving: \`/dev-rover setup cancel\`.`,
  ].join("\n\n")
}
