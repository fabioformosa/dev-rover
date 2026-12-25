import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [react()],
  test: {
    root: ".",
    environment: "jsdom",
    setupFiles: ["./web/src/test-setup.ts"],
    include: ["web/src/**/*.test.{ts,tsx}"],
    // The budget covers a test under concurrent dev-rover checks: alone each file passes in seconds,
    // but sibling shards on a loaded machine can starve jsdom's timers for many seconds. It also
    // stays above Testing Library's global 30 s asyncUtilTimeout (web/src/test-setup.ts).
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Bound worker processes so the UI suite shares the machine with concurrent checks instead of
    // oversubscribing every core.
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
