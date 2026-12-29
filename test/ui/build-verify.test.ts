import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { verifyBuildOutput } from "../../scripts/build-verify.ts"
import { tempDir } from "../support/temp.ts"

function outputFixture(): string {
  const root = tempDir("dev-rover-build-verify-")
  mkdirSync(path.join(root, "ui", "assets"), { recursive: true })
  mkdirSync(path.join(root, "src", "ui", "server"), { recursive: true })
  mkdirSync(path.join(root, "src", "adapters"), { recursive: true })
  writeFileSync(path.join(root, "src", "ui", "server", "index.js"), "export {}\n")
  writeFileSync(path.join(root, "src", "adapters", "containment-launcher.js"), "export {}\n")
  writeFileSync(path.join(root, "ui", "index.html"), [
    "<!doctype html><html><head>",
    "<link rel=\"stylesheet\" href=\"/assets/app.css\">",
    "</head><body><div id=\"root\"></div><script type=\"module\" src=\"/assets/app.js\"></script></body></html>",
  ].join(""))
  writeFileSync(path.join(root, "ui", "assets", "app.js"), "console.log('app')\n")
  writeFileSync(path.join(root, "ui", "assets", "app.css"), "body{background:url('/assets/logo.svg')}\n")
  writeFileSync(path.join(root, "ui", "assets", "logo.svg"), "<svg></svg>\n")
  return root
}

describe("build verification", () => {
  it("accepts a complete dist with index, referenced assets and compiled server entry", () => {
    const root = outputFixture()
    assert.doesNotThrow(() => verifyBuildOutput(root))
  })

  it("fails when a referenced UI asset is missing or renamed", () => {
    const root = outputFixture()
    rmSync(path.join(root, "ui", "assets", "app.js"))
    assert.throws(() => verifyBuildOutput(root), /ui\/assets\/app\.js/)
  })

  it("fails when a CSS-referenced asset is missing", () => {
    const root = outputFixture()
    rmSync(path.join(root, "ui", "assets", "logo.svg"))
    assert.throws(() => verifyBuildOutput(root), /\/assets\/logo\.svg/)
  })

  it("fails when the compiled server entry is missing", () => {
    const root = outputFixture()
    rmSync(path.join(root, "src", "ui", "server", "index.js"))
    assert.throws(() => verifyBuildOutput(root), /src\/ui\/server\/index\.js/)
  })

  it("fails when the containment launcher is missing", () => {
    const root = outputFixture()
    rmSync(path.join(root, "src", "adapters", "containment-launcher.js"))
    assert.throws(() => verifyBuildOutput(root), /src\/adapters\/containment-launcher\.js/)
  })

  it("fails when index.html is missing", () => {
    const root = outputFixture()
    rmSync(path.join(root, "ui", "index.html"))
    assert.throws(() => verifyBuildOutput(root), /ui\/index\.html/)
  })

  it("rejects a reference that escapes the output directory", () => {
    const root = outputFixture()
    writeFileSync(path.join(root, "ui", "index.html"), "<script src=\"../../outside.js\"></script>")
    assert.throws(() => verifyBuildOutput(root), /outside\.js/)
  })
})
