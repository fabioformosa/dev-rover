import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

// OpenCode supplies its own TUI renderer; the bundle must not include another copy.
export default defineConfig({
  plugins: [solid({ solid: { generate: "universal", moduleName: "@opentui/solid" } })],
  build: {
    outDir: "dist",
    emptyOutDir: false,
    lib: { entry: "src/tui.tsx", formats: ["es"], fileName: () => "tui.js" },
    rollupOptions: { external: (id) => /^(?:@opencode\/|@opentui\/|solid-js(?:\/|$)|zod(?:\/|$))/.test(id) },
  },
})
