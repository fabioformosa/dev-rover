import type { DevRoverConfig, Drive, DriveLayer, DriveModeConfig } from "./types.ts"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** The layers of the drive modes, from the cheapest. manual is not one: it is the model of the session. */
export const DRIVE_LAYERS: readonly DriveLayer[] = ["eco", "cruise", "expedition"]

/** Parses "provider/model#variant" (the model id may contain slashes) or "inherit". */
// eslint-disable-next-line sonarjs/function-return-type -- "inherit" is a documented part of the public model-reference contract.
export function parseModelRef(ref: string): ModelRef | "inherit" {
  if (ref === "inherit") return "inherit"
  const slash = ref.indexOf("/")
  const hash = ref.lastIndexOf("#")
  const providerID = ref.slice(0, slash)
  if (hash > slash) return { providerID, id: ref.slice(slash + 1, hash), variant: ref.slice(hash + 1) }
  return { providerID, id: ref.slice(slash + 1) }
}

export function formatModelRef(ref: ModelRef | "inherit"): string {
  if (ref === "inherit") return "the model of the session"
  const variant = ref.variant ? `#${ref.variant}` : ""
  return `${ref.providerID}/${ref.id}${variant}`
}

/** The model a layer is worth, undefined when the configuration maps none. */
export function layerModel(modes: DriveModeConfig, layer: DriveLayer): ModelRef | undefined {
  const ref = modes[layer]
  if (!ref) return undefined
  const model = parseModelRef(ref)
  return model === "inherit" ? undefined : model
}

/**
 * The layers a run in `drive` may use: its own and the ones below it that map a model. None in
 * manual, which skips the router and gives every role the model of the session.
 */
export function allowedLayers(modes: DriveModeConfig, drive: Drive = modes.default): DriveLayer[] {
  if (drive === "manual") return []
  return DRIVE_LAYERS.slice(0, DRIVE_LAYERS.indexOf(drive) + 1).filter((layer) => modes[layer])
}

/** Why a run in `drive` cannot start: its layer maps no model. */
export function driveModeProblem(modes: DriveModeConfig, drive: Drive = modes.default): string | undefined {
  if (drive === "manual" || modes[drive]) return undefined
  return `drive mode "${drive}" has no model: map drive_mode.${drive} to "provider/model#effort" (/dev-rover setup suggests one), or run with --drive-mode=manual`
}

/** The router's model: `router.model`, else the model of the lowest layer mapped; "inherit" is the main session's. */
// eslint-disable-next-line sonarjs/function-return-type -- "inherit" deliberately selects the session model.
export function routerModel(config: DevRoverConfig): ModelRef | "inherit" {
  if (config.router.model) return parseModelRef(config.router.model)
  for (const layer of DRIVE_LAYERS) {
    const model = layerModel(config.drive_mode, layer)
    if (model) return model
  }
  return "inherit"
}
