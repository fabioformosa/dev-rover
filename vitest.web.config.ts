import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [react()],
  test: {
    root: ".",
    environment: "jsdom",
    setupFiles: ["./web/src/test-setup.ts"],
    include: ["web/src/**/*.test.{ts,tsx}"],
    testTimeout: 15000,
    // Bound worker processes so the UI suite shares the machine with concurrent checks instead of
    // oversubscribing every core and timing individual jsdom tests out under contention.
    maxWorkers: 2,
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
