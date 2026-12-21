import type { CreateInput } from "../engine/types.ts"

/**
 * Resolves the placement of a Jira creation before any issue is written:
 * - `sprint: "active"` needs one Scrum board that owns the active sprint, either named explicitly
 *   (capture answer, creation input or `options.board`) or chosen automatically when only one
 *   matching Scrum board has an active sprint.
 * - an exact sprint name or numeric ID without a board keeps its pass-through behavior: it travels
 *   unchanged to the create operation with no board or sprint lookup.
 * - with a board, the name or ID is looked up only on that board and its numeric ID is passed on.
 *
 * Every unmatched or ambiguous lookup throws before the create operation runs.
 */

/** One Scrum board matching the configured project. */
interface Board {
  id: string
  name: string
}

/** One sprint of a board. */
interface Sprint {
  id: string
  name: string
  state: string
}

export interface SprintLookup {
  boards(): Promise<unknown>
  sprints(boardId: string | number): Promise<unknown>
}

/** Whether the preset declares the board and sprint lookups that enable pre-create sprint resolution. */
export function hasBoardSprintResolution(operations: unknown): boolean {
  return isRecord(operations) && isRecord(operations.boards) && isRecord(operations.sprints)
}

/** The creation input with its sprint resolved when a lookup is needed; never writes the issue itself. */
export async function resolveSprintCreate(
  input: CreateInput,
  options: Record<string, unknown>,
  lookup: SprintLookup,
): Promise<CreateInput> {
  const sprint = textOf(input.sprint)
  if (!sprint) return input
  const board = textOf(input.board) ?? textOf(options.board)
  if (!board) {
    if (sprint !== "active") return input
    const resolved = await resolveActiveWithoutBoard(options, lookup)
    return { ...input, sprint: resolved }
  }
  const selected = await selectBoard(board, options, lookup)
  const resolved = await resolveSprintOnBoard(sprint, selected, lookup)
  return { ...input, sprint: resolved }
}

async function resolveActiveWithoutBoard(options: Record<string, unknown>, lookup: SprintLookup): Promise<string> {
  const project = projectOf(options)
  const boards = await loadBoards(lookup)
  if (boards.length === 0) {
    throw new Error(`Jira sprint "active" matched no active sprint: no Scrum board matches project ${project}.`)
  }
  const competing: Array<{ board: Board; active: Sprint[] }> = []
  for (const board of boards) {
    const active = (await loadSprints(lookup, board)).filter((sprint) => sprint.state.toLowerCase() === "active")
    if (active.length > 0) competing.push({ board, active })
  }
  const severalOnOne = competing.find((entry) => entry.active.length > 1)
  if (severalOnOne) throw multipleActiveSprints(severalOnOne.board, severalOnOne.active)
  if (competing.length === 1) return competing[0]!.active[0]!.id
  if (competing.length === 0) {
    throw new Error(`Jira sprint "active" matched no active sprint on any Scrum board of project ${project}.`)
  }
  const candidates = competing.map((entry) => boardLabel(entry.board)).join(", ")
  throw new Error(`Jira sprint "active" is ambiguous in project ${project}: ${candidates} have an active sprint. A board must be provided: set the board capture field or tracker.options.board.`)
}

async function selectBoard(value: string, options: Record<string, unknown>, lookup: SprintLookup): Promise<Board> {
  const project = projectOf(options)
  const boards = await loadBoards(lookup)
  if (/^\d+$/.test(value)) {
    const found = boards.find((board) => board.id === value)
    if (!found) throw unknownBoard(`ID ${value}`, project, boards)
    return found
  }
  const matches = boards.filter((board) => board.name.toLowerCase() === value.toLowerCase())
  if (matches.length === 0) throw unknownBoard(`"${value}"`, project, boards)
  if (matches.length > 1) {
    throw new Error(`Jira board "${value}" is ambiguous among the Scrum boards of project ${project}: matches ${matches.map(boardLabel).join(", ")}. Use the board ID or a unique board name.`)
  }
  return matches[0]!
}

async function resolveSprintOnBoard(sprint: string, board: Board, lookup: SprintLookup): Promise<string> {
  const sprints = await loadSprints(lookup, board)
  if (sprint === "active") {
    const active = sprints.filter((item) => item.state.toLowerCase() === "active")
    if (active.length === 0) throw new Error(`Jira board "${board.name}" (ID ${board.id}) has no active sprint.`)
    if (active.length > 1) throw multipleActiveSprints(board, active)
    return active[0]!.id
  }
  const matches = /^\d+$/.test(sprint)
    ? sprints.filter((item) => item.id === sprint)
    : sprints.filter((item) => item.name === sprint)
  if (matches.length === 0) {
    const known = sprints.length > 0 ? ` Available sprints: ${sprints.map(sprintLabel).join(", ")}.` : ""
    throw new Error(`Jira sprint "${sprint}" not found on board "${board.name}" (ID ${board.id}).${known}`)
  }
  if (matches.length > 1) {
    throw new Error(`Jira sprint "${sprint}" is ambiguous on board "${board.name}" (ID ${board.id}): matches ${matches.map(sprintLabel).join(", ")}.`)
  }
  return matches[0]!.id
}

function unknownBoard(value: string, project: string, boards: Board[]): Error {
  const known = boards.length > 0
    ? ` Known Scrum boards in project ${project}: ${boards.map(boardLabel).join(", ")}.`
    : ` No Scrum boards match project ${project}.`
  return new Error(`Jira board ${value} not found among the Scrum boards of project ${project}.${known}`)
}

function multipleActiveSprints(board: Board, active: Sprint[]): Error {
  return new Error(`Jira board "${board.name}" (ID ${board.id}) has multiple active sprints: ${active.map(sprintLabel).join(", ")}.`)
}

async function loadBoards(lookup: SprintLookup): Promise<Board[]> {
  const raw = await lookup.boards()
  if (!Array.isArray(raw)) throw new Error('Jira board lookup must answer a list')
  const boards: Board[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = textOf(item.id)
    if (!id) continue
    const name = typeof item.name === "string" ? item.name : ""
    const type = typeof item.type === "string" ? item.type.toLowerCase() : ""
    if (type !== "scrum" && type !== "cmpscrum") continue
    boards.push({ id, name })
  }
  return boards
}

async function loadSprints(lookup: SprintLookup, board: Board): Promise<Sprint[]> {
  const raw = await lookup.sprints(/^\d+$/.test(board.id) ? Number(board.id) : board.id)
  if (!Array.isArray(raw)) throw new Error(`Jira sprint lookup for board "${board.name}" (ID ${board.id}) must answer a list`)
  const sprints: Sprint[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = textOf(item.id)
    if (!id) continue
    sprints.push({
      id,
      name: typeof item.name === "string" ? item.name : "",
      state: typeof item.state === "string" ? item.state : "",
    })
  }
  return sprints
}

function boardLabel(board: Board): string {
  return `${board.name} (ID ${board.id})`
}

function sprintLabel(sprint: Sprint): string {
  return `${sprint.name} (ID ${sprint.id})`
}

function projectOf(options: Record<string, unknown>): string {
  return textOf(options.project) ?? "the configured project"
}

function textOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
