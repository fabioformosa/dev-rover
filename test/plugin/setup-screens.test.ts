import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { it } from "node:test"
import { SETUP_SCREENS_README, renderSetupScreens } from "../../scripts/setup-screens.ts"

it("keeps the setup screen copies in docs/setup in sync with the wizard", async () => {
  const screens = { "README.md": SETUP_SCREENS_README, ...await renderSetupScreens() }
  const folder = new URL("../../docs/setup/", import.meta.url)
  assert.deepEqual(readdirSync(folder).sort((a, b) => a.localeCompare(b)), Object.keys(screens).sort((a, b) => a.localeCompare(b)), "docs/setup has a missing or orphan file: run npm run docs:setup")
  for (const [file, expected] of Object.entries(screens)) {
    const actual = readFileSync(new URL(encodeURIComponent(file), folder), "utf8")
    assert.equal(actual.replaceAll("\r\n", "\n"), expected.replaceAll("\r\n", "\n"), `${file} is stale: run npm run docs:setup`)
  }
})
