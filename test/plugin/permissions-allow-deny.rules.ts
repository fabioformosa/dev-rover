import { hostConfig } from "../support/host-config.ts"

// The project of this file allows `capture` and denies `plan`: the gate is an ordinary permission
// and the plugin no longer rewrites either effect. Imported before the host is built.
hostConfig.permissions = [
  { action: "dev-rover.capture", resource: "*", effect: "allow" },
  { action: "dev-rover.plan", resource: "*", effect: "deny" },
]
