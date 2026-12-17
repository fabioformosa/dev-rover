import { PARAM_NAME, RELEASE_FLAG, RUN_FLAGS, type FlagValueHelp } from "./flags.ts"

/** One positional argument of a command, as the help lists and edits it. */
export interface HelpPositional {
  /** The slot among the command's positional arguments, from 0. */
  index: number
  label: string
  description: string
  required: boolean
  /** Finite accepted values, when the argument has one. */
  values?: readonly FlagValueHelp[]
}

/** One flag of a command, as the help lists and edits it. */
export interface HelpFlag {
  /** The flag as it is typed, e.g. `--drive-mode`, or `--release.<name>` for the open parameter form. */
  name: string
  description: string
  kind: "string" | "integer" | "list" | "boolean" | "release"
  /** Config path whose effective value the help shows, for a configuration-backed flag. */
  configPath?: string
  values?: readonly FlagValueHelp[]
  format?: string
  /** False for a flag that takes no value, such as `--yes`. */
  takesValue: boolean
}

export interface CommandHelp {
  name: string
  summary: string
  usage: string
  positionals: readonly HelpPositional[]
  flags: readonly HelpFlag[]
  /** A draft the parser accepts, used to prove the catalog matches it. */
  sample: string
  note?: string
}

const yesFlag: HelpFlag = {
  name: "--yes",
  description: "Skips the launch confirmation only, not later approvals.",
  kind: "boolean",
  takesValue: false,
}

const releaseFlag: HelpFlag = {
  name: `${RELEASE_FLAG}<name>`,
  description:
    "Passes a parameter to the release logic for stages marked [release]. The release logic supplies the names; " +
    "a name starts with a lowercase letter or digit and may also contain dashes and underscores.",
  kind: "release",
  takesValue: true,
  format: `Name matching ${PARAM_NAME.source}; the value is a string.`,
}

/**
 * The run parameters `run` and `resume` share. `resume` hides the configuration entry: the run keeps
 * the values of its launch, so the current configuration is not what would take effect.
 */
function parameterFlags(options: { configPath?: boolean } = {}): readonly HelpFlag[] {
  return Object.entries(RUN_FLAGS).map(([name, definition]) => ({
    name,
    description: definition.description,
    kind: definition.kind,
    takesValue: true,
    ...(options.configPath === false ? {} : { configPath: definition.path }),
    ...(definition.values ? { values: definition.values } : {}),
    ...(definition.format ? { format: definition.format } : {}),
  }))
}

function runFlags(): readonly HelpFlag[] {
  return [...parameterFlags(), releaseFlag, yesFlag]
}

/** `--yes` and `--release.<name>` are settled at the launch and cannot change on resume. */
function resumeFlags(): readonly HelpFlag[] {
  return parameterFlags({ configPath: false })
}

const task: HelpPositional = {
  index: 0,
  label: "<TASK-ID>",
  description: "The work item or container to work on.",
  required: true,
}

export const COMMANDS: readonly CommandHelp[] = [
  {
    name: "capture",
    summary: "Quickly record one work item from a description or the current conversation.",
    usage: "/dev-rover capture [<description>]",
    sample: "capture Export invoices as CSV",
    positionals: [
      {
        index: 0,
        label: "[<description>]",
        description: "What to record. Without it, capture summarises the wish the current conversation has raised.",
        required: false,
      },
    ],
    flags: [],
    note: "Creates one work item only, after your approval.",
  },
  {
    name: "explore",
    summary: "Shape an idea into work items, or break a work item that is too large for one run.",
    usage: "/dev-rover explore new [<idea>]  ·  /dev-rover explore <TASK-ID>",
    sample: "explore new Export invoices as CSV",
    positionals: [
      {
        index: 0,
        label: "new | <TASK-ID>",
        description: "Start from an idea, or shape a work item that already exists.",
        required: true,
        values: [{ value: "new", description: "Start from an idea; follow it with the idea, or answer the interview." }],
      },
      {
        index: 1,
        label: "[<idea>]",
        description: "Free text after new. Without it, explore asks for the idea in its interview.",
        required: false,
      },
    ],
    flags: [],
    note: "Explore takes no flags.",
  },
  {
    name: "plan",
    summary: "Refine one work item until a run can develop it.",
    usage: "/dev-rover plan <TASK-ID>",
    sample: "plan ABC-1",
    positionals: [task],
    flags: [],
    note: "Plan takes no flags.",
  },
  {
    name: "directions",
    summary: "Explain, list, create, ask about, rewrite or delete directions.",
    usage: "/dev-rover directions",
    sample: "directions",
    positionals: [],
    flags: [],
    note: "Directions are persistent guidance at project, group and repository level; nothing is written or deleted without your approval.",
  },
  {
    name: "run",
    summary: "Develop a planned work item.",
    usage: "/dev-rover run <TASK-ID> [flags]",
    sample: "run ABC-1",
    positionals: [task],
    flags: runFlags(),
    note: "Flags override the configuration for this run only. The project's limits still apply.",
  },
  {
    name: "resume",
    summary: "Resume a stopped run, from any machine.",
    usage: "/dev-rover resume <TASK-ID> [flags]",
    sample: "resume ABC-1",
    positionals: [task],
    flags: resumeFlags(),
    note: "A flag sets that run parameter again for the rest of the run; the others keep the values of the launch. Resume takes no --yes and cannot change --release.<name> parameters.",
  },
  {
    name: "status",
    summary: "Show the status board.",
    usage: "/dev-rover status [<TASK-ID>]",
    sample: "status",
    positionals: [{ ...task, label: "[<TASK-ID>]", required: false }],
    flags: [],
  },
  {
    name: "stop",
    summary: "Stop a run cleanly.",
    usage: "/dev-rover stop <TASK-ID>",
    sample: "stop ABC-1",
    positionals: [task],
    flags: [],
  },
  {
    name: "pr",
    summary: "Read a pull request, name its stage, publish its review and give a verdict.",
    usage: "/dev-rover pr <number|url> [decide]  ·  /dev-rover pr <number|url> publish [<selection>]",
    sample: "pr 7",
    positionals: [
      {
        index: 0,
        label: "<number|url>",
        description: "The pull request, by number or by its url: https://github.com/<owner>/<repo>/pull/<number> or https://bitbucket.org/<workspace>/<repo>/pull-requests/<number>.",
        required: true,
      },
      {
        index: 1,
        label: "[decide]",
        description: "Offer the verdict actions again after the head moved past an earlier verdict.",
        required: false,
      },
      {
        index: 2,
        label: "[publish <selection>]",
        description: "Approve the texts to publish: the finding numbers, `<n>: <text>` to rewrite one, or `summary only`.",
        required: false,
      },
    ],
    flags: [],
    note: "Pr takes no flags. The pull request must belong to the configured origin. A publication asks one confirmation and makes one forge call; a verdict asks its own.",
  },
  {
    name: "setup",
    summary: "Create or revise configuration interactively.",
    usage: "/dev-rover setup  ·  /dev-rover setup chat|cancel  ·  /dev-rover setup answer <value>",
    sample: "setup",
    positionals: [
      {
        index: 0,
        label: "[chat | cancel]",
        description: "Repeat the current setup question in chat, or discard the open draft.",
        required: false,
        values: [
          { value: "chat", description: "Repeat the current setup question in chat." },
          { value: "cancel", description: "Discard the open setup draft." },
        ],
      },
      {
        index: 2,
        label: "[answer <value>]",
        description: "Answer the current chat question. Use #1, #2, … to select a numbered choice.",
        required: false,
      },
    ],
    flags: [],
    note: "Setup asks its questions in chat, one at a time.",
  },
  {
    name: "init",
    summary: "Generate starter configuration without questions.",
    usage: "/dev-rover init [--repo <path>]",
    sample: "init",
    positionals: [],
    flags: [
      {
        name: "--repo",
        description: "Write configuration for one repository at this path instead of the project.",
        kind: "string",
        takesValue: true,
        format: "A path.",
      },
    ],
    note: "Run /dev-rover doctor afterwards.",
  },
  {
    name: "doctor",
    summary: "Check configuration and integrations.",
    usage: "/dev-rover doctor",
    sample: "doctor",
    positionals: [],
    flags: [],
    note: "Doctor takes no arguments.",
  },
  {
    name: "config",
    summary: "Show the effective configuration and its sources.",
    usage: "/dev-rover config [<key>]",
    sample: "config",
    positionals: [
      {
        index: 0,
        label: "[<key>]",
        description: "A dotted configuration key, such as run.review_gate. Without it, config lists everything.",
        required: false,
      },
    ],
    flags: [],
  },
  {
    name: "bot",
    summary: "Chat about dev-rover and what is new in the installed version.",
    usage: "/dev-rover bot",
    sample: "bot",
    positionals: [],
    flags: [],
    note: "Bot takes no arguments. It reads only the installed package and needs no project configuration.",
  },
  {
    name: "help",
    summary: "Show help.",
    usage: "/dev-rover help [<topic>]",
    sample: "help",
    positionals: [
      {
        index: 0,
        label: "[<topic>]",
        description: "A subcommand to describe.",
        required: false,
        values: ["capture", "explore", "plan", "directions", "run", "resume", "status", "stop", "pr", "setup", "init", "doctor", "config", "bot", "help"].map((value) => ({
          value,
          description: `Help for /dev-rover ${value}.`,
        })),
      },
    ],
    flags: [],
  },
]

export function commandHelp(name: string | undefined): CommandHelp | undefined {
  return name === undefined ? undefined : COMMANDS.find((command) => command.name === name)
}
