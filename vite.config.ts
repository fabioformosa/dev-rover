import { gui } from "@opencode/plugin/gui/vite"
import { defineConfig } from "vite"

// Builds the Desktop GUI contribution to ./gui/gui-experimental.cjs, the bundle the app loads.
// It deliberately does not live in dist/: that folder is generated and wiped by `npm run build`,
// while this bundle is committed for the checkout OpenCode Desktop loads it from.
export default defineConfig({
  plugins: [gui({ outFile: "gui/gui-experimental.cjs" })],
})
