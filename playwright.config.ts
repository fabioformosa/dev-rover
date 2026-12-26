import { defineConfig } from "@playwright/test"
import { e2eWorkers } from "./scripts/e2e-config.ts"

export default defineConfig({
  testDir: "test/e2e",
  testMatch: "**/*.spec.ts",
  // Each journey drives a real Chromium against a real server while sibling checks load the machine;
  // a page can take tens of seconds to open and settle under that contention.
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: true,
  workers: e2eWorkers(),
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    browserName: "chromium",
    headless: true,
  },
})
