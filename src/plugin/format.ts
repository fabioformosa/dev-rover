/**
 * The one grammar every plugin-formatted message in the main session follows:
 * `<glyph> dev-rover▸ <title> - <fact>`. Glyphs come from the closed STATE and MONO palettes:
 * state emoji carry VS16, and mono glyphs that may render as emoji carry VS15, so every line
 * stays single-width and easy to scan.
 */

/** Force text presentation on a glyph that may render as emoji. */
export const VS15 = "\uFE0E"
/** Force emoji presentation on a glyph that may render as text. */
export const VS16 = "\uFE0F"

export function withVS15(glyph: string): string {
  return `${glyph}${VS15}`
}

export function withVS16(glyph: string): string {
  return `${glyph}${VS16}`
}

/** The closed palette of state emoji. */
export const STATE = {
  running: withVS16("▶"),
  done: "✅",
  attention: withVS16("⚠"),
  blocked: "🟥",
  paused: withVS16("⏸"),
} as const

/** The closed palette of monochrome, single-width glyphs. */
export const MONO = {
  ellipsis: "…",
  swap: "⇄",
  flag: withVS15("⚑"),
  check: "✓",
  cross: "✗",
  edit: "✎",
  diamond: "◆",
  rework: withVS15("↻"),
  worktree: "⎇",
  delete: "⌫",
  up: "↑",
  merge: "⊕",
  landed: withVS15("↧"),
  wait: "⧗",
  release: "✦",
  arrow: "→",
  mail: withVS15("✉"),
  reply: withVS15("↩"),
  replay: withVS15("↺"),
  square: "■",
  question: "?",
  parameters: "≡",
  run: "▸",
  plan: "▤",
  explore: "◎",
  doctor: "✚",
  status: "▦",
  plus: "+",
} as const

/**
 * Collapses line breaks, control characters and repeated spaces in untrusted text, so a title or
 * fact stays on one line and cannot forge a line of its own in the transcript.
 */
export function normalizeText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()
}

/** One main-session line: glyph, space, the dev-rover mark, space, title, ` - `, fact. */
export function formatLine(glyph: string, title: string, fact: string): string {
  return `${glyph} dev-rover▸ ${normalizeText(title)} - ${normalizeText(fact)}`
}

/** A message whose first line is the grammar and whose body stays below it. */
export function formatBlock(glyph: string, title: string, fact: string, body?: string): string {
  const line = formatLine(glyph, title, fact)
  return body && body.length > 0 ? `${line}\n\n${body}` : line
}

/** A card block: the grammar line, then its body below it. */
export function cardBlock(glyph: string, title: string, fact: string, body?: string): string {
  return formatBlock(glyph, title, fact, body)
}

/** The first line of a card: the same grammar, the state as the title and `id · label` as the fact. */
export function cardTitle(glyph: string, state: string, id: string, label?: string): string {
  return formatLine(glyph, state, [id, label].filter(Boolean).join(" · "))
}

/** The route block of a main-session message: the flag glyph, the route fact and the route table. */
export function routeBlock(taskId: string, board: string): string {
  const [header, ...rest] = board.split("\n")
  const fact = /^\*\*Route of .+?\*\*: (.+)$/.exec(header ?? "")?.[1] ?? header ?? ""
  const table = rest.join("\n").replace(/^\n+/, "")
  return formatBlock(MONO.flag, `route ${taskId}`, fact, table)
}

/** The route notice of a board stage event: the flag glyph, the route fact and the plain-text diagram. */
export function routeNotice(taskId: string, notice: string): string {
  const [header, ...rest] = notice.split("\n")
  const fact = /^(?:\*\*)?Route of .+?(?:\*\*)?: (.+)$/.exec(header ?? "")?.[1] ?? header ?? ""
  const diagram = rest.join("\n").replace(/^\n+/, "")
  return formatBlock(MONO.flag, `route ${taskId}`, fact, diagram)
}

/** The live block of a card: what runs now, with its elapsed time. */
export function liveBlock(what: string, elapsed: string): string {
  return `${STATE.running} ${normalizeText(what)} · ${normalizeText(elapsed)}`
}

/** The command name an acknowledgement shows as its title: no `/dev-rover`, no arguments. */
export function commandTitle(invocation: string): string {
  const words = invocation.trim().split(/\s+/).filter(Boolean)
  const rest = words[0] === "/dev-rover" ? words.slice(1) : words
  if (rest[0] === "setup" && rest[1] === "answer") return "setup answer"
  return rest[0] ?? "dev-rover"
}

/** The title of a container's child line: `run <container>▸<child>`. */
export function containerTitle(id: string, child: string): string {
  return `run ${id}▸${child}`
}

export function containerStarted(id: string, child: string, resumed: boolean): string {
  return formatLine(STATE.running, containerTitle(id, child), resumed ? "resuming" : "starting")
}

export function containerFinished(id: string, child: string, status: string, reason?: string): string {
  if (status === "done") return formatLine(STATE.done, containerTitle(id, child), "done")
  const detail = reason ? `stopped: ${reason}` : "stopped"
  return formatLine(MONO.square, containerTitle(id, child), detail)
}
