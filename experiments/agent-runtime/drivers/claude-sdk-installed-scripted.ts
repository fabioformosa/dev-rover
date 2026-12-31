import { createClaudeDriver } from "./claude/driver.ts"
import { installedExecutable } from "./claude/launch.ts"

export const driver = createClaudeDriver("claude-sdk-installed-scripted", "sdk", installedExecutable, "with the executable the user installed", true)
