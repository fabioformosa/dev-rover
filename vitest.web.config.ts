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
    // but sibling shards on a loaded machine can starve jsdom's timers for many seconds.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Six workers keep each jsdom suite off the CPU starvation path when check shards run together
    // while still finishing the suite well inside the check's 10 m ceiling.
    maxWorkers: 6,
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
