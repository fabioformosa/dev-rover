import { defineConfig } from "@playwright/test"
import { e2eWorkers } from "./scripts/e2e-config.ts"

export default defineConfig({
  testDir: "test/e2e",
  testMatch: "**/*.spec.ts",
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: e2eWorkers(),
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    browserName: "chromium",
    headless: true,
  },
})
