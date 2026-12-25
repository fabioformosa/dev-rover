import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [react()],
  test: {
    root: ".",
    environment: "jsdom",
    setupFiles: ["./web/src/test-setup.ts"],
    include: ["web/src/**/*.test.{ts,tsx}"],
    // The web shard runs alongside the other dev-rover checks on a loaded machine; a test that
    // takes seconds alone has taken over 15 s there, so the budget keeps headroom.
    testTimeout: 60000,
    css: false,
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["lcovonly"],
      reportsDirectory: "coverage/web",
      include: ["web/src/**/*.{ts,tsx}"],
      exclude: ["web/src/**/*.test.{ts,tsx}", "web/src/test-setup.ts"],
    },
  },
})
