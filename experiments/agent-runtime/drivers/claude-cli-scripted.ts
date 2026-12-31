import { createClaudeDriver } from "./claude/driver.ts"
import { installedExecutable } from "./claude/launch.ts"

export const driver = createClaudeDriver("claude-cli-scripted", "cli", installedExecutable, "one process per turn, with the executable the user installed", true)
