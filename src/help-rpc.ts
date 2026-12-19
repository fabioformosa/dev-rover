import { existsSync } from "node:fs"
import path from "node:path"
import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { resolveEffectiveConfig } from "./gui/effective.ts"
import { applyHelpTarget, type DraftComposer, type HelpEditTarget } from "./gui/editor.ts"
import { buildHelpView, type HelpView } from "./gui/help-view.ts"
import type { EditResult } from "./command/draft.ts"

const helpTargetSchema = z.union([
  z.object({ type: z.literal("positional"), slot: z.int().nonnegative() }),
  z.object({ type: z.literal("flag"), name: z.string() }),
  z.object({ type: z.literal("release"), name: z.string() }),
])

const helpValueSchema = z.object({ value: z.string(), description: z.string() })

const effectiveValueSchema = z.union([
  z.object({ available: z.literal(true), value: z.string(), source: z.string() }),
  z.object({ available: z.literal(false), reason: z.string() }),
])

const helpArgumentSchema = z.object({
  id: z.string(),
  type: z.enum(["positional", "flag"]),
  name: z.string(),
  description: z.string(),
  required: z.boolean(),
  kind: z.enum(["string", "integer", "list", "boolean", "release", "text"]),
  values: z.array(helpValueSchema).optional(),
  format: z.string().optional(),
  inDraft: z.boolean(),
  explicit: z.string().optional(),
  effective: effectiveValueSchema.optional(),
  target: helpTargetSchema,
})

const releaseParamSchema = z.object({
  name: z.string(),
  explicit: z.string().optional(),
  effective: z.string().optional(),
  unavailableReason: z.string().optional(),
})

const helpViewSchema = z.object({
  shown: z.boolean(),
  canEdit: z.boolean(),
  restriction: z.string().optional(),
  command: z.object({
    name: z.string(),
    usage: z.string(),
    summary: z.string(),
    note: z.string().optional(),
  }).optional(),
  commands: z.array(z.object({ name: z.string(), summary: z.string() })).optional(),
  arguments: z.array(helpArgumentSchema),
  releaseNote: z.string(),
  releaseParams: z.array(releaseParamSchema),
})

const editResultSchema = z.union([
  z.object({ ok: z.literal(true), text: z.string() }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])

export const helpViewInput = z.object({ directory: z.string(), draft: z.string() })
export const helpEditInput = z.object({ draft: z.string(), target: helpTargetSchema, value: z.string() })

export type HelpViewInput = z.infer<typeof helpViewInput>
export type HelpEditInput = z.infer<typeof helpEditInput>

/**
 * The window half's only way to know what a `/dev-rover` draft means: it sends the directory and the
 * draft, and the server reads the project configuration once. The window never reads files or the
 * environment itself. Redaction uses the same effective-config resolution as every report.
 */
export const HelpRpc = Rpc.define({
  id: "dev-rover.help",
  methods: {
    view: { input: helpViewInput, output: helpViewSchema },
    edit: { input: helpEditInput, output: editResultSchema },
  },
  events: {},
})

/** The directory holding `.dev-rover/config.jsonc`, from `directory` upwards; `directory` when none. */
export function helpProjectDir(directory: string): string {
  let current = path.resolve(directory)
  for (;;) {
    if (existsSync(path.join(current, ".dev-rover", "config.jsonc"))) return current
    const parent = path.dirname(current)
    if (parent === current) return directory
    current = parent
  }
}

/** `view`: the help view for the draft with the repository's redacted effective configuration. */
export function helpViewFor(input: HelpViewInput): HelpView {
  const effective = resolveEffectiveConfig({
    projectDir: helpProjectDir(input.directory),
    repoDir: input.directory,
  })
  return buildHelpView(input.draft, effective)
}

/** `edit`: one explicit draft edit against an in-memory composer, never sending anything. */
export function helpEditFor(input: HelpEditInput): EditResult {
  let text = input.draft
  const composer: DraftComposer = {
    text: () => text,
    setText: (next) => { text = next },
    quotable: () => true,
  }
  return applyHelpTarget(composer, input.target as HelpEditTarget, input.value)
}

export const helpRpcHandlers = {
  view: async (input: HelpViewInput) => helpViewSchema.parse(helpViewFor(input)),
  edit: async (input: HelpEditInput) => editResultSchema.parse(helpEditFor(input)),
}
