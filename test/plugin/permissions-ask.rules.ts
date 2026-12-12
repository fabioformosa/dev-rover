import { hostConfig } from "../support/host-config.ts"

// This project declares nothing for `capture` (no rule, so it proceeds), asks for `plan` (so an
// "always" can be given and must stick) and asks for the shell (so a worker's request is denied).
hostConfig.permissions = [
  { action: "dev-rover.plan", resource: "*", effect: "ask" },
  { action: "shell", resource: "*", effect: "ask" },
]
