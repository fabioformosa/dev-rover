export interface NavSection {
  readonly id: string
  readonly label: string
  readonly description: string
}

/** The active sections of the shell. Every one opens a placeholder until its slice lands. */
export const SECTIONS: readonly NavSection[] = [
  { id: "projects", label: "Projects", description: "The project registry, folder picker and project switching arrive in a later slice." },
  { id: "workflow", label: "Workflow", description: "The five-tab workflow designer derived from the effective configuration." },
  { id: "work-items", label: "Work items", description: "Map the six logical lifecycle states to tracker states and manage the work-item templates." },
  { id: "connect", label: "Connect", description: "Configure integrations, run safe connection tests and discover the OpenCode environment." },
  { id: "repos", label: "Repos", description: "Inspect discovered repositories and edit discovery settings, target branch, checks, worktree hook and repository/hub overrides." },
  { id: "settings", label: "All settings", description: "Effective values, defaults, sources and provenance across the configuration layers." },
  { id: "doctor", label: "Doctor", description: "Blocking errors, warnings, suggested actions and environment discovery for the current project." },
]

/** Navigation entries shown disabled until their slices exist. */
export const FUTURE_SECTIONS = [
  { id: "sessions", label: "Sessions" },
  { id: "inbox", label: "Inbox" },
] as const

export const EXTERNAL_LINKS = [
  {
    id: "docs",
    label: "Docs",
    href: "https://github.com/fabioformosa/dev-rover/blob/main/docs/reference.md",
  },
  {
    id: "github",
    label: "GitHub",
    href: "https://github.com/fabioformosa/dev-rover",
  },
] as const
