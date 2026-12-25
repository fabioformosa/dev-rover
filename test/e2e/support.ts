import path from "node:path"
import { e2eOutDir } from "../../scripts/e2e-config.ts"

/** The isolated E2E build output shared by every spec (`DEV_ROVER_E2E_OUT` overrides the folder). */
export const E2E_OUT = e2eOutDir()
export const serverEntry = path.join(E2E_OUT, "src", "ui", "server", "index.js")
export const uiAssetRoot = path.join(E2E_OUT, "ui")
export const missingBuildMessage = "run npm run test:e2e:web to build the isolated E2E artifact before the specs"
