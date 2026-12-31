import { createClaudeDriver } from "./claude/driver.ts"
import { bundledExecutable } from "./claude/launch.ts"

export const driver = createClaudeDriver("claude-sdk-bundled", "sdk", bundledExecutable, "with the executable npm installs next to it")
