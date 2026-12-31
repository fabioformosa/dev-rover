import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: ".",
  testMatch: "browser.spec.mjs",
  timeout: 30000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "test-results",
  use: { browserName: "chromium", headless: true },
})
