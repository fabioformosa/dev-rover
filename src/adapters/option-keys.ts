import { CAPTURE_OPTION_KEY } from "../config/capture-fields.ts"
import { CI_OPERATION_OPTION_KEYS } from "./ci-ops.ts"
import { FORGE_OPERATION_OPTION_KEYS } from "./forge-ops.ts"
import { LOCAL_MD_OPTION_KEYS } from "./local-md.ts"
import { ADAPTER_TRANSPORT_OPTIONS, type Port } from "./registry.ts"
import { COMMAND_RELEASE_OPTION_KEYS, RELEASE_OPERATION_OPTION_KEYS, SKILL_RELEASE_OPTION_KEYS } from "./release.ts"
import { TRACKER_OPERATION_OPTION_KEYS } from "./tracker-ops.ts"

/**
 * Every option key each built-in adapter reads, derived from the option definitions the adapters
 * themselves use. The integration catalog metadata coverage test compares this map against the
 * curated field metadata, so a new adapter option key cannot ship without Connect metadata.
 */
export const BUILT_IN_OPTION_KEYS: Record<Port, Record<string, readonly string[]>> = {
  tracker: {
    "local-md": [...LOCAL_MD_OPTION_KEYS, CAPTURE_OPTION_KEY],
    mcp: [ADAPTER_TRANSPORT_OPTIONS.server, ...TRACKER_OPERATION_OPTION_KEYS, CAPTURE_OPTION_KEY],
    command: [...TRACKER_OPERATION_OPTION_KEYS, CAPTURE_OPTION_KEY],
    script: [ADAPTER_TRANSPORT_OPTIONS.module, CAPTURE_OPTION_KEY],
  },
  ci: {
    none: [],
    mcp: [ADAPTER_TRANSPORT_OPTIONS.server, ...CI_OPERATION_OPTION_KEYS],
    command: CI_OPERATION_OPTION_KEYS,
    script: [ADAPTER_TRANSPORT_OPTIONS.module],
  },
  forge: {
    none: [],
    mcp: FORGE_OPERATION_OPTION_KEYS,
    script: [ADAPTER_TRANSPORT_OPTIONS.module],
  },
  release: {
    none: [],
    command: COMMAND_RELEASE_OPTION_KEYS,
    skill: SKILL_RELEASE_OPTION_KEYS,
    mcp: [ADAPTER_TRANSPORT_OPTIONS.server, ...RELEASE_OPERATION_OPTION_KEYS],
    script: [ADAPTER_TRANSPORT_OPTIONS.module],
  },
}
