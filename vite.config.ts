import { gui } from "@opencode/plugin/gui/vite"
import { defineConfig } from "vite"

// Builds the Desktop GUI contribution to ./dist/gui-experimental.cjs, the bundle the app loads.
export default defineConfig({
  plugins: [gui()],
})
